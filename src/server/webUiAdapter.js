import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ESCAPE_BACK } from '../ui/navPrompt.js';
import { syncAllFiles } from '../rag/fileSync.js';

export function stripAnsi(text = '') {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * WebSocket-backed UI adapter implementing the exact UiAdapter contract used by workflows.
 * Suspends interactive steps (text prompts, selects, review gates, document edits, cooldowns)
 * until the browser responds or the session is aborted.
 */
import { createBackup } from '../config/backupManager.js';
import { getEffectiveTierPolicy } from '../llm/tierPolicy.js';

export class WebUiAdapter {
  constructor({ sessionId, emit, config = {}, cwd = process.cwd() }) {
    this.isCli = false;
    this.isWeb = true;
    this.isInteractive = true;
    this.sessionId = sessionId;
    this.emit = emit;
    this.config = config;
    this.cwd = cwd;
    this.abortController = new AbortController();
    this.pending = new Map();
  }

  get signal() {
    return this.abortController.signal;
  }

  _createAbortError(message = 'Workflow cancelled.') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
  }

  _awaitClientResponse(eventType, payload, extraHandles = {}) {
    if (this.abortController.signal.aborted) {
      return Promise.reject(this._createAbortError());
    }

    const requestId = crypto.randomUUID();
    const packetPayload = {
      sessionId: this.sessionId,
      requestId,
      ...payload
    };
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, {
        resolve,
        reject,
        eventType,
        payload: packetPayload,
        ...extraHandles
      });
      this.emit(eventType, packetPayload);
    });
  }

  getPendingSnapshot() {
    return Array.from(this.pending.values()).map((entry) => ({
      eventType: entry.eventType,
      payload: entry.payload
    }));
  }

  resolveRequest(requestId, responsePayload) {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    entry.resolve(responsePayload);
    return true;
  }

  skipCooldown(requestId) {
    if (requestId) {
      const entry = this.pending.get(requestId);
      if (entry?.skip) {
        entry.skip();
        return true;
      }
    }
    for (const entry of this.pending.values()) {
      if (entry.skip) {
        entry.skip();
        return true;
      }
    }
    return false;
  }

  abort() {
    if (this.abortController.signal.aborted) return;
    this.abortController.abort();
    const err = this._createAbortError('Workflow cancelled by user.');
    for (const [reqId, entry] of this.pending.entries()) {
      this.pending.delete(reqId);
      if (entry.cleanup) entry.cleanup();
      entry.reject(err);
    }
  }

  async promptText({
    message,
    defaultValue = '',
    allowBack = true,
    multiline = false,
    placeholder = '',
    mask = false
  }) {
    const res = await this._awaitClientResponse('prompt:request', {
      kind: 'text',
      message: stripAnsi(message),
      defaultValue,
      allowBack,
      multiline,
      placeholder,
      mask
    });
    if (res?.cancelled) {
      throw this._createAbortError();
    }
    if (res?.back) {
      return ESCAPE_BACK;
    }
    return String(res?.value ?? defaultValue ?? '');
  }

  async select({ message, choices = [], defaultValue, showBackHint = true }) {
    const normalizedChoices = (choices || []).map((c) => {
      if (typeof c === 'string') {
        return { name: c, value: c, disabled: false };
      }
      return {
        name: stripAnsi(c.name ?? String(c.value)),
        value: c.value,
        disabled: Boolean(c.disabled),
        disabledReason: typeof c.disabled === 'string' ? stripAnsi(c.disabled) : undefined,
        description: c.description ? stripAnsi(c.description) : undefined
      };
    });

    const res = await this._awaitClientResponse('prompt:request', {
      kind: 'select',
      message: stripAnsi(message),
      choices: normalizedChoices,
      defaultValue,
      showBackHint
    });

    if (res?.cancelled) {
      throw this._createAbortError();
    }
    if (res?.back) {
      return ESCAPE_BACK;
    }
    return res?.value;
  }

  async reviewDraft({
    draftContent = '',
    previousContent = '',
    targetPath = '',
    itemLabel = 'draft',
    allowPause = true,
    allowCreativityChange = false,
    allowStopRemaining = false,
    patchHunks = null,
    fileIndex = null,
    totalFiles = null,
    criticIssues = [],
    criticChecklist = null,
    cooldownSeconds = undefined,
    isPaid = false,
    quotaManager = null,
    config = null,
    model = ''
  }) {
    const effectiveConfig = config || this.config;
    const effectiveIsPaid = effectiveConfig?.tierSimulation !== undefined && effectiveConfig?.tierSimulation !== ''
      ? getEffectiveTierPolicy(effectiveConfig).isPaid
      : Boolean(
          isPaid ||
          effectiveConfig?.apiTier === 'paid' ||
          effectiveConfig?.apiTier === 'developer' ||
          quotaManager?.isPaidTier?.()
        );

    let effectiveCooldown = 0;
    if (effectiveIsPaid) {
      effectiveCooldown = 0;
    } else if (cooldownSeconds !== undefined) {
      effectiveCooldown = Number(cooldownSeconds) || 0;
    } else if (effectiveConfig?.cooldownSeconds !== undefined) {
      effectiveCooldown = Number(effectiveConfig.cooldownSeconds) || 0;
    } else {
      effectiveCooldown = 45;
    }

    const quotaSnapshot = (quotaManager && model) ? quotaManager.getModelSnapshot(model) : null;

    const res = await this._awaitClientResponse('review:request', {
      draftContent,
      previousContent,
      targetPath,
      itemLabel: stripAnsi(itemLabel),
      allowPause,
      allowCreativityChange: false,
      allowStopRemaining: Boolean(allowStopRemaining),
      ...(Array.isArray(patchHunks) ? { patchHunks } : {}),
      ...(fileIndex !== null ? { fileIndex } : {}),
      ...(totalFiles !== null ? { totalFiles } : {}),
      criticIssues: Array.isArray(criticIssues) ? criticIssues : [],
      criticChecklist,
      cooldownSeconds: effectiveCooldown,
      isPaid: effectiveIsPaid,
      quotaSnapshot,
      model
    });

    if (res?.cancelled) {
      throw this._createAbortError();
    }

    return {
      action: res?.action || 'pause',
      content: typeof res?.content === 'string' ? res.content : draftContent,
      feedback: res?.feedback ? String(res.feedback).trim() : '',
      selectedIssueIndices: Array.isArray(res?.selectedIssueIndices) ? res.selectedIssueIndices : undefined,
      selectedPatchIds: Array.isArray(res?.selectedPatchIds) ? res.selectedPatchIds : undefined
    };
  }

  async editDocument({
    kind = 'document',
    title = 'Edit Document',
    content = '',
    targetPath = '',
    helpText = ''
  }) {
    const res = await this._awaitClientResponse('document:editRequest', {
      kind,
      title: stripAnsi(title),
      content,
      targetPath,
      helpText
    });

    if (res?.cancelled) {
      throw this._createAbortError();
    }

    return {
      submitted: Boolean(res?.submitted),
      content: typeof res?.content === 'string' ? res.content : content
    };
  }

  async promptClarificationStep({
    index = 0,
    total = 1,
    beatNum = 1,
    beatTitle = '',
    qLabel = 'Q1',
    question = '',
    scope = 'beat',
    badgeLabel = '',
    options = []
  }) {
    const normalizedOptions = Array.isArray(options)
      ? options
        .map((opt) => {
          if (typeof opt === 'string') {
            return { label: stripAnsi(opt).trim(), recommended: false };
          }
          return {
            label: stripAnsi(opt?.label || '').trim(),
            recommended: Boolean(opt?.recommended)
          };
        })
        .filter((opt) => opt.label.length > 0)
      : [];

    const res = await this._awaitClientResponse('prompt:request', {
      kind: 'clarification_step',
      message: stripAnsi(question),
      index,
      total,
      beatNum,
      beatTitle: stripAnsi(beatTitle),
      qLabel: stripAnsi(qLabel),
      question: stripAnsi(question),
      scope,
      badgeLabel: stripAnsi(badgeLabel),
      options: normalizedOptions,
      allowBack: false,
      multiline: true
    });

    if (res?.cancelled) {
      throw this._createAbortError();
    }

    return {
      answer: typeof res?.value === 'string' ? res.value.trim() : '',
      skip: Boolean(res?.skip),
      skipAll: Boolean(res?.skipAll),
      openInEditor: Boolean(res?.openInEditor)
    };
  }

  emitAgentPlan(planState = {}) {
    this.emitMeta('agent_plan', planState);
  }

  async confirmPreFlight({
    title = 'Confirm Action',
    summary = '',
    intent = '',
    targetLabel = '',
    contextFiles = []
  }) {
    const res = await this._awaitClientResponse('prompt:request', {
      kind: 'preflight',
      message: stripAnsi(summary || title),
      title: stripAnsi(title),
      intent,
      targetLabel: stripAnsi(targetLabel),
      contextFiles: Array.isArray(contextFiles) ? contextFiles : [],
      allowBack: false
    });
    if (res?.cancelled) {
      return { decision: 'cancel' };
    }
    const decision = ['proceed', 'adjust', 'question', 'cancel'].includes(res?.decision || res?.value)
      ? (res.decision || res.value)
      : 'proceed';
    return { decision };
  }

  async promptReferenceMaterials({ cwd, vectorStore, embedder, config }) {
    const allowRefs = config?.tierSimulation !== undefined && config?.tierSimulation !== ''
      ? getEffectiveTierPolicy(config).allowReferences
      : (config?.apiTier === 'paid' || config?.apiTier === 'developer');
    if (!allowRefs) {
      throw new Error('Reference uploads are disabled while simulating Free Tier.');
    }

    const res = await this._awaitClientResponse('prompt:request', {
      kind: 'references',
      message: 'Add external reference materials or source notes for Story Bible generation',
      allowBack: false
    });

    if (res?.cancelled) {
      throw this._createAbortError();
    }

    const files = Array.isArray(res?.files) ? res.files : [];
    if (res?.skip || files.length === 0) {
      return [];
    }

    const refDir = path.join(cwd, 'story-bible', 'references');
    await fs.mkdir(refDir, { recursive: true });
    const ingested = [];

    for (const file of files) {
      const text = String(file?.content || '').trim();
      if (!text) continue;
      const base = path.basename(String(file?.name || 'reference'), path.extname(String(file?.name || '')));
      const sanitized = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || `reference-${ingested.length + 1}`;
      const targetPath = path.join(refDir, `${sanitized}.md`);
      await createBackup(targetPath, cwd).catch(() => {});
      await fs.writeFile(targetPath, text + '\n', 'utf8');
      ingested.push(targetPath);
    }

    if (ingested.length > 0 && vectorStore && embedder) {
      const spin = this.spinner(`Indexing ${ingested.length} reference document(s) into LanceDB...`).start();
      try {
        await syncAllFiles({ cwd, vectorStore, embedder, config });
        spin.succeed(`Indexed ${ingested.length} reference document(s) into LanceDB (Tier 1).`);
      } catch (err) {
        spin.warn(`LanceDB indexing warning: ${err.message}`);
      }
      this.emitMeta('files_changed', {
        paths: ingested.map((p) => path.relative(cwd, p).replace(/\\/g, '/'))
      });
    }

    return ingested;
  }

  createCooldownHandler({ isPaid = false, model = '', reason = 'cooldown' } = {}) {
    return async (remaining, cooldownSeconds, externalSignal = null) => {
      if (remaining <= 0) return;
      const requestId = crypto.randomUUID();
      let timer = null;
      let skipped = false;

      return new Promise((resolve, reject) => {
        let secs = remaining;

        const cleanup = () => {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          if (onAbortListener) {
            this.abortController.signal.removeEventListener('abort', onAbortListener);
            externalSignal?.removeEventListener?.('abort', onAbortListener);
            onAbortListener = null;
          }
          this.pending.delete(requestId);
        };

        const finish = () => {
          cleanup();
          this.emit('cooldown:done', {
            sessionId: this.sessionId,
            requestId,
            model,
            reason,
            skipped
          });
          resolve();
        };

        const handleAbort = () => {
          cleanup();
          reject(this._createAbortError('Cooldown cancelled.'));
        };

        let onAbortListener = handleAbort;
        if (this.abortController.signal.aborted || externalSignal?.aborted) {
          handleAbort();
          return;
        }
        this.abortController.signal.addEventListener('abort', onAbortListener, { once: true });
        externalSignal?.addEventListener?.('abort', onAbortListener, { once: true });

        const skip = () => {
          if (!isPaid) return false;
          skipped = true;
          finish();
          return true;
        };

        this.pending.set(requestId, {
          resolve: finish,
          reject,
          eventType: 'cooldown',
          skip,
          cleanup
        });

        this.emit('cooldown:tick', {
          sessionId: this.sessionId,
          requestId,
          remaining: secs,
          total: cooldownSeconds,
          isPaid,
          model,
          reason
        });

        timer = setInterval(() => {
          if (this.abortController.signal.aborted || externalSignal?.aborted) {
            handleAbort();
            return;
          }
          secs -= 1;
          if (secs <= 0) {
            finish();
          } else {
            this.emit('cooldown:tick', {
              sessionId: this.sessionId,
              requestId,
              remaining: secs,
              total: cooldownSeconds,
              isPaid,
              model,
              reason
            });
          }
        }, 1000);
      });
    };
  }

  printPreview() {
    // Review requests deliver draft content directly to the IDE cards and Center Pane.
  }

  spinner(initialText = '') {
    const spinnerId = crypto.randomUUID();
    let currentText = stripAnsi(initialText);
    const emitState = (status, msg) => {
      currentText = stripAnsi(msg ?? currentText);
      this.emit('spinner:state', {
        sessionId: this.sessionId,
        spinnerId,
        status,
        text: currentText
      });
    };

    return {
      start: (t) => {
        emitState('running', t ?? currentText);
        return {
          set text(val) {
            emitState('running', val);
          },
          get text() {
            return currentText;
          },
          succeed: (t) => emitState('succeed', t),
          fail: (t) => emitState('fail', t),
          warn: (t) => emitState('warn', t),
          stop: () => emitState('stopped', currentText)
        };
      },
      succeed: (t) => emitState('succeed', t),
      fail: (t) => emitState('fail', t),
      warn: (t) => emitState('warn', t),
      stop: () => emitState('stopped', currentText)
    };
  }

  createStreamSink({ mode = 'raw', targetPath = '', label = '' } = {}) {
    const streamId = crypto.randomUUID();
    this.emit('stream:start', {
      sessionId: this.sessionId,
      streamId,
      mode,
      targetPath,
      label
    });

    return {
      push: (delta) => {
        if (!delta) return;
        this.emit('stream:delta', {
          sessionId: this.sessionId,
          streamId,
          delta
        });
      },
      end: (fullText = '') => {
        this.emit('stream:end', {
          sessionId: this.sessionId,
          streamId,
          fullText
        });
      }
    };
  }

  emitMeta(type, payload = {}) {
    this.emit('meta:event', {
      sessionId: this.sessionId,
      type,
      payload
    });
  }

  notify(level = 'info', message = '') {
    const clean = stripAnsi(message).trim();
    if (!clean) return;
    this.emit('workflow:log', {
      sessionId: this.sessionId,
      level,
      message: clean
    });
  }
}
