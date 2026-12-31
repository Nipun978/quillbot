import fs from 'node:fs/promises';
import path from 'node:path';
import {
  PLAN_CHAPTER_HEADER_SYSTEM_PROMPT,
  PLAN_SINGLE_BEAT_SYSTEM_PROMPT,
  GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT,
  WRITE_BEAT_SYSTEM_PROMPT,
  buildHierarchyContext,
  buildStoryBibleContext,
  buildPlanningCreativityDirective,
  buildCreativityDirective,
  buildAuthorOriginalInstructionsContext
} from '../llm/prompts.js';
import { loadInstructions, getExecutionProfile } from '../config/configManager.js';
import { setActiveBeat } from '../config/stateManager.js';
import { createBackup } from '../config/backupManager.js';
import {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  parseBeatClarifications,
  parseChapterBeats,
  upsertChapterOriginalNotes,
  upsertBeatOriginalNotes,
  parseClarificationQuestions,
  serializeClarificationQuestions
} from '../parsers/planParser.js';
import { autoTagTextWithWorkspaceBible } from '../parsers/tagParser.js';
import {
  saveCondensedBeatPlan,
  saveCondensedBeatProse,
  pruneCondensedBeatsNotIn,
  loadStoryContextForChapter,
  getCondensedChapterEntries,
  formatCondensedBeatForPrompt,
  extractFactsOnlyFromCondensed
} from '../config/condensedManager.js';
import { retrieveAuthorTasteContext, learnFromAuthorChange } from '../config/tasteManager.js';
import {
  buildMacroStorySummaryString,
  assemblePlanningStyle,
  retrieveScopedPlanContext
} from '../workflows/plan/context.js';
import {
  runPlanCritic,
  loadKnownStoryBibleCharacterNames,
  loadKnownStoryBibleLocationNames,
  filterResolvedMissingEntities
} from '../workflows/plan/critic.js';
import { loadIgnoredEntities, addIgnoredEntity } from '../config/ignoredEntitiesManager.js';
import { loadStoryBibleGraphContext } from './graphService.js';
import { getLastNWords, getFirstNWords, retrieveBeatRagContext } from '../workflows/write/context.js';
import { runContinuityCritic } from '../workflows/write/critic.js';
import { commitBeatToChapter, generateChapterSummary } from '../workflows/write/workflow.js';
import { syncAllFiles } from '../rag/fileSync.js';

function makeSilentUi(signal, onCooldown) {
  return {
    isCli: false,
    isWeb: true,
    isInteractive: false,
    signal,
    notify: () => {},
    printPreview: () => {},
    emitMeta: () => {},
    spinner: () => ({
      start() { return this; },
      succeed() {},
      fail() {},
      warn() {},
      stop() {},
      set text(_v) {},
      get text() { return ''; }
    }),
    createCooldownHandler: ({ isPaid = false, model = '', reason = 'cooldown' } = {}) =>
      async (remaining, total, extSignal = null) => onCooldown({ remaining, total, isPaid, model, reason, extSignal })
  };
}

function buildProvisionalBeatSummary(beatNum, beatTitle, proseText = '') {
  const clean = String(proseText || '').replace(/<!--\s*BEAT\s+\d+\s*-->/gi, '').replace(/\s+/g, ' ').trim();
  const excerpt = clean.slice(0, 260);
  return `Beat ${beatNum}${beatTitle ? ` (${beatTitle})` : ''} [Provisional draft]:\n- **Facts & Milestones:** ${excerpt}${clean.length > 260 ? '…' : ''}`;
}

function buildFallbackBeatPlan(beatNum, title, events, notes) {
  const lines = String(events || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const steps = lines.length > 0
    ? lines.map((l, i) => `${i + 1}. ${l.replace(/^\d+\.\s*/, '')}`).join('\n')
    : '1. Execute scene events as intended by author.';
  return `### Beat ${beatNum}: ${title || `Beat ${beatNum}`}\n- **Characters:** Specified in Story Bible\n- **Setting:** As specified\n- **Beat Outline:**\n${steps}\n- **Author's Notes:** ${notes || events || 'Follow author vision.'}\n- **Beat Instructions:** Grounded, faithful pacing with zero invention.`;
}

function ensureHeadingTitle(planHeaderMd = '', chapterNum = 1, customTitle = '') {
  const title = String(customTitle || '').trim();
  const stripped = stripCreativityComments(planHeaderMd || '');
  if (!title) return stripped || `# Chapter ${chapterNum}: Untitled\n\n## Chapter Summary\n\n## Chapter Instructions\n`;
  if (/^#\s+Chapter\s+\d+[^\n]*$/m.test(stripped)) {
    return stripped.replace(/^#\s+Chapter\s+\d+[^\n]*$/m, `# Chapter ${chapterNum}: ${title}`);
  }
  return `# Chapter ${chapterNum}: ${title}\n\n${stripped}`;
}

/**
 * Stateful per-project backend manager for the Create New Chapter Wizard.
 * Features:
 * - Serialized FIFO LLM queue respecting Groq rate limits & Free-tier cooldowns
 * - Background beat planning while author fills subsequent beat pages
 * - In-wizard clarifying questions & structured Plan Review
 * - 1-beat-ahead prefetching prose writer with in-memory provisional continuity
 * - Stale continuity warnings when an earlier beat is edited/retried
 * - Canon-verified condensing (.condensed/) & chapter summary (summary.md + story-so-far.md) on accept
 */
export class ChapterWizardManager {
  constructor({
    cwd,
    getConfig,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    broadcast,
    performSync = syncAllFiles
  }) {
    this.cwd = cwd;
    this.getConfig = getConfig;
    this.groqClient = groqClient;
    this.vectorStore = vectorStore;
    this.embedder = embedder;
    this.reranker = reranker;
    this.conversationMgr = conversationMgr;
    this.broadcast = broadcast || (() => {});
    this.performSync = performSync;

    this.state = null;
    this.queue = [];
    this.queueRunning = false;
    this.queueIdleWaiters = [];
    this.abortController = new AbortController();
    this.activeCooldownSkip = null;
    this.generationEpoch = 0;
  }

  getState() {
    if (!this.state) return null;
    return JSON.parse(JSON.stringify(this.state));
  }

  isBusy() {
    return Boolean(this.queueRunning || this.queue.length > 0);
  }

  _emitState() {
    this.broadcast('wizard:state', { state: this.getState() });
  }

  _emitCooldown(payload) {
    this.broadcast('wizard:cooldown', payload);
  }

  _isPaid(config) {
    if (config && Object.prototype.hasOwnProperty.call(config, 'tierSimulation') && config.tierSimulation !== undefined && config.tierSimulation !== '') {
      return config.tierSimulation !== 'free';
    }
    return Boolean(
      config?.apiTier === 'paid' ||
      config?.apiTier === 'developer' ||
      this.groqClient?.quotaManager?.isPaidTier?.()
    );
  }

  skipCooldown() {
    if (this.activeCooldownSkip) {
      return Boolean(this.activeCooldownSkip());
    }
    return false;
  }

  async _waitCooldown({ config, modelKey = 'large', estimatedTokens = 1500, label = 'Working' }) {
    const qm = this.groqClient?.quotaManager;
    if (!qm) return;
    const isPaid = this._isPaid(config);
    if (isPaid) return;

    const rawCd = Number(config?.cooldownSeconds);
    const cooldownSeconds = (config?.cooldownSeconds !== undefined && config?.cooldownSeconds !== '' && config?.cooldownSeconds !== null && Number.isFinite(rawCd))
      ? Math.max(0, rawCd)
      : 45;
    if (cooldownSeconds <= 0 && !qm.getTpmWaitSeconds) return;

    const resolvedModel = modelKey === 'small'
      ? (this.groqClient?.resolveModel?.('small') || config?.modelSlots?.small?.model || config?.models?.small || 'openai/gpt-oss-20b')
      : (this.groqClient?.resolveModel?.('large') || config?.modelSlots?.large?.model || config?.models?.large || 'openai/gpt-oss-120b');

    const onWait = async (remaining, total, extSignal = null) => {
      if (remaining <= 0) return;
      let secs = remaining;
      let skipped = false;
      let timer = null;

      await new Promise((resolve, reject) => {
        const cleanup = () => {
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          this.activeCooldownSkip = null;
        };

        const finish = () => {
          cleanup();
          if (this.state) {
            this.state.activeJob = {
              ...(this.state.activeJob || {}),
              label,
              status: 'running',
              cooldownRemaining: 0,
              cooldownTotal: total,
              isPaid
            };
            this._emitState();
          }
          this._emitCooldown({ remaining: 0, total, isPaid, model: resolvedModel, skipped, label });
          resolve();
        };

        const handleAbort = () => {
          cleanup();
          const err = new Error('Wizard cancelled.');
          err.name = 'AbortError';
          reject(err);
        };

        if (this.abortController.signal.aborted || extSignal?.aborted) {
          handleAbort();
          return;
        }

        this.activeCooldownSkip = () => {
          if (!isPaid) return false;
          skipped = true;
          finish();
          return true;
        };

        const tick = () => {
          if (this.state) {
            this.state.activeJob = {
              label,
              status: 'cooldown',
              cooldownRemaining: secs,
              cooldownTotal: total,
              isPaid,
              reason: 'cooldown'
            };
            this._emitState();
          }
          this._emitCooldown({ remaining: secs, total, isPaid, model: resolvedModel, label });
        };

        tick();
        timer = setInterval(() => {
          if (this.abortController.signal.aborted || extSignal?.aborted) {
            handleAbort();
            return;
          }
          secs -= 1;
          if (secs <= 0) finish();
          else tick();
        }, 1000);
      });
    };

    if (typeof qm.enforceSmartRateLimit === 'function') {
      await qm.enforceSmartRateLimit({
        modelKey,
        resolvedModel,
        cooldownSeconds,
        isPaid,
        estimatedTokens,
        onWait,
        signal: this.abortController.signal
      });
    } else if (typeof qm.enforceGenerationCooldown === 'function') {
      await qm.enforceGenerationCooldown({
        cooldownSeconds,
        isPaid,
        onWait,
        signal: this.abortController.signal
      });
    }
  }

  _enqueue(label, fn) {
    const epoch = this.generationEpoch;
    return new Promise((resolve, reject) => {
      this.queue.push({ label, fn, epoch, resolve, reject });
      this._drainQueue();
    });
  }

  async _drainQueue() {
    if (this.queueRunning) return;
    this.queueRunning = true;

    while (this.queue.length > 0) {
      const job = this.queue.shift();
      if (job.epoch !== this.generationEpoch || this.abortController.signal.aborted) {
        const err = new Error('Wizard cancelled.');
        err.name = 'AbortError';
        job.reject(err);
        continue;
      }

      if (this.state) {
        this.state.activeJob = {
          label: job.label,
          status: 'running',
          cooldownRemaining: 0,
          cooldownTotal: 0,
          isPaid: this._isPaid(this.getConfig()),
          reason: ''
        };
        this._emitState();
      }

      try {
        const result = await job.fn();
        job.resolve(result);
      } catch (err) {
        job.reject(err);
      }
    }

    this.queueRunning = false;
    if (this.state) {
      this.state.activeJob = null;
      this._emitState();
    }
    const waiters = this.queueIdleWaiters.splice(0, this.queueIdleWaiters.length);
    for (const w of waiters) w();
  }

  _waitForQueueIdle() {
    if (!this.queueRunning && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.queueIdleWaiters.push(resolve);
    });
  }

  _ensureBeat(beatNum) {
    const num = Math.max(1, Number(beatNum) || 1);
    let beat = this.state.beats.find((b) => b.num === num);
    if (!beat) {
      beat = {
        num,
        title: `Beat ${num}`,
        events: '',
        notes: '',
        lastSubmittedKey: '',
        planStatus: 'idle',
        planDraft: '',
        planCritic: null,
        planError: '',
        writeStatus: 'idle',
        writeDraft: '',
        writeCritic: null,
        writeError: '',
        provisionalSummary: '',
        staleContinuity: false,
        staleReason: ''
      };
      this.state.beats.push(beat);
      this.state.beats.sort((a, b) => a.num - b.num);
    }
    return beat;
  }

  _relPlanPath(chapterNum = this.state?.chapterNum) {
    return `project/chapter-${padChapter(chapterNum)}/plan.md`;
  }

  _relChapterPath(chapterNum = this.state?.chapterNum) {
    return `project/chapter-${padChapter(chapterNum)}/chapter.md`;
  }

  _relSummaryPath(chapterNum = this.state?.chapterNum) {
    return `project/chapter-${padChapter(chapterNum)}/summary.md`;
  }

  async _assembleChapterPlanMarkdown({ includeClarifications = true } = {}) {
    const chNum = this.state.chapterNum;
    const headerMd = ensureHeadingTitle(
      this.state.foundation.draft || `# Chapter ${chNum}: ${this.state.chapterTitle || 'Untitled'}\n\n## Chapter Summary\n${this.state.foundation.events || ''}\n\n## Chapter Instructions\n${this.state.foundation.notes || ''}`,
      chNum,
      this.state.chapterTitle
    );
    const withOrigNotes = upsertChapterOriginalNotes(
      stripCreativityComments(headerMd),
      (this.state.foundation.notes || '').trim()
    );

    const plannedBeats = [...this.state.beats]
      .filter((b) => b.planDraft && b.planDraft.trim())
      .sort((a, b) => a.num - b.num)
      .map((b) => stripCreativityComments(b.planDraft));

    let full = `${withOrigNotes.trim()}\n\n## Beats\n`;
    if (plannedBeats.length > 0) {
      full += `\n${plannedBeats.join('\n\n')}\n`;
    }

    if (includeClarifications && Array.isArray(this.state.clarifications?.items)) {
      const answered = this.state.clarifications.items.filter((q) => q.answer && q.answer.trim());
      if (answered.length > 0) {
        full += `\n## Author Clarifications & Beat Directives\n\n${serializeClarificationQuestions(answered).trim()}\n`;
      }
    }
    return full;
  }

  async startWizard({ chapterNum, mode = 'new' } = {}) {
    const num = Number(chapterNum);
    if (!Number.isInteger(num) || num < 1) {
      throw new Error('Chapter number must be a positive integer.');
    }

    // If the same chapter wizard is already active and not closed/completed, return current state
    if (this.state && this.state.active && this.state.chapterNum === num && mode !== 'restart') {
      return this.getState();
    }

    this.cancelAndReset();
    const padded = padChapter(num);
    const chapterDir = path.join(this.cwd, 'project', `chapter-${padded}`);

    let chapterDirExisted = false;
    try {
      const st = await fs.stat(chapterDir);
      chapterDirExisted = st.isDirectory();
    } catch {}

    let existingPlan = '';
    let existingChapter = '';
    let existingSummary = '';
    try { existingPlan = await fs.readFile(path.join(chapterDir, 'plan.md'), 'utf8'); } catch {}
    try { existingChapter = await fs.readFile(path.join(chapterDir, 'chapter.md'), 'utf8'); } catch {}
    try { existingSummary = await fs.readFile(path.join(chapterDir, 'summary.md'), 'utf8'); } catch {}

    const hadSavedFilesOnStart = Boolean(existingPlan.trim() || existingChapter.trim() || existingSummary.trim());
    const isNewChapter = !hadSavedFilesOnStart && !chapterDirExisted;

    const header = existingPlan ? parseChapterPlanHeader(existingPlan) : null;
    const existingBeats = existingPlan ? parseBeatsFromPlan(existingPlan) : [];
    const { beatsMap } = existingChapter ? parseChapterBeats(existingChapter) : { beatsMap: new Map() };

    let phase = 'input';
    let activeWriteBeatNum = 1;
    const beats = existingBeats.map((b) => {
      const written = beatsMap.get(b.num);
      return {
        num: b.num,
        title: b.title || `Beat ${b.num}`,
        events: b.beatOutline || b.action || '',
        notes: b.authorOriginalNotes || b.authorNotes || '',
        lastSubmittedKey: `loaded:${b.num}`,
        planStatus: 'ready',
        planDraft: b.rawBlock,
        planCritic: null,
        planError: '',
        writeStatus: written ? 'accepted' : 'idle',
        writeDraft: written || '',
        writeCritic: null,
        writeError: '',
        provisionalSummary: '',
        staleContinuity: false,
        staleReason: ''
      };
    });

    if (mode === 'resume' && existingBeats.length > 0) {
      const firstUnwritten = beats.find((b) => b.writeStatus !== 'accepted');
      if (firstUnwritten) {
        phase = 'plan_review';
        activeWriteBeatNum = firstUnwritten.num;
      } else {
        phase = 'completed';
        activeWriteBeatNum = beats[beats.length - 1]?.num || 1;
      }
    }

    const foundationHeaderMd = existingPlan
      ? existingPlan.split(/\n##\s+Beats\b/i)[0].trim()
      : '';

    this.state = {
      active: true,
      minimized: false,
      chapterNum: num,
      chapterTitle: header?.title || '',
      isNewChapter,
      hadSavedFilesOnStart,
      staleLaterFromBeat: null,
      phase,
      inputPage: 0,
      foundation: {
        title: header?.title || '',
        events: header?.chapterSummary || '',
        notes: header?.authorOriginalNotes || '',
        lastSubmittedKey: foundationHeaderMd ? 'loaded:0' : '',
        status: foundationHeaderMd ? 'ready' : 'idle',
        draft: foundationHeaderMd,
        error: ''
      },
      beats,
      clarifications: {
        status: 'idle',
        header: '',
        items: []
      },
      activeWriteBeatNum,
      activeJob: null,
      summaryStatus: existingSummary ? 'ready' : 'idle',
      summaryPath: existingSummary ? this._relSummaryPath(num) : ''
    };

    this._emitState();
    return this.getState();
  }

  async submitFoundation({ title = '', events = '', notes = '', advance = true } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const cleanTitle = String(title || '').trim();
    const cleanEvents = String(events || '').trim();
    const cleanNotes = String(notes || '').trim();
    const key = JSON.stringify({ cleanTitle, cleanEvents, cleanNotes });

    this.state.chapterTitle = cleanTitle || this.state.chapterTitle;
    this.state.foundation.title = cleanTitle;
    this.state.foundation.events = cleanEvents;
    this.state.foundation.notes = cleanNotes;
    if (advance) {
      this.state.inputPage = Math.max(1, this.state.inputPage === 0 ? 1 : this.state.inputPage);
      this._ensureBeat(1);
    }

    const changed = key !== this.state.foundation.lastSubmittedKey || !this.state.foundation.draft;
    if (changed) {
      this.state.foundation.lastSubmittedKey = key;
      this.state.foundation.status = 'queued';
      this.state.foundation.error = '';
      this._emitState();
      this._enqueue(`Planning Chapter ${this.state.chapterNum} Foundation`, () => this._runFoundationJob());
    } else {
      this._emitState();
    }

    return this.getState();
  }

  async _runFoundationJob() {
    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const { title, events, notes } = this.state.foundation;
    this.state.foundation.status = 'generating';
    this._emitState();

    const guidance = [
      title ? `Preferred Chapter Title: ${title}` : '',
      events ? `Chapter Events & Plot Direction:\n${events}` : '',
      notes ? `Author's Notes & Chapter Instructions:\n${notes}` : ''
    ].filter(Boolean).join('\n\n');

    try {
      const instructions = await loadInstructions(this.cwd);
      const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({
        currentChapterNum: chNum,
        cwd: this.cwd
      });
      const pastSummaries = buildMacroStorySummaryString({
        storySoFar,
        previousChapterSummary,
        currentChapterNum: chNum
      });
      const isPaid = this._isPaid(config);
      const { tier1, tier2, tier3 } = await retrieveScopedPlanContext({
        searchQuery: guidance || `Chapter ${chNum} plot progression`,
        embedder: this.embedder,
        vectorStore: this.vectorStore,
        reranker: this.reranker,
        isPaid,
        cwd: this.cwd,
        config
      });
      const tasteCtx = await retrieveAuthorTasteContext({
        queryText: guidance || `Chapter ${chNum}`,
        cwd: this.cwd,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        reranker: this.reranker,
        config,
        topK: 3,
        scope: 'planning'
      });

      const hierarchyXml = buildHierarchyContext({
        instructions,
        tier1Chunks: tier1,
        tier2Chunks: tier2,
        pastChapterSummaries: pastSummaries,
        tier3Chunks: tier3,
        rollingSummary: this.conversationMgr?.getRollingSummary ? this.conversationMgr.getRollingSummary() : ''
      });
      const authorOriginalXml = buildAuthorOriginalInstructionsContext({
        globalStyle: config?.writingStyle || '',
        chapterOriginalNotes: notes
      });

      const profile = getExecutionProfile('PLAN_CHAPTER_HEADER', config);
      const prompt = `${hierarchyXml}

${authorOriginalXml ? `${authorOriginalXml}\n\n` : ''}${tasteCtx.xml ? `${tasteCtx.xml}\n\n` : ''}Target: Chapter ${chNum}
Author Guidance / Core Conflict:
${guidance || '(Rely on Story Bible and previous chapter arc)'}

${buildPlanningCreativityDirective('balanced', 'header')}

Draft the Chapter Title, Chapter Summary (1-2 paragraphs), and Chapter Instructions (under 50 words) adhering strictly to the schema.`;

      await this._waitCooldown({
        config,
        modelKey: 'large',
        estimatedTokens: 1600,
        label: `Planning Chapter ${chNum} Foundation`
      });

      const raw = await this.groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: PLAN_CHAPTER_HEADER_SYSTEM_PROMPT },
          { role: 'user', content: prompt }
        ],
        temperature: profile.temperaturePlan,
        maxTokens: profile.maxTokens,
        reasoningEffort: profile.reasoningEffort,
        sessionId: `wizard_plan_ch${chNum}`,
        workflow: 'PLAN_CHAPTER_HEADER',
        signal: this.abortController.signal
      });
      this.groqClient?.quotaManager?.recordGenerationEnd?.();

      const rawHeaderMd = upsertChapterOriginalNotes(
        ensureHeadingTitle(raw, chNum, title),
        notes
      );
      const headerMd = await autoTagTextWithWorkspaceBible(rawHeaderMd, this.cwd, config, {
        filePath: `project/chapter-${padChapter(chNum)}/plan.md`,
        removeLegacyBoilerplate: true,
        stripUnresolvedTags: true
      });
      const parsed = parseChapterPlanHeader(headerMd);
      this.state.chapterTitle = title || parsed.title || this.state.chapterTitle;
      this.state.foundation.draft = headerMd;
      this.state.foundation.status = 'ready';
      this.state.foundation.error = '';
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (!this.groqClient) {
        this.state.foundation.draft = ensureHeadingTitle(
          `# Chapter ${chNum}: ${title || `Chapter ${chNum}`}\n\n## Chapter Summary\n${events}\n\n## Chapter Instructions\n${notes}`,
          chNum,
          title
        );
        this.state.foundation.status = 'ready';
      } else {
        this.state.foundation.status = 'error';
        this.state.foundation.error = err?.message || 'Failed to generate chapter foundation.';
      }
    }
    this._emitState();
  }

  async submitBeatInput({ beatNum, events = '', notes = '', advance = true } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const num = Math.max(1, Number(beatNum) || 1);
    const beat = this._ensureBeat(num);
    const cleanEvents = String(events || '').trim();
    const cleanNotes = String(notes || '').trim();
    const key = JSON.stringify({ cleanEvents, cleanNotes });

    beat.events = cleanEvents;
    beat.notes = cleanNotes;

    if (advance) {
      this.state.inputPage = num + 1;
      this._ensureBeat(num + 1);
    }

    const changed = key !== beat.lastSubmittedKey || !beat.planDraft;
    if (changed) {
      beat.lastSubmittedKey = key;
      beat.planStatus = 'queued';
      beat.planError = '';
      this._emitState();
      this._enqueue(`Planning Beat ${num}`, () => this._runBeatPlanJob(num, ''));
    } else {
      this._emitState();
    }
    return this.getState();
  }

  async _runBeatPlanJob(beatNum, feedback = '') {
    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const beat = this._ensureBeat(beatNum);
    beat.planStatus = 'generating';
    beat.planError = '';
    this._emitState();

    try {
      const instructions = await loadInstructions(this.cwd);
      const foundationMd = this.state.foundation.draft || '';
      const header = parseChapterPlanHeader(foundationMd);
      const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({
        currentChapterNum: chNum,
        cwd: this.cwd
      });
      const macroBlock = buildMacroStorySummaryString({
        storySoFar,
        previousChapterSummary,
        currentChapterNum: chNum
      });

      const priorBeats = this.state.beats.filter((b) => b.num < beatNum && b.planDraft);
      const prevBeat = priorBeats.find((b) => b.num === beatNum - 1);
      const priorSummaries = priorBeats
        .filter((b) => b.num < beatNum - 1)
        .map((b) => `Beat ${b.num} (${b.title}): ${(b.events || b.planDraft).slice(0, 220)}`);

      const beatGuidance = [
        beat.events ? `Beat Events & Plot Outline:\n${beat.events}` : '',
        beat.notes ? `Author's Notes & Beat Instructions:\n${beat.notes}` : ''
      ].filter(Boolean).join('\n\n');

      const isPaid = this._isPaid(config);
      const { tier1 } = await retrieveScopedPlanContext({
        searchQuery: [beatGuidance, this.state.chapterTitle, prevBeat?.planDraft?.slice(0, 180)].filter(Boolean).join(' ') || `Chapter ${chNum} Beat ${beatNum}`,
        embedder: this.embedder,
        vectorStore: this.vectorStore,
        reranker: this.reranker,
        topKBible: 5,
        topKSupp: 0,
        isPaid,
        cwd: this.cwd,
        config
      });
      const tasteCtx = await retrieveAuthorTasteContext({
        queryText: beatGuidance || `Chapter ${chNum} Beat ${beatNum}`,
        cwd: this.cwd,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        reranker: this.reranker,
        config,
        topK: 3,
        scope: 'planning'
      });

      const storyBibleXml = tier1.length > 0 ? buildStoryBibleContext(tier1) : '';
      const beatOriginalXml = buildAuthorOriginalInstructionsContext({
        globalStyle: config?.writingStyle || '',
        chapterOriginalNotes: this.state.foundation.notes || '',
        beatOriginalNotes: beat.notes || ''
      });
      const beatGraphXml = await loadStoryBibleGraphContext(this.cwd, config, [
        beatGuidance,
        this.state.chapterTitle || '',
        header.chapterSummary || '',
        prevBeat?.planDraft || ''
      ]);
      const beatContextBlock = [
        priorSummaries.length > 0 ? `### Prior Beats in Chapter ${chNum}:\n${priorSummaries.map((s) => `- ${s}`).join('\n')}` : '',
        prevBeat?.planDraft ? `### Immediate Preceding Beat Plan (Beat ${beatNum - 1}):\n${stripCreativityComments(prevBeat.planDraft)}` : ''
      ].filter(Boolean).join('\n\n') || '(First beat of this chapter)';

      const profile = getExecutionProfile('PLAN_CHAPTER_BEAT', config);
      const prompt = `${instructions ? `<system_instructions>\n${instructions.trim()}\n</system_instructions>\n\n` : ''}${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${beatGraphXml ? `${beatGraphXml}\n\n` : ''}${macroBlock ? `<macro_story_continuity>\n${macroBlock}\n</macro_story_continuity>\n\n` : ''}${beatOriginalXml ? `${beatOriginalXml}\n\n` : ''}${tasteCtx.xml ? `${tasteCtx.xml}\n\n` : ''}<chapter_foundation>
Chapter Title: ${this.state.chapterTitle || header.title || `Chapter ${chNum}`}
Chapter Summary: ${header.chapterSummary || this.state.foundation.events || ''}
${header.chapterInstructions ? `Chapter Instructions: ${header.chapterInstructions}` : ''}
</chapter_foundation>

<chapter_beats_context>
${beatContextBlock}
</chapter_beats_context>

${buildPlanningCreativityDirective('balanced', 'beat')}

### OBJECTIVE FOR BEAT ${beatNum}:
${beatGuidance || 'Advance the chapter narrative arc with concrete character tension and pacing.'}
${feedback ? `\nRevision Feedback:\n${feedback}` : ''}

Generate the deterministic, complete scene blueprint for Beat ${beatNum} defining the entire scene chronologically from start to end:
### Beat ${beatNum}: [Short Beat Title]
- **Characters:** [Comma-separated character names matching Story Bible]
- **Setting:** [Location and time/environment]
- **Beat Outline:**
1. [Exact chronological physical action / movement and how it occurs]
2. Speaker to Listener (how): "Verbatim or author-intended line"
3. [Exact physical reaction, non-verbal interaction, or subsequent step as it occurs]
- **Author's Notes:** [Emotional texture, subtext, and creative vision]
- **Beat Instructions:** [Concise beat-level prose directives: pacing, tone, and emotional distance]`;

      await this._waitCooldown({
        config,
        modelKey: 'large',
        estimatedTokens: 1600,
        label: `Planning Beat ${beatNum}`
      });

      const draftRaw = await this.groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: PLAN_SINGLE_BEAT_SYSTEM_PROMPT },
          { role: 'user', content: prompt }
        ],
        temperature: profile.temperaturePlan,
        maxTokens: profile.maxTokens,
        reasoningEffort: profile.reasoningEffort,
        sessionId: `wizard_plan_ch${chNum}_b${beatNum}`,
        workflow: 'PLAN_CHAPTER_BEAT',
        signal: this.abortController.signal
      });
      this.groqClient?.quotaManager?.recordGenerationEnd?.();

      const rawPlanDraft = upsertBeatOriginalNotes(stripCreativityComments(draftRaw), beat.notes || '');
      const planDraft = await autoTagTextWithWorkspaceBible(rawPlanDraft, this.cwd, config, {
        filePath: `project/chapter-${padChapter(chNum)}/plan.md`,
        removeLegacyBoilerplate: true,
        stripUnresolvedTags: true
      });
      const parsed = parseBeatsFromPlan(planDraft)[0];
      beat.title = parsed?.title || `Beat ${beatNum}`;
      beat.planDraft = planDraft;
      beat.planStatus = 'ready';

      // Run Plan Critic (lightweight deterministic + small model audit)
      try {
        beat.planCritic = await runPlanCritic({
          beatPlanMarkdown: planDraft,
          authorOriginalNotes: beat.notes || '',
          authorGuidance: beatGuidance,
          chapterSummary: header.chapterSummary || this.state.foundation.events || '',
          priorBeatsText: priorSummaries.join('\n'),
          tier1Chunks: tier1,
          cwd: this.cwd,
          groqClient: this.groqClient,
          config,
          signal: this.abortController.signal,
          sessionId: `wizard_plan_critic_ch${chNum}_b${beatNum}`
        });
      } catch {}
    } catch (err) {
      if (err?.name === 'AbortError') return;
      beat.planStatus = 'error';
      beat.planError = err?.message || `Failed to plan Beat ${beatNum}.`;
      if (!beat.planDraft) {
        beat.planDraft = buildFallbackBeatPlan(beatNum, beat.title, beat.events, beat.notes);
      }
    }
    this._emitState();
  }

  async finishChapterPlan({ currentBeatNum = null, events = '', notes = '' } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');

    // Queue current beat if author filled it before clicking Finish
    if (currentBeatNum && Number(currentBeatNum) >= 1) {
      const bNum = Number(currentBeatNum);
      const hasInput = Boolean(String(events || '').trim() || String(notes || '').trim());
      const existing = this.state.beats.find((b) => b.num === bNum);
      if (hasInput || (existing && existing.planStatus === 'ready')) {
        await this.submitBeatInput({ beatNum: bNum, events, notes, advance: false });
      }
    }

    // Drop trailing completely empty beat slot that was never filled
    this.state.beats = this.state.beats.filter(
      (b) => b.events?.trim() || b.notes?.trim() || b.planDraft?.trim() || b.planStatus === 'queued' || b.planStatus === 'generating'
    );

    if (this.state.foundation.status === 'idle' && (this.state.foundation.title || this.state.foundation.events || this.state.foundation.notes)) {
      this.state.foundation.status = 'queued';
      this._enqueue(`Planning Chapter ${this.state.chapterNum} Foundation`, () => this._runFoundationJob());
    }

    // Immediately enter progressive Plan Review — ready beats are editable while remaining jobs stream in!
    this.state.phase = 'plan_review';
    this._emitState();
    return this.getState();
  }

  async approvePlanForQuestions() {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const stillPlanning =
      this.state.foundation.status === 'queued' ||
      this.state.foundation.status === 'generating' ||
      this.state.beats.some((b) => b.planStatus === 'queued' || b.planStatus === 'generating');
    if (stillPlanning) {
      throw new Error('Wait for remaining plan sections to finish generating before approving.');
    }
    if (this.state.beats.length === 0) {
      throw new Error('Add at least one beat before continuing.');
    }

    // Generate clarifying questions strictly from the approved & author-edited plan
    this.state.clarifications = { status: 'generating', header: '', items: [] };
    this.state.phase = 'clarifications';
    this._emitState();
    this._enqueue('Generating clarifying questions', () => this._runPlanClarificationsJob());
    return this.getState();
  }

  async _runPlanClarificationsJob() {
    const sessionState = this.state;
    const epoch = this.generationEpoch;
    if (!sessionState) return;
    const config = this.getConfig();
    if (!this.groqClient?.chatCompletion) {
      sessionState.clarifications = { status: 'skipped', header: '', items: [] };
      await this.approvePlanAndStartWriting();
      return;
    }

    const planPreview = await this._assembleChapterPlanMarkdown({ includeClarifications: false });
    if (this.state !== sessionState || this.generationEpoch !== epoch) return;
    if (parseBeatsFromPlan(planPreview).length === 0) {
      sessionState.clarifications = { status: 'skipped', header: '', items: [] };
      await this.approvePlanAndStartWriting();
      return;
    }

    sessionState.clarifications = { status: 'generating', header: '', items: [] };
    sessionState.phase = 'clarifications';
    this._emitState();

    try {
      const qProfile = getExecutionProfile('PLAN_BEAT_QUESTIONS', config);
      await this._waitCooldown({
        config,
        modelKey: 'large',
        estimatedTokens: 1500,
        label: 'Generating clarifying questions'
      });
      if (this.state !== sessionState || this.generationEpoch !== epoch) return;

      const draft = await this.groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Project Title: ${config.projectTitle || 'Novel'}\nTarget: Chapter ${sessionState.chapterNum} Plan\n\n${stripCreativityComments(planPreview)}`
          }
        ],
        temperature: qProfile.temperaturePlan,
        maxTokens: qProfile.maxTokens,
        reasoningEffort: qProfile.reasoningEffort,
        sessionId: `wizard_plan_q_ch${sessionState.chapterNum}`,
        workflow: 'PLAN_BEAT_QUESTIONS',
        signal: this.abortController.signal
      });
      if (this.state !== sessionState || this.generationEpoch !== epoch) return;
      this.groqClient?.quotaManager?.recordGenerationEnd?.();

      const parsed = parseClarificationQuestions(draft);
      if (parsed.items.length > 0) {
        sessionState.clarifications = {
          status: 'ready',
          header: parsed.header || '',
          items: parsed.items
        };
        sessionState.phase = 'clarifications';
        this._emitState();
      } else {
        sessionState.clarifications = { status: 'skipped', header: '', items: [] };
        await this.approvePlanAndStartWriting();
      }
    } catch (err) {
      if (err?.name === 'AbortError' || this.state !== sessionState || this.generationEpoch !== epoch) return;
      sessionState.clarifications = { status: 'skipped', header: '', items: [] };
      await this.approvePlanAndStartWriting();
    }
  }

  async submitClarifications({ items = [], skipAll = false } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    if (skipAll) {
      this.state.clarifications.status = 'skipped';
    } else if (Array.isArray(items)) {
      const byId = new Map(items.map((x) => [x.id, String(x.answer ?? '').trim()]));
      this.state.clarifications.items = (this.state.clarifications.items || []).map((q) => ({
        ...q,
        answer: byId.has(q.id) ? byId.get(q.id) : q.answer
      }));
      this.state.clarifications.status = 'done';
    }
    // Pass answers straight into Write Beats WITHOUT regenerating the plan!
    await this.approvePlanAndStartWriting();
    return this.getState();
  }

  updateFoundationDraft({ title, content } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    if (typeof title === 'string') {
      this.state.chapterTitle = title.trim();
      this.state.foundation.title = title.trim();
    }
    if (typeof content === 'string') {
      this.state.foundation.draft = content;
      this.state.foundation.status = 'ready';
    }
    this._emitState();
    return this.getState();
  }

  updateBeatPlanDraft({ beatNum, content } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const beat = this._ensureBeat(beatNum);
    beat.planDraft = String(content || '');
    const parsed = parseBeatsFromPlan(beat.planDraft)[0];
    if (parsed?.title) beat.title = parsed.title;
    beat.planStatus = 'ready';
    this._emitState();
    return this.getState();
  }

  async resolveMissingEntity({ kind, name, resolution = 'added' } = {}) {
    if (!this.state) return null;
    if (resolution === 'dismissed' && kind && name) {
      await addIgnoredEntity(this.cwd, { kind, name });
    }
    return this.refreshMissingEntities();
  }

  async refreshMissingEntities() {
    if (!this.state) return null;
    const knownCharacterNames = await loadKnownStoryBibleCharacterNames(this.cwd);
    const knownLocationNames = await loadKnownStoryBibleLocationNames(this.cwd);
    const ignoredEntities = await loadIgnoredEntities(this.cwd);

    let changed = false;
    for (const beat of this.state.beats || []) {
      const currentList = beat?.planCritic?.missingEntities;
      if (!Array.isArray(currentList) || currentList.length === 0) continue;
      const nextList = filterResolvedMissingEntities(currentList, {
        knownCharacterNames,
        knownLocationNames,
        ignoredEntities
      });
      if (nextList.length !== currentList.length) {
        beat.planCritic = {
          ...beat.planCritic,
          missingEntities: nextList
        };
        changed = true;
      }
    }
    if (changed) {
      this._emitState();
    }
    return this.getState();
  }

  async retryBeatPlan({ beatNum, feedback = '', fixCriticIndices = null } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const beat = this._ensureBeat(beatNum);
    let combinedFeedback = String(feedback || '').trim();
    if (Array.isArray(fixCriticIndices) && beat.planCritic?.issues?.length) {
      const selected = (fixCriticIndices.length > 0
        ? fixCriticIndices.map((idx) => beat.planCritic.issues[idx]).filter(Boolean)
        : beat.planCritic.issues);
      if (selected.length > 0) {
        const criticNote = `Fix these Plan Critic issues:\n${selected.map((iss, i) => `${i + 1}. ${iss.description}${iss.fixSuggestion ? ` (${iss.fixSuggestion})` : ''}`).join('\n')}`;
        combinedFeedback = [combinedFeedback, criticNote].filter(Boolean).join('\n\n');
      }
    }
    beat.planStatus = 'queued';
    this._emitState();
    this._enqueue(`Re-planning Beat ${beat.num}`, () => this._runBeatPlanJob(beat.num, combinedFeedback));
    return this.getState();
  }

  async savePlanOnly() {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const padded = padChapter(chNum);
    const chapterDir = path.join(this.cwd, 'project', `chapter-${padded}`);
    const planFile = path.join(chapterDir, 'plan.md');
    const relPlan = this._relPlanPath(chNum);
    const relCondensed = `.condensed/chapters/chapter-${padded}/chapter-so-far.md`;

    const fullPlan = await this._assembleChapterPlanMarkdown({ includeClarifications: true });
    await fs.mkdir(chapterDir, { recursive: true });
    await createBackup(planFile, this.cwd);
    await fs.writeFile(planFile, fullPlan, 'utf8');
    await setActiveBeat(chNum, 1, this.cwd);

    // Condense planned beats into .condensed/chapters/chapter-XX/chapter-so-far.md
    const parsedBeats = parseBeatsFromPlan(fullPlan);
    for (const b of parsedBeats) {
      try {
        await saveCondensedBeatPlan({
          chapterNum: chNum,
          beatNum: b.num,
          beatTitle: b.title,
          planText: b.rawBlock,
          groqClient: this.groqClient,
          cwd: this.cwd,
          config
        });
      } catch {}
    }
    await pruneCondensedBeatsNotIn(chNum, parsedBeats.map((b) => b.num), this.cwd);
    await this.performSync('wizard-plan').catch(() => {});

    this.broadcast('workspace:filesChanged', { paths: [relPlan, relCondensed], source: 'wizard' });
    if (this.conversationMgr?.recordWorkflowEvent) {
      await this.conversationMgr.recordWorkflowEvent({
        workflow: 'plan_chapter',
        summary: `Saved Ch ${chNum} plan (${parsedBeats.length} beat${parsedBeats.length === 1 ? '' : 's'}) via Chapter Wizard`,
        chapterNum: chNum,
        filePath: relPlan
      }).catch(() => {});
    }
    return { planPath: relPlan, beatCount: parsedBeats.length };
  }

  async approvePlanAndStartWriting() {
    if (!this.state) throw new Error('No active chapter wizard session.');
    await this.savePlanOnly();

    this.state.phase = 'writing';
    this.state.staleLaterFromBeat = null;
    const sorted = [...this.state.beats].sort((a, b) => a.num - b.num);
    const firstUnwritten = sorted.find((b) => b.writeStatus !== 'accepted');
    if (!firstUnwritten) {
      this.state.phase = 'completed';
      this._emitState();
      return this.getState();
    }

    this.state.activeWriteBeatNum = firstUnwritten.num;
    this._emitState();

    // Auto-queue ALL unwritten beats sequentially in the backend (no waiting for per-beat Accept!)
    this._queueAllBeatsForWriting();
    return this.getState();
  }

  _queueAllBeatsForWriting() {
    if (!this.state) return;
    const sorted = [...this.state.beats].sort((a, b) => a.num - b.num);
    for (const beat of sorted) {
      if (beat.writeStatus === 'idle' || beat.writeStatus === 'error') {
        this._queueBeatWriteIfNeeded(beat.num, '');
      }
    }
  }

  _queueBeatWriteIfNeeded(beatNum, feedback = '') {
    const beat = this.state?.beats?.find((b) => b.num === beatNum);
    if (!beat) return;
    if (!feedback && (beat.writeStatus === 'queued' || beat.writeStatus === 'generating' || beat.writeStatus === 'ready' || beat.writeStatus === 'accepted')) {
      return;
    }
    beat.writeStatus = 'queued';
    beat.writeError = '';
    this._emitState();
    this._enqueue(`Drafting Beat ${beat.num} prose`, () => this._runBeatWriteJob(beat.num, feedback));
  }

  _maybePrefetchNextBeat(completedOrActiveBeatNum) {
    if (!this.state || this.state.phase !== 'writing') return;
    if (completedOrActiveBeatNum !== this.state.activeWriteBeatNum) return;
    const sorted = [...this.state.beats].sort((a, b) => a.num - b.num);
    const idx = sorted.findIndex((b) => b.num === completedOrActiveBeatNum);
    if (idx === -1 || idx + 1 >= sorted.length) return;
    const nextBeat = sorted[idx + 1];
    if (nextBeat.writeStatus === 'idle') {
      this._queueBeatWriteIfNeeded(nextBeat.num, '');
    }
  }

  async _runBeatWriteJob(beatNum, feedback = '') {
    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const padded = padChapter(chNum);
    const beat = this.state.beats.find((b) => b.num === beatNum);
    if (!beat) return;

    beat.writeStatus = 'generating';
    beat.writeError = '';
    this._emitState();

    try {
      const planFile = path.join(this.cwd, 'project', `chapter-${padded}`, 'plan.md');
      const planContent = await fs.readFile(planFile, 'utf8').catch(() => '');
      const parsedPlanBeats = parseBeatsFromPlan(planContent);
      const beatPlanObj = parsedPlanBeats.find((b) => b.num === beatNum) || {
        num: beatNum,
        title: beat.title,
        characters: '',
        setting: '',
        location: '',
        beatOutline: beat.events,
        action: beat.events,
        authorNotes: beat.notes,
        instructions: '',
        rawBlock: beat.planDraft
      };

      const { chapterSummary, chapterInstructions } = parseChapterPlanHeader(planContent);
      const instructions = await loadInstructions(this.cwd);
      const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({
        currentChapterNum: chNum,
        cwd: this.cwd
      });

      const tailWordLimit = config?.generation?.continuityTailWords || 350;
      const isPaid = this._isPaid(config);
      const beatQuery = [beatPlanObj.characters, beatPlanObj.location, beatPlanObj.title, (beatPlanObj.action || '').slice(0, 220), feedback]
        .filter(Boolean)
        .join(' ') || `Chapter ${chNum} Beat ${beatNum}`;

      const { tier1, tier2 } = await retrieveBeatRagContext({
        baseQueryTerms: beatQuery,
        embedder: this.embedder,
        vectorStore: this.vectorStore,
        reranker: this.reranker,
        isPaid,
        topKBible: 5,
        topKTier2: 3,
        cwd: this.cwd,
        config
      });

      // Build preceding continuity: use canon-verified .condensed/ for accepted beats,
      // and IN-MEMORY provisional summary + draft tail for unaccepted Beat N-1 (never polluting .condensed/!)
      const condensedEntries = await getCondensedChapterEntries(chNum, this.cwd);
      const priorCondensedLines = [];
      let lastProseSnippet = '';

      const sortedAll = [...this.state.beats].sort((a, b) => a.num - b.num);
      const priorBeats = sortedAll.filter((b) => b.num < beatNum);
      for (const pb of priorBeats) {
        if (pb.writeStatus === 'accepted') {
          const found = condensedEntries.find((c) => c.num === pb.num);
          if (found) priorCondensedLines.push(formatCondensedBeatForPrompt(found));
        } else if (pb.writeDraft) {
          priorCondensedLines.push(pb.provisionalSummary || buildProvisionalBeatSummary(pb.num, pb.title, pb.writeDraft));
        }
      }

      if (priorBeats.length > 0) {
        const immediatePrev = priorBeats[priorBeats.length - 1];
        const prevText = immediatePrev.writeDraft || '';
        if (prevText) {
          lastProseSnippet = getLastNWords(prevText, tailWordLimit);
        }
      }

      // Downstream anchor if Beat N+1 already exists in chapter.md
      let downstreamContext = '';
      const nextInState = sortedAll.find((b) => b.num === beatNum + 1);
      if (nextInState && nextInState.writeStatus === 'accepted' && nextInState.writeDraft) {
        downstreamContext = `#### Upcoming Scene Anchor (Beat ${nextInState.num} Opening):\n"${getFirstNWords(nextInState.writeDraft, 150)}..."\n`;
      }

      const nextBeatCondensed = condensedEntries.find((c) => c.num === beatNum + 1);
      const foresightBlock = nextBeatCondensed
        ? `### Next Scene Foresight Horizon (Beat ${nextBeatCondensed.num}):\n${extractFactsOnlyFromCondensed(nextBeatCondensed.text)}`
        : (beatNum === sortedAll[sortedAll.length - 1]?.num
            ? '### Scene Foresight Horizon:\n(Chapter Climax & Resolution Beat)'
            : '');

      const tasteCtx = await retrieveAuthorTasteContext({
        queryText: beatQuery,
        cwd: this.cwd,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        reranker: this.reranker,
        config,
        topK: 3,
        scope: 'writing'
      });

      const activeStyle = assemblePlanningStyle(config);
      const globalInstructionsBlock = instructions?.trim()
        ? (activeStyle && !instructions.includes(activeStyle) ? `${activeStyle}\n\n${instructions.trim()}` : instructions.trim())
        : (activeStyle || '(Deliver immersive, sensory-rich prose in consistent POV and tense.)');

      const systemPrompt = `You are an acclaimed novelist writing narrative prose for a novel chapter.
You write ONE BEAT at a time with uncompromising psychological depth, sensory immersion, and scene grounding.

<global_writing_instructions>
${globalInstructionsBlock}
</global_writing_instructions>
${chapterInstructions ? `\n<chapter_writing_instructions>\n${chapterInstructions}\n</chapter_writing_instructions>\n` : ''}
${buildCreativityDirective('off')}

${WRITE_BEAT_SYSTEM_PROMPT}`;

      const macroBlock = [
        storySoFar ? `### Story So Far:\n${storySoFar}` : '',
        previousChapterSummary ? `### Chapter ${chNum - 1} Summary:\n${previousChapterSummary}` : '',
        chapterSummary ? `### Chapter ${chNum} Summary:\n${chapterSummary}` : ''
      ].filter(Boolean).join('\n\n');

      const beatClarifications = parseBeatClarifications(planContent, beatNum);
      const storyBibleXml = tier1.length > 0 ? buildStoryBibleContext(tier1) : '';
      const authorOriginalXml = buildAuthorOriginalInstructionsContext({
        globalStyle: config?.writingStyle || '',
        chapterOriginalNotes: this.state.foundation.notes || '',
        beatOriginalNotes: beatPlanObj.authorOriginalNotes || beat.notes || ''
      });

      const userPrompt = `${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${macroBlock ? `${macroBlock}\n\n` : ''}${authorOriginalXml ? `${authorOriginalXml}\n\n` : ''}${tasteCtx.xml ? `${tasteCtx.xml}\n\n` : ''}${priorCondensedLines.length > 0 ? `### Preceding Scenes in Chapter ${chNum}:\n${priorCondensedLines.map((l) => `- ${l}`).join('\n')}\n\n` : '(Opening beat of this chapter)\n\n'}${lastProseSnippet ? `### Verbatim Tail of Preceding Scene (Bridge seamlessly from here):\n"...${lastProseSnippet}"\n\n` : ''}${downstreamContext ? `${downstreamContext}\n\n` : ''}${foresightBlock ? `${foresightBlock}\n\n` : ''}### ACTIVE BEAT TO WRITE: Beat ${beatNum}${beatPlanObj.title ? ` — ${beatPlanObj.title}` : ''}
- **Characters:** ${beatPlanObj.characters || 'Unspecified'}
- **Setting:** ${beatPlanObj.setting || beatPlanObj.location || 'Unspecified'}
- **Beat Outline:**
${beatPlanObj.beatOutline || beatPlanObj.action || beat.events || ''}
- **Author's Notes:** ${beatPlanObj.authorNotes || beat.notes || ''}
${beatPlanObj.instructions ? `- **Beat Instructions:** ${beatPlanObj.instructions}\n` : ''}${beatClarifications ? `\n### Author Beat Clarifications:\n${beatClarifications}\n` : ''}${feedback ? `\n### Revision Feedback (Address carefully):\n${feedback}\n` : ''}${beat.writeDraft && feedback ? `\n### Previous Draft to Revise:\n"""\n${beat.writeDraft}\n"""\n` : ''}
Output ONLY the continuous narrative prose for Beat ${beatNum}. Do NOT include headings, beat markers, or planning tags.`;

      const profile = getExecutionProfile(feedback ? 'EDIT_BEAT' : 'WRITE_BEAT', config);
      await this._waitCooldown({
        config,
        modelKey: 'large',
        estimatedTokens: 2000,
        label: `Drafting Beat ${beatNum} prose`
      });

      const draftedProse = await this.groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: profile.temperatureWrite,
        maxTokens: profile.maxTokens,
        reasoningEffort: profile.reasoningEffort,
        sessionId: `wizard_write_ch${chNum}_b${beatNum}`,
        workflow: feedback ? 'EDIT_BEAT' : 'WRITE_BEAT',
        signal: this.abortController.signal
      });
      this.groqClient?.quotaManager?.recordGenerationEnd?.();

      beat.writeDraft = String(draftedProse || '').trim();
      beat.provisionalSummary = buildProvisionalBeatSummary(beatNum, beat.title, beat.writeDraft);
      beat.staleContinuity = false;
      beat.staleReason = '';

      // Continuity Critic audit (if enabled)
      if (config?.generation?.enableContinuityCritic !== false) {
        try {
          beat.writeCritic = await runContinuityCritic({
            beatProse: beat.writeDraft,
            beat: beatPlanObj,
            tier1Chunks: tier1,
            tier2Chunks: tier2,
            pastChapterSummaries: macroBlock,
            lastProseSnippet,
            planContent,
            surroundingCondensedBeats: priorCondensedLines,
            chapterSummary,
            beatClarifications,
            chapterInstructions,
            globalInstructions: globalInstructionsBlock,
            groqClient: this.groqClient,
            sessionId: `wizard_critic_ch${chNum}_b${beatNum}`,
            signal: this.abortController.signal
          });
        } catch {}
      } else {
        beat.writeCritic = null;
      }

      beat.writeStatus = 'ready';
      this._emitState();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      beat.writeStatus = 'error';
      beat.writeError = err?.message || `Failed to draft Beat ${beatNum}.`;
      this._emitState();
    }
  }

  _markLaterBeatsStale(beatNum, reason) {
    const later = (this.state?.beats || []).filter((b) => b.num > beatNum);
    let flagged = false;
    for (const lb of later) {
      if (lb.writeStatus === 'queued' || lb.writeStatus === 'generating' || lb.writeStatus === 'ready' || lb.writeStatus === 'accepted') {
        lb.staleContinuity = true;
        lb.staleReason = reason;
        flagged = true;
      }
    }
    if (flagged && this.state) {
      const nextNum = beatNum + 1;
      if (!this.state.staleLaterFromBeat || nextNum < this.state.staleLaterFromBeat) {
        this.state.staleLaterFromBeat = nextNum;
      }
    }
  }

  _markNextBeatStaleIfNeeded(beatNum, reason) {
    this._markLaterBeatsStale(beatNum, reason);
  }

  updateBeatWriteDraft({ beatNum, content } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const num = Number(beatNum);
    const beat = this.state.beats.find((b) => b.num === num);
    if (!beat) throw new Error(`Beat ${num} not found.`);
    const nextText = String(content ?? '');
    if (nextText !== (beat.writeDraft || '')) {
      beat.writeDraft = nextText;
      beat.provisionalSummary = buildProvisionalBeatSummary(num, beat.title, nextText);
      this._markLaterBeatsStale(num, `Beat ${num} was edited after later beats were drafted.`);
      this._emitState();
    }
    return this.getState();
  }

  async regenerateLaterBeats({ fromBeatNum } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const startNum = Number(fromBeatNum || this.state.staleLaterFromBeat);
    if (!Number.isInteger(startNum) || startNum < 1) {
      throw new Error('Valid fromBeatNum is required.');
    }
    const targets = [...this.state.beats]
      .filter((b) => b.num >= startNum)
      .sort((a, b) => a.num - b.num);
    if (targets.length === 0) return this.getState();

    this.state.staleLaterFromBeat = null;
    for (const b of targets) {
      b.staleContinuity = false;
      b.staleReason = '';
      b.writeError = '';
      b.writeStatus = 'queued';
    }
    this._emitState();
    for (const b of targets) {
      this._enqueue(`Regenerating Beat ${b.num} for continuity`, () =>
        this._runBeatWriteJob(b.num, 'Ensure seamless continuity with the revised preceding beat(s).')
      );
    }
    return this.getState();
  }

  async acceptAllAndFinishChapter({ drafts = {} } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const sorted = [...this.state.beats].sort((a, b) => a.num - b.num);
    if (sorted.length === 0) throw new Error('No beats to accept.');

    const stillGenerating = sorted.some((b) => b.writeStatus === 'queued' || b.writeStatus === 'generating');
    if (stillGenerating) {
      throw new Error('Wait for all beats to finish generating before accepting the chapter.');
    }

    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const padded = padChapter(chNum);
    const chapterDir = path.join(this.cwd, 'project', `chapter-${padded}`);
    const chapterFile = path.join(chapterDir, 'chapter.md');
    const summaryFile = path.join(chapterDir, 'summary.md');
    const relChapterPath = this._relChapterPath(chNum);
    const relCondensedPath = `.condensed/chapters/chapter-${padded}/chapter-so-far.md`;

    // Validate all beats' prose up front before committing any beat to disk
    const resolvedBeats = sorted.map((beat) => {
      const originalDraft = beat.writeDraft || '';
      const override = drafts && Object.prototype.hasOwnProperty.call(drafts, beat.num)
        ? drafts[beat.num]
        : (drafts && Object.prototype.hasOwnProperty.call(drafts, String(beat.num))
          ? drafts[String(beat.num)]
          : undefined);
      const finalProse = String(override ?? originalDraft).trim();
      if (!finalProse) {
        throw new Error(`Beat ${beat.num} prose cannot be empty.`);
      }
      return { beat, originalDraft, finalProse };
    });

    await fs.mkdir(chapterDir, { recursive: true });

    const editSamples = [];
    for (const { beat, originalDraft, finalProse } of resolvedBeats) {
      if (originalDraft && finalProse !== originalDraft.trim()) {
        editSamples.push({ beatNum: beat.num, before: originalDraft, after: finalProse });
      }
      beat.writeDraft = finalProse;
      beat.writeStatus = 'accepted';
      beat.provisionalSummary = '';
      beat.staleContinuity = false;
      beat.staleReason = '';

      await commitBeatToChapter({
        chapterFile,
        chapterDir,
        beatNum: beat.num,
        finalProse,
        cwd: this.cwd,
        ui: makeSilentUi(this.abortController.signal, () => {})
      });

      try {
        await saveCondensedBeatProse({
          chapterNum: chNum,
          beatNum: beat.num,
          beatTitle: beat.title,
          proseText: finalProse,
          planText: beat.planDraft || beat.events || '',
          groqClient: this.groqClient,
          cwd: this.cwd,
          config
        });
      } catch {}
    }

    this.state.staleLaterFromBeat = null;
    this.broadcast('workspace:filesChanged', { paths: [relChapterPath, relCondensedPath], source: 'wizard' });

    if (config?.generation?.enableTasteLearning !== false) {
      for (const sample of editSamples) {
        learnFromAuthorChange({
          cwd: this.cwd,
          groqClient: this.groqClient,
          vectorStore: this.vectorStore,
          embedder: this.embedder,
          config,
          sourcePath: relChapterPath,
          changeKind: 'wizard_beat_edit',
          scope: 'writing',
          beforeContent: sample.before,
          afterContent: sample.after,
          contextLabel: `Chapter ${chNum} Beat ${sample.beatNum} Prose`
        }).catch(() => {});
      }
    }

    this.state.phase = 'completed';
    this.state.summaryStatus = 'generating';
    this._emitState();

    try {
      await generateChapterSummary({
        chapterNum: chNum,
        chapterFile,
        summaryFile,
        groqClient: this.groqClient,
        cwd: this.cwd,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        config,
        ui: makeSilentUi(this.abortController.signal, () => {})
      });
      this.state.summaryStatus = 'ready';
      this.state.summaryPath = this._relSummaryPath(chNum);
      this.broadcast('workspace:filesChanged', {
        paths: [this._relSummaryPath(chNum), '.condensed/story-so-far.md'],
        source: 'wizard'
      });
    } catch {
      this.state.summaryStatus = 'error';
    }

    this._emitState();
    return this.getState();
  }

  async acceptBeat({ beatNum, content } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const num = Number(beatNum);
    const beat = this.state.beats.find((b) => b.num === num);
    if (!beat) throw new Error(`Beat ${num} not found.`);

    const config = this.getConfig();
    const chNum = this.state.chapterNum;
    const padded = padChapter(chNum);
    const chapterDir = path.join(this.cwd, 'project', `chapter-${padded}`);
    const chapterFile = path.join(chapterDir, 'chapter.md');
    const summaryFile = path.join(chapterDir, 'summary.md');
    const relChapterPath = this._relChapterPath(chNum);
    const relCondensedPath = `.condensed/chapters/chapter-${padded}/chapter-so-far.md`;

    const originalDraft = beat.writeDraft || '';
    const finalProse = String(content ?? originalDraft).trim();
    if (!finalProse) throw new Error('Beat prose cannot be empty.');

    const wasEdited = Boolean(originalDraft && finalProse !== originalDraft.trim());
    if (wasEdited) {
      this._markNextBeatStaleIfNeeded(num, `Beat ${num} prose was edited after Beat ${num + 1} started drafting.`);
    }

    beat.writeDraft = finalProse;
    beat.writeStatus = 'accepted';
    beat.provisionalSummary = '';
    this._emitState();

    // Commit to chapter.md with backup
    await commitBeatToChapter({
      chapterFile,
      chapterDir,
      beatNum: num,
      finalProse,
      cwd: this.cwd,
      ui: makeSilentUi(this.abortController.signal, () => {})
    });

    // Canon-verified condensation into .condensed/chapters/chapter-XX/chapter-so-far.md
    try {
      await saveCondensedBeatProse({
        chapterNum: chNum,
        beatNum: num,
        beatTitle: beat.title,
        proseText: finalProse,
        planText: beat.planDraft || beat.events || '',
        groqClient: this.groqClient,
        cwd: this.cwd,
        config
      });
    } catch {}

    this.broadcast('workspace:filesChanged', { paths: [relChapterPath, relCondensedPath], source: 'wizard' });

    if (wasEdited && config?.generation?.enableTasteLearning !== false) {
      learnFromAuthorChange({
        cwd: this.cwd,
        groqClient: this.groqClient,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        config,
        sourcePath: relChapterPath,
        changeKind: 'wizard_beat_edit',
        scope: 'writing',
        beforeContent: originalDraft,
        afterContent: finalProse,
        contextLabel: `Chapter ${chNum} Beat ${num} Prose`
      }).catch(() => {});
    }

    // Advance to next beat or finalize chapter summary
    const sorted = [...this.state.beats].sort((a, b) => a.num - b.num);
    const idx = sorted.findIndex((b) => b.num === num);
    const nextBeat = idx !== -1 && idx + 1 < sorted.length ? sorted[idx + 1] : null;

    if (nextBeat) {
      this.state.activeWriteBeatNum = nextBeat.num;
      await setActiveBeat(chNum, nextBeat.num, this.cwd);
      this._emitState();
      if (nextBeat.writeStatus === 'idle') {
        this._queueBeatWriteIfNeeded(nextBeat.num, '');
      } else if (nextBeat.writeStatus === 'ready') {
        // Keep strictly 1 beat ahead!
        this._maybePrefetchNextBeat(nextBeat.num);
      }
      return this.getState();
    }

    // Final beat accepted -> run canonical chapter summary + update story-so-far.md + sync LanceDB
    this.state.phase = 'completed';
    this.state.summaryStatus = 'generating';
    this._emitState();

    try {
      await generateChapterSummary({
        chapterNum: chNum,
        chapterFile,
        summaryFile,
        groqClient: this.groqClient,
        cwd: this.cwd,
        vectorStore: this.vectorStore,
        embedder: this.embedder,
        config,
        ui: makeSilentUi(this.abortController.signal, () => {})
      });
      this.state.summaryStatus = 'ready';
      this.state.summaryPath = this._relSummaryPath(chNum);
      this.broadcast('workspace:filesChanged', {
        paths: [this._relSummaryPath(chNum), '.condensed/story-so-far.md'],
        source: 'wizard'
      });
    } catch {
      this.state.summaryStatus = 'error';
    }

    this._emitState();
    return this.getState();
  }

  async retryBeatWrite({ beatNum, feedback = '', fixCriticIndices = null } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const num = Number(beatNum);
    const beat = this.state.beats.find((b) => b.num === num);
    if (!beat) throw new Error(`Beat ${num} not found.`);

    let combinedFeedback = String(feedback || '').trim();
    if (Array.isArray(fixCriticIndices) && beat.writeCritic?.issues?.length) {
      const selected = fixCriticIndices.length > 0
        ? fixCriticIndices.map((idx) => beat.writeCritic.issues[idx]).filter(Boolean)
        : beat.writeCritic.issues;
      if (selected.length > 0) {
        const criticNote = `Fix these Continuity Critic issues:\n${selected.map((iss, i) => `${i + 1}. ${iss.description}${iss.fixSuggestion ? ` (${iss.fixSuggestion})` : ''}`).join('\n')}`;
        combinedFeedback = [combinedFeedback, criticNote].filter(Boolean).join('\n\n');
      }
    }

    this._markNextBeatStaleIfNeeded(num, `Beat ${num} was regenerated after Beat ${num + 1} started drafting.`);
    beat.writeStatus = 'queued';
    this._emitState();
    this._enqueue(`Re-drafting Beat ${num} prose`, () => this._runBeatWriteJob(num, combinedFeedback || 'Improve prose polish, continuity, and fidelity to the approved beat plan.'));
    return this.getState();
  }

  async regenerateStaleBeat({ beatNum } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const num = Number(beatNum);
    const beat = this.state.beats.find((b) => b.num === num);
    if (!beat) throw new Error(`Beat ${num} not found.`);
    beat.staleContinuity = false;
    beat.staleReason = '';
    beat.writeStatus = 'queued';
    this._emitState();
    this._enqueue(`Regenerating Beat ${num} for continuity`, () => this._runBeatWriteJob(num, 'Ensure seamless continuity with the revised preceding beat.'));
    return this.getState();
  }

  dismissStaleFlag({ beatNum } = {}) {
    if (!this.state) throw new Error('No active chapter wizard session.');
    const beat = this.state.beats.find((b) => b.num === Number(beatNum));
    if (beat) {
      beat.staleContinuity = false;
      beat.staleReason = '';
      this._emitState();
    }
    return this.getState();
  }

  setNavigation({ inputPage, activeWriteBeatNum, minimized } = {}) {
    if (!this.state) return null;
    if (typeof inputPage === 'number' && inputPage >= 0) {
      this.state.inputPage = inputPage;
      if (inputPage >= 1) this._ensureBeat(inputPage);
    }
    if (typeof activeWriteBeatNum === 'number' && activeWriteBeatNum >= 1) {
      this.state.activeWriteBeatNum = activeWriteBeatNum;
    }
    if (typeof minimized === 'boolean') {
      this.state.minimized = minimized;
    }
    this._emitState();
    return this.getState();
  }

  cancelAndReset() {
    this.generationEpoch += 1;
    try { this.abortController.abort(); } catch {}
    this.abortController = new AbortController();
    this.queue = [];
    if (this.activeCooldownSkip) {
      try { this.activeCooldownSkip(); } catch {}
      this.activeCooldownSkip = null;
    }
    this.state = null;
  }

  async closeWizard({ cancelPending = false, deleteUnsavedDraftFolder = false } = {}) {
    if (!this.state) return { closed: true };
    if (cancelPending) {
      const chNum = this.state.chapterNum;
      const canDeleteFolder = Boolean(
        deleteUnsavedDraftFolder &&
        this.state.isNewChapter &&
        !this.state.hadSavedFilesOnStart
      );
      this.cancelAndReset();
      if (typeof this._waitForQueueIdle === 'function') {
        await Promise.race([
          this._waitForQueueIdle().catch(() => {}),
          new Promise((r) => setTimeout(r, 1500))
        ]);
      }
      let deletedFolder = false;
      if (canDeleteFolder && Number.isInteger(chNum) && chNum >= 1) {
        const padded = padChapter(chNum);
        const chapterDir = path.join(this.cwd, 'project', `chapter-${padded}`);
        const condensedDir = path.join(this.cwd, '.condensed', 'chapters', `chapter-${padded}`);
        try {
          await fs.rm(chapterDir, { recursive: true, force: true });
          deletedFolder = true;
        } catch {}
        try {
          await fs.rm(condensedDir, { recursive: true, force: true });
        } catch {}
        this.broadcast('workspace:filesChanged', { paths: [`project/chapter-${padded}`], source: 'wizard' });
      }
      this._emitState();
      return { closed: true, deletedFolder, state: this.getState() };
    } else {
      this.state.minimized = true;
      this._emitState();
    }
    return { closed: true, deletedFolder: false, state: this.getState() };
  }

  dispose() {
    this.cancelAndReset();
  }
}
