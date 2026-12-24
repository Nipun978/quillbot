import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  hasConfig,
  loadConfig,
  maskConfigForUi,
  validateAndSaveConfigUpdate,
  ensureProjectDirectories
} from '../config/configManager.js';
import { loadState } from '../config/stateManager.js';
import { probeApiKey } from '../llm/quotaManager.js';
import { syncAllFiles, getTrackedFiles } from '../rag/fileSync.js';
import { runInitProjectWorkflow } from '../workflows/initProject.js';
import { runBibleQuery } from '../workflows/chatBible.js';
import { runPlanChapterWorkflow, runPlanCritic } from '../workflows/planChapter.js';
import { runWriteChapterWorkflow, auditChapterBeatOnDemand } from '../workflows/writeChapter.js';
import { runExportWorkflow } from '../workflows/exportManuscript.js';
import { runAutonomousAgent } from '../workflows/autonomousAgent.js';
import { runInlineProseAssist } from '../workflows/inlineAssist.js';
import { runButterflyCheck, saveButterflyReport } from '../workflows/butterflyEngine.js';
import { parseBeatsFromPlan, parseChapterPlanHeader } from '../parsers/planParser.js';
import { WebUiAdapter } from './webUiAdapter.js';
import {
  ensureAuthorTasteFile,
  learnFromAuthorChange,
  updateTasteEntry,
  undoLastTasteLesson,
  computeCompactDiff,
  AUTHOR_TASTE_REL_PATH
} from '../config/tasteManager.js';
import {
  getWorkspaceTree,
  readWorkspaceFile,
  writeWorkspaceFile,
  createWorkspaceEntry,
  createChapterScaffold,
  renameChapterTitle,
  renameWorkspaceEntry,
  deleteWorkspaceEntry,
  uploadReferenceFile,
  resolveSafeWorkspacePath
} from './workspaceService.js';

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function extractHostname(hostOrOrigin = '') {
  const raw = String(hostOrOrigin || '').trim();
  if (!raw) return '';
  try {
    if (raw.includes('://')) {
      return new URL(raw).hostname.toLowerCase();
    }
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackAddress(hostOrOrigin = '') {
  const host = extractHostname(hostOrOrigin);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

const __serverDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Creates the local Express HTTP + WebSocket server for the Quillbot 3-pane IDE.
 */
export function createIdeServer({
  cwd = process.cwd(),
  config: initialConfig,
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  ollamaStatus: initialOllamaStatus = { ok: false, error: 'Not checked yet' },
  webDistPath = path.resolve(__serverDir, '../../web/dist'),
  runSync = syncAllFiles,
  tasteDebounceMs = 20000,
  standalone = true,
  sharedClients = null
} = {}) {
  let activeConfig = initialConfig;
  let ollamaStatus = initialOllamaStatus;
  let activeWorkflow = null;
  let isSyncing = false;
  let cachedTrackedFilesCount = null;
  let cachedHasStoryBible = null;
  const lastAnalyzedContentMap = new Map();
  const tasteDebounceTimers = new Map();
  const lastAutosaveBackupMap = new Map();

  function isTasteEligiblePath(relPath = '') {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (!norm || norm === AUTHOR_TASTE_REL_PATH) return false;
    return /^project\/chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(norm);
  }

  function getTasteScopeForPath(relPath = '') {
    return /\/plan\.(md|txt)$/i.test(String(relPath || '')) ? 'planning' : 'writing';
  }

  function scheduleTasteLearningForFile(relPath) {
    if (!isTasteEligiblePath(relPath)) return;
    if (activeConfig?.generation?.enableTasteLearning === false) return;
    if (!groqClient || typeof groqClient.chatCompletion !== 'function') return;

    const existingTimer = tasteDebounceTimers.get(relPath);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const scope = getTasteScopeForPath(relPath);
    const timer = setTimeout(async () => {
      tasteDebounceTimers.delete(relPath);
      try {
        const { fullPath } = resolveSafeWorkspacePath(cwd, relPath);
        const latestContent = await fs.readFile(fullPath, 'utf8');
        const baselineContent = lastAnalyzedContentMap.get(relPath) ?? '';
        const bgController = new AbortController();
        const res = await learnFromAuthorChange({
          cwd,
          groqClient,
          vectorStore,
          embedder,
          config: activeConfig,
          sourcePath: relPath,
          changeKind: 'ide_save',
          scope,
          beforeContent: baselineContent,
          afterContent: latestContent,
          contextLabel: relPath,
          signal: bgController.signal,
          onRetryWait: null
        });
        if (res.learned) {
          lastAnalyzedContentMap.set(relPath, latestContent);
          broadcast('workspace:filesChanged', { paths: [res.path], source: 'taste' });
          broadcast('taste:updated', {
            path: res.path,
            lessonId: res.lessonId,
            scope: res.scope,
            sourcePath: relPath,
            intent: res.intent,
            tasteLesson: res.tasteLesson,
            exactChanges: res.exactChanges,
            autonomous: true
          });
        }
      } catch {
        // Non-fatal background taste learning error
      }
    }, Math.max(0, Number(tasteDebounceMs) || 0));

    tasteDebounceTimers.set(relPath, timer);
  }

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api', (req, res, next) => {
    if (req.headers.host && !isLoopbackAddress(req.headers.host)) {
      res.status(403).json({ error: 'Forbidden non-local host header.' });
      return;
    }
    if (req.headers.origin && !isLoopbackAddress(req.headers.origin)) {
      res.status(403).json({ error: 'Forbidden cross-origin request.' });
      return;
    }
    next();
  });

  const server = standalone ? http.createServer(app) : null;
  const wss = standalone ? new WebSocketServer({ server, path: '/ws' }) : null;
  const clients = sharedClients || new Set();

  function broadcast(event, data = {}) {
    const packet = JSON.stringify({ event, data });
    for (const ws of clients) {
      if (ws.readyState === 1) {
        try {
          ws.send(packet);
        } catch {}
      }
    }
  }

  async function buildStatusPayload({ includeFilesCount = true } = {}) {
    const state = await loadState(cwd);
    let trackedCount = cachedTrackedFilesCount ?? 0;
    let hasStoryBible = cachedHasStoryBible ?? false;
    if (includeFilesCount || cachedTrackedFilesCount === null) {
      const tracked = await getTrackedFiles(cwd, activeConfig);
      trackedCount = tracked.length;
      hasStoryBible = tracked.some((f) => f.startsWith('story-bible/'));
      cachedTrackedFilesCount = trackedCount;
      cachedHasStoryBible = hasStoryBible;
    }

    let lanceDbChunks = 0;
    try {
      if (vectorStore?.table) {
        lanceDbChunks = await vectorStore.table.countRows();
      }
    } catch {}

    let quota = null;
    try {
      if (groqClient?.quotaManager) {
        quota = await groqClient.quotaManager.getDashboardData(cwd);
      }
    } catch {}

    const initialized = await hasConfig(cwd);

    return {
      initialized,
      hasStoryBible,
      cwd,
      projectTitle: activeConfig?.projectTitle || 'Untitled Novel',
      writingStyle: activeConfig?.writingStyle || '',
      enhancedWritingStyle: activeConfig?.enhancedWritingStyle || '',
      reasoningEffort: activeConfig?.generation?.defaultReasoningEffort || 'medium',
      planningCreativity: 'balanced',
      activeChapter: state.activeChapter || 1,
      activeBeat: state.activeBeat || 1,
      activeSessionId: conversationMgr?.current?.id || 'none',
      trackedFilesCount: trackedCount,
      lanceDbChunks,
      isSyncing,
      models: activeConfig?.models || {},
      ollama: {
        ...(activeConfig?.ollama || {}),
        status: ollamaStatus
      },
      quota
    };
  }

  async function performSync(source = 'manual') {
    if (isSyncing) {
      return { hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [], skippedBusy: true };
    }
    isSyncing = true;
    broadcast('rag:syncState', { isSyncing: true, source });
    try {
      const res = await runSync({ cwd, vectorStore, embedder, config: activeConfig });
      const status = await buildStatusPayload();
      broadcast('rag:syncState', { isSyncing: false, source, result: res, lanceDbChunks: status.lanceDbChunks });
      if (res.hasChanges) {
        broadcast('workspace:filesChanged', { paths: [], source: 'sync' });
      }
      return res;
    } finally {
      isSyncing = false;
      broadcast('rag:syncState', { isSyncing: false, source });
    }
  }

  async function buildBootstrapPayload() {
    const status = await buildStatusPayload();
    const archivedSessions = conversationMgr?.listArchivedSessions
      ? await conversationMgr.listArchivedSessions()
      : [];
    return {
      ...status,
      config: maskConfigForUi(activeConfig),
      conversation: conversationMgr?.getCurrentSessionState ? conversationMgr.getCurrentSessionState() : null,
      archivedSessions
    };
  }

  // ----------------------------
  // REST API Routes
  // ----------------------------
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  if (standalone) {
    app.get('/api/desktop/state', (_req, res) => {
      res.json({ isDesktop: false, standalone: true });
    });
  }

  app.get('/api/bootstrap', asyncRoute(async (_req, res) => {
    res.json(await buildBootstrapPayload());
  }));

  app.get('/api/status', asyncRoute(async (req, res) => {
    const quick = req.query.quick === '1' || req.query.quick === 'true';
    if (!quick && embedder?.checkConnection) {
      try {
        ollamaStatus = await embedder.checkConnection({ autoStart: false });
      } catch {}
    }
    res.json(await buildStatusPayload({ includeFilesCount: !quick }));
  }));

  app.get('/api/config/api-key', (_req, res) => {
    const masked = maskConfigForUi(activeConfig || {});
    res.json({
      groqApiKey: '',
      hasGroqApiKey: Boolean(masked.hasGroqApiKey),
      maskedGroqApiKey: masked.maskedGroqApiKey || ''
    });
  });

  app.post('/api/onboarding/probe', asyncRoute(async (req, res) => {
    const { apiKey, model } = req.body || {};
    const targetKey = String(apiKey || activeConfig?.groqApiKey || '').trim();
    const targetModel = model || activeConfig?.models?.small || 'openai/gpt-oss-20b';
    const result = await probeApiKey({ apiKey: targetKey, model: targetModel });
    res.json(result);
  }));

  app.post('/api/onboarding/save', asyncRoute(async (req, res) => {
    let saved = await validateAndSaveConfigUpdate(cwd, req.body || {});
    activeConfig = saved.config;
    groqClient?.updateConfig?.(activeConfig);
    embedder?.updateConfig?.(activeConfig);
    vectorStore?.updateConfig?.(activeConfig);
    reranker?.updateConfig?.(activeConfig);

    if (embedder?.checkConnection) {
      try {
        ollamaStatus = await embedder.checkConnection({ autoStart: true });
        if (
          ollamaStatus?.ok &&
          ollamaStatus?.dimensions > 0 &&
          ollamaStatus.dimensions !== activeConfig?.ollama?.embeddingDimensions
        ) {
          saved = await validateAndSaveConfigUpdate(cwd, {
            ollama: { ...activeConfig.ollama, embeddingDimensions: ollamaStatus.dimensions }
          });
          activeConfig = saved.config;
          embedder?.updateConfig?.(activeConfig);
          vectorStore?.updateConfig?.(activeConfig);
        }
      } catch {}
    }

    if (vectorStore && !vectorStore.db && typeof vectorStore.init === 'function') {
      try { await vectorStore.init(); } catch {}
    }
    if (conversationMgr && !conversationMgr.current && typeof conversationMgr.init === 'function') {
      try { await conversationMgr.init(); } catch {}
    }

    const bootstrap = await buildBootstrapPayload();
    broadcast('config:updated', { config: bootstrap.config, status: bootstrap });
    broadcast('workspace:filesChanged', { paths: ['.quillbot/instructions.md'], source: 'config' });
    res.json({
      ...bootstrap,
      probeResult: saved.probeResult
    });
  }));

  app.get('/api/tree', asyncRoute(async (_req, res) => {
    if (await hasConfig(cwd)) {
      await ensureAuthorTasteFile(cwd).catch(() => {});
    }
    const tree = await getWorkspaceTree(cwd, activeConfig);
    res.json(tree);
  }));

  app.get('/api/file', asyncRoute(async (req, res) => {
    const relPath = req.query.path;
    const data = await readWorkspaceFile(cwd, String(relPath || ''));
    if (isTasteEligiblePath(data.path) && !lastAnalyzedContentMap.has(data.path)) {
      lastAnalyzedContentMap.set(data.path, data.content);
    }
    res.json(data);
  }));

  app.put('/api/file', asyncRoute(async (req, res) => {
    const { path: relPath, content, sync = true, reason = 'manual' } = req.body || {};
    let skipBackup = false;
    try {
      const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, relPath, { forWrite: true });
      if (isTasteEligiblePath(normalized) && !lastAnalyzedContentMap.has(normalized)) {
        const prev = await fs.readFile(fullPath, 'utf8').catch(() => '');
        lastAnalyzedContentMap.set(normalized, prev);
      }
      if (reason === 'autosave') {
        const lastBk = lastAutosaveBackupMap.get(normalized) || 0;
        if (Date.now() - lastBk < 60000) {
          skipBackup = true;
        } else {
          lastAutosaveBackupMap.set(normalized, Date.now());
        }
      }
    } catch {}
    const saved = await writeWorkspaceFile(cwd, relPath, content, { skipBackup });
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'editor' });
    if (sync && /\.(md|txt)$/i.test(saved.path)) {
      performSync('save').catch(() => {});
    }

    if (isTasteEligiblePath(saved.path) && activeConfig?.generation?.enableTasteLearning !== false) {
      if (reason === 'autosave') {
        scheduleTasteLearningForFile(saved.path);
      } else {
        // Manual save: cancel any pending autosave debounce & suggest non-blocking toast (never burns tokens silently)
        const pendingTimer = tasteDebounceTimers.get(saved.path);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          tasteDebounceTimers.delete(saved.path);
        }
        const baseline = lastAnalyzedContentMap.get(saved.path) ?? '';
        const { diffText, changedWords } = computeCompactDiff(baseline, content, 1200);
        if (changedWords >= 8 && diffText) {
          broadcast('taste:suggest', {
            path: saved.path,
            scope: getTasteScopeForPath(saved.path),
            changedWords,
            diffPreview: diffText.slice(0, 600),
            beforeContent: baseline,
            afterContent: content
          });
        }
      }
    }
    res.json(saved);
  }));

  app.post('/api/file', asyncRoute(async (req, res) => {
    const { kind, chapterNum, path: relPath, type = 'file', content = '' } = req.body || {};
    if (kind === 'chapter') {
      const created = await createChapterScaffold(cwd, chapterNum);
      broadcast('workspace:filesChanged', { paths: [created.path], source: 'api' });
      res.status(201).json(created);
      return;
    }
    const created = await createWorkspaceEntry(cwd, relPath, { type, content });
    broadcast('workspace:filesChanged', { paths: [created.path], source: 'api' });
    if (type === 'file' && /\.(md|txt)$/i.test(created.path)) {
      performSync('create').catch(() => {});
    }
    res.status(201).json(created);
  }));

  app.patch('/api/chapter/rename', asyncRoute(async (req, res) => {
    const { chapterNum, title } = req.body || {};
    const renamed = await renameChapterTitle(cwd, chapterNum, title);
    broadcast('workspace:filesChanged', { paths: renamed.changedPaths, source: 'api' });
    performSync('rename').catch(() => {});
    res.json(renamed);
  }));

  app.patch('/api/file/rename', asyncRoute(async (req, res) => {
    const { oldPath, newPath } = req.body || {};
    const renamed = await renameWorkspaceEntry(cwd, oldPath, newPath);
    if (vectorStore) {
      let isDir = false;
      try {
        const { fullPath } = resolveSafeWorkspacePath(cwd, renamed.newPath);
        isDir = (await fs.stat(fullPath)).isDirectory();
      } catch {}
      if (isDir && typeof vectorStore.deleteBySourcePrefix === 'function') {
        await vectorStore.deleteBySourcePrefix(renamed.oldPath);
      } else if (typeof vectorStore.deleteBySourcePath === 'function') {
        await vectorStore.deleteBySourcePath(renamed.oldPath);
      }
    }
    broadcast('workspace:filesChanged', { paths: [renamed.oldPath, renamed.newPath], source: 'api' });
    performSync('rename').catch(() => {});
    res.json(renamed);
  }));

  app.delete('/api/file', asyncRoute(async (req, res) => {
    const relPath = req.query.path;
    const deleted = await deleteWorkspaceEntry(cwd, String(relPath || ''), vectorStore);
    broadcast('workspace:filesChanged', { paths: [deleted.deletedPath], source: 'api' });
    performSync('delete').catch(() => {});
    res.json(deleted);
  }));

  app.post('/api/references/upload', asyncRoute(async (req, res) => {
    const { filename, content } = req.body || {};
    const saved = await uploadReferenceFile(cwd, filename, content, activeConfig);
    const syncRes = await performSync('reference-upload');
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'api' });
    res.status(201).json({ ...saved, syncResult: syncRes });
  }));

  app.post('/api/sync', asyncRoute(async (_req, res) => {
    const result = await performSync('manual');
    const status = await buildStatusPayload();
    res.json({ result, status });
  }));

  app.post('/api/export', asyncRoute(async (req, res) => {
    const { arg = 'all' } = req.body || {};
    const result = await runExportWorkflow({
      arg: String(arg),
      cwd,
      config: activeConfig
    });
    if (!result) {
      res.status(400).json({ error: 'No matching written chapters found to export.' });
      return;
    }
    broadcast('workspace:filesChanged', { paths: [result.relativePath], source: 'export' });
    res.json(result);
  }));

  app.post('/api/editor/assist', asyncRoute(async (req, res) => {
    const {
      mode,
      path: chapterPath,
      content = '',
      selectionStart = 0,
      selectionEnd = 0,
      selectedText = '',
      instruction = '',
      currentDraft = '',
      round = 1,
      stream = false
    } = req.body || {};

    const wantsNdjson = Boolean(stream) || String(req.headers.accept || '').includes('application/x-ndjson');
    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onDisconnect);

    const writeNdjson = (obj) => {
      if (!res.writableEnded && wantsNdjson) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };

    try {
      if (wantsNdjson) {
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();
      }

      const result = await runInlineProseAssist({
        mode,
        chapterPath,
        fullContent: content,
        selectionStart,
        selectionEnd,
        selectedText,
        instruction,
        currentDraft,
        round,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        config: activeConfig,
        signal: abortController.signal,
        onProgress: wantsNdjson ? (evt) => writeNdjson(evt) : null
      });

      if (groqClient?.quotaManager?.getDashboardData) {
        try {
          const quota = await groqClient.quotaManager.getDashboardData(cwd);
          broadcast('quota:updated', {
            model: activeConfig?.models?.large || 'openai/gpt-oss-120b',
            quota
          });
        } catch {}
      }

      if (wantsNdjson) {
        writeNdjson({ type: 'result', data: result });
        res.end();
      } else {
        res.json(result);
      }
    } catch (err) {
      if (wantsNdjson) {
        if (!res.writableEnded) {
          writeNdjson({
            type: err?.name === 'AbortError' ? 'cancelled' : 'error',
            error: err?.message || 'Inline assist failed.'
          });
          res.end();
        }
      } else {
        throw err;
      }
    } finally {
      res.off('close', onDisconnect);
    }
  }));

  app.post('/api/editor/critic', asyncRoute(async (req, res) => {
    const { path: relPath, beatNum = 1, content = '' } = req.body || {};
    const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, String(relPath || ''));
    const chMatch = normalized.match(/^project\/chapter-(\d+)\/(chapter|plan)\.(md|txt)$/i);
    if (!chMatch) {
      res.status(400).json({ error: 'On-demand Critic is available for project/chapter-XX/chapter.md or plan.md.' });
      return;
    }
    const chapterNum = parseInt(chMatch[1], 10);
    const kind = chMatch[2].toLowerCase();
    const targetBeat = Math.max(1, parseInt(beatNum, 10) || 1);

    if (kind === 'plan') {
      const planRaw = content || await fs.readFile(fullPath, 'utf8').catch(() => '');
      const beats = parseBeatsFromPlan(planRaw);
      const matched = beats.find((b) => b.num === targetBeat) || beats[0];
      if (!matched) {
        res.status(400).json({ error: 'No beats found in plan.md to audit.' });
        return;
      }
      const header = parseChapterPlanHeader(planRaw);
      const priorText = beats.filter((b) => b.num < matched.num).map((b) => b.rawBlock).join('\n\n');
      const result = await runPlanCritic({
        beatPlanMarkdown: matched.rawBlock,
        authorOriginalNotes: matched.authorOriginalNotes || header.authorOriginalNotes || '',
        authorGuidance: matched.authorNotes || '',
        chapterSummary: header.chapterSummary || '',
        priorBeatsText: priorText,
        cwd,
        groqClient,
        config: activeConfig,
        sessionId: `ondemand_plan_critic_ch${chapterNum}_b${matched.num}`
      });
      res.json({ ...result, chapterNum, beatNum: matched.num, beatTitle: matched.title || `Beat ${matched.num}` });
      return;
    }

    const result = await auditChapterBeatOnDemand({
      cwd,
      chapterNum,
      beatNum: targetBeat,
      chapterContent: content,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      config: activeConfig
    });
    res.json(result);
  }));

  app.post('/api/butterfly/check', asyncRoute(async (req, res) => {
    const {
      chapterNum,
      beatNum,
      fileType = 'chapter',
      beforeContent = '',
      afterContent = '',
      stream = false
    } = req.body || {};

    const wantsNdjson = Boolean(stream) || String(req.headers.accept || '').includes('application/x-ndjson');
    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onDisconnect);

    const writeNdjson = (obj) => {
      if (!res.writableEnded && wantsNdjson) {
        res.write(`${JSON.stringify(obj)}\n`);
      }
    };

    try {
      if (wantsNdjson) {
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.flushHeaders?.();
      }
      const result = await runButterflyCheck({
        cwd,
        editedChapter: chapterNum,
        editedBeat: beatNum,
        fileType: fileType === 'plan' ? 'plan' : 'chapter',
        beforeContent,
        afterContent,
        groqClient,
        config: activeConfig,
        vectorStore,
        embedder,
        signal: abortController.signal,
        onProgress: wantsNdjson ? (evt) => writeNdjson(evt) : null
      });
      if (conversationMgr?.recordWorkflowEvent) {
        await conversationMgr.recordWorkflowEvent({
          workflow: 'butterfly_check',
          summary: `Butterfly Check Ch ${result.editedChapter} Beat ${result.editedBeat}: ${result.issues.length} issue(s)`,
          chapterNum: result.editedChapter,
          beatNum: result.editedBeat
        }).catch(() => {});
      }
      if (wantsNdjson) {
        writeNdjson({ type: 'result', data: result });
        res.end();
      } else {
        res.json(result);
      }
    } catch (err) {
      if (wantsNdjson) {
        if (!res.writableEnded) {
          writeNdjson({
            type: err?.name === 'AbortError' ? 'cancelled' : 'error',
            error: err?.message || 'Butterfly Check failed.'
          });
          res.end();
        }
      } else {
        throw err;
      }
    } finally {
      res.off('close', onDisconnect);
    }
  }));

  app.post('/api/butterfly/report', asyncRoute(async (req, res) => {
    const report = await saveButterflyReport(cwd, req.body || {});
    if (conversationMgr?.appendTimelineEntry) {
      await conversationMgr.appendTimelineEntry({
        kind: 'assistant',
        content: report.markdown
      }).catch(() => {});
    }
    broadcast('workspace:filesChanged', { paths: [report.relativePath], source: 'butterfly' });
    res.json(report);
  }));

  app.post('/api/taste/learn', asyncRoute(async (req, res) => {
    const {
      path: relPath = '',
      scope = '',
      changeKind = 'manual_save',
      beforeContent = '',
      afterContent = '',
      feedbackText = '',
      contextLabel = ''
    } = req.body || {};

    const resolvedScope = scope || getTasteScopeForPath(relPath);
    const result = await learnFromAuthorChange({
      cwd,
      groqClient,
      vectorStore,
      embedder,
      config: activeConfig,
      sourcePath: relPath,
      changeKind,
      scope: resolvedScope,
      beforeContent,
      afterContent,
      feedbackText,
      contextLabel: contextLabel || relPath
    });

    if (result.learned) {
      if (relPath && afterContent) {
        lastAnalyzedContentMap.set(relPath, afterContent);
      }
      broadcast('workspace:filesChanged', { paths: [result.path], source: 'taste' });
      broadcast('taste:updated', {
        path: result.path,
        lessonId: result.lessonId,
        scope: result.scope,
        sourcePath: relPath,
        intent: result.intent,
        tasteLesson: result.tasteLesson,
        exactChanges: result.exactChanges,
        autonomous: false
      });
    }
    res.json(result);
  }));

  app.patch('/api/taste/entry', asyncRoute(async (req, res) => {
    const { lessonId, scope = 'writing', intent, tasteLesson, exactChanges } = req.body || {};
    const result = await updateTasteEntry({
      cwd,
      lessonId,
      scope,
      intent,
      tasteLesson,
      exactChanges,
      vectorStore,
      embedder,
      config: activeConfig
    });
    if (result.updated) {
      broadcast('workspace:filesChanged', { paths: [result.path], source: 'taste' });
    }
    res.json(result);
  }));

  app.post('/api/taste/undo', asyncRoute(async (req, res) => {
    const { lessonId = '' } = req.body || {};
    const result = await undoLastTasteLesson({
      cwd,
      lessonId,
      vectorStore,
      embedder,
      config: activeConfig
    });
    if (result.undone) {
      broadcast('workspace:filesChanged', { paths: [result.path], source: 'taste' });
    }
    res.json(result);
  }));

  app.get('/api/sessions', asyncRoute(async (_req, res) => {
    const current = conversationMgr?.getCurrentSessionState ? conversationMgr.getCurrentSessionState() : null;
    const archived = conversationMgr?.listArchivedSessions ? await conversationMgr.listArchivedSessions() : [];
    res.json({ current, archived });
  }));

  async function terminateActiveWorkflow() {
    const running = activeWorkflow;
    if (!running) return false;
    try {
      running.adapter?.abort();
    } catch {}
    let finished = false;
    if (running.promise) {
      const sentinel = Symbol('timeout');
      const raceRes = await Promise.race([
        running.promise.then(() => true, () => true),
        new Promise((resolve) => setTimeout(() => resolve(sentinel), 1500))
      ]);
      finished = raceRes !== sentinel;
    } else {
      finished = true;
    }
    if (finished && activeWorkflow?.sessionId === running.sessionId) {
      activeWorkflow = null;
    }
    return finished;
  }

  app.post('/api/sessions/new', asyncRoute(async (_req, res) => {
    await terminateActiveWorkflow();
    await conversationMgr.startNewSession();
    performSync('session-archive').catch(() => {});
    const current = conversationMgr.getCurrentSessionState();
    const archived = await conversationMgr.listArchivedSessions();
    broadcast('session:updated', { current, archived });
    res.json({ current, archived });
  }));

  app.post('/api/sessions/archive', asyncRoute(async (_req, res) => {
    await terminateActiveWorkflow();
    const archivedOk = await conversationMgr.archiveCurrentAndReset();
    if (archivedOk) {
      performSync('session-archive').catch(() => {});
    }
    const current = conversationMgr.getCurrentSessionState();
    const archived = await conversationMgr.listArchivedSessions();
    broadcast('session:updated', { current, archived });
    res.json({ archivedOk, current, archived });
  }));

  app.post('/api/sessions/load', asyncRoute(async (req, res) => {
    await terminateActiveWorkflow();
    const { filename } = req.body || {};
    const current = await conversationMgr.loadSessionByFilename(filename);
    const archived = await conversationMgr.listArchivedSessions();
    broadcast('session:updated', { current, archived });
    res.json({ current, archived });
  }));

  // ----------------------------
  // WebSocket Workflow Dispatch
  // ----------------------------
  async function executeInteractiveCommand({ commandText, editorContext = null }) {
    if (activeWorkflow) {
      broadcast('workflow:error', {
        sessionId: activeWorkflow.sessionId,
        error: `Another workflow (${activeWorkflow.command}) is already running. Finish or cancel it first.`
      });
      return;
    }

    const trimmed = String(commandText || '').trim();
    if (!trimmed) return;

    const lowerCmd = trimmed.toLowerCase();
    const isSessionSwitchCmd = lowerCmd === '/new' || lowerCmd === '/archive' || lowerCmd === '/load';
    let timelineQueue = Promise.resolve();
    const enqueueTimelineOp = (fn) => {
      if (!conversationMgr || typeof conversationMgr.appendTimelineEntry !== 'function') return;
      timelineQueue = timelineQueue.then(() => fn()).catch(() => {});
    };

    const streamContentMap = new Map();
    let lastTimelineAssistantId = null;
    let pendingTimelineCitations = null;

    const recordServerEvent = (evt, payload = {}) => {
      if (isSessionSwitchCmd && evt !== 'workflow:log') return;

      if (evt === 'stream:start') {
        const mode = payload.mode || 'raw';
        const label =
          payload.label ||
          (mode === 'chat'
            ? 'Quillbot Response'
            : mode === 'plan'
              ? 'Generating Chapter Plan'
              : mode === 'prose'
                ? 'Writing Chapter Prose'
                : 'Generating...');
        const entryId = `stream-${payload.streamId}`;
        lastTimelineAssistantId = entryId;
        const cit = pendingTimelineCitations;
        pendingTimelineCitations = null;
        streamContentMap.set(payload.streamId, {
          id: entryId,
          kind: mode === 'chat' ? 'assistant' : 'stream',
          streamLabel: mode === 'chat' ? undefined : label,
          citations: cit?.citedFiles,
          improvisedQuery: cit?.improvisedQuery
        });
      } else if (evt === 'stream:end') {
        const meta = streamContentMap.get(payload.streamId) || {
          id: `stream-${payload.streamId}`,
          kind: 'assistant'
        };
        streamContentMap.delete(payload.streamId);
        enqueueTimelineOp(() =>
          conversationMgr.appendTimelineEntry({
            ...meta,
            content: payload.fullText || '',
            isStreaming: false
          })
        );
      } else if (evt === 'workflow:log') {
        enqueueTimelineOp(() =>
          conversationMgr.appendTimelineEntry({
            kind: 'log',
            level: payload.level || 'info',
            content: payload.message || ''
          })
        );
      } else if (evt === 'meta:event') {
        const { type, payload: metaPayload = {} } = payload;
        if (type === 'citations') {
          const citedFiles = Array.isArray(metaPayload.sources)
            ? metaPayload.sources
            : Array.isArray(metaPayload.citedFiles)
              ? metaPayload.citedFiles
              : [];
          const improvisedQuery = metaPayload.improvisedQuery;
          if (lastTimelineAssistantId) {
            const targetId = lastTimelineAssistantId;
            enqueueTimelineOp(() =>
              conversationMgr.updateTimelineEntry(targetId, {
                citations: citedFiles,
                ...(improvisedQuery ? { improvisedQuery } : {})
              })
            );
          } else {
            pendingTimelineCitations = { citedFiles, improvisedQuery };
          }
        } else if (type === 'agent_plan' && metaPayload.planId) {
          enqueueTimelineOp(() =>
            conversationMgr.appendTimelineEntry({
              id: `agent-plan:${metaPayload.planId}`,
              kind: 'agent-plan',
              content: '',
              agentPlan: metaPayload
            })
          );
        } else if (type === 'critic_report') {
          const statusWord = metaPayload.skipped
            ? `Critic skipped (${metaPayload.skipReason || 'unavailable'})`
            : metaPayload.passed
              ? 'PASSED'
              : `${String(metaPayload.severity || 'issues').toUpperCase()} (${metaPayload.issues?.length || 0} issue(s))`;
          enqueueTimelineOp(() =>
            conversationMgr.appendTimelineEntry({
              kind: 'log',
              level: metaPayload.passed || metaPayload.skipped ? 'info' : 'warn',
              content: `Continuity Critic [Ch ${metaPayload.chapterNum} Beat ${metaPayload.beatNum}]: **${statusWord}**`
            })
          );
        } else if (type === 'export_result' && metaPayload.relativePath) {
          enqueueTimelineOp(() =>
            conversationMgr.appendTimelineEntry({
              kind: 'log',
              level: 'success',
              content: `Exported ${metaPayload.chaptersExported} chapter(s) (${metaPayload.totalWords?.toLocaleString() || 0} words) -> \`${metaPayload.relativePath}\``
            })
          );
        }
      }
    };

    if (!isSessionSwitchCmd && lowerCmd !== '/config') {
      const badges = [];
      if (editorContext?.activeFile?.path) badges.push(`File: ${editorContext.activeFile.path}`);
      if (editorContext?.selection?.text?.trim()) {
        const src = editorContext.selection.filePath || editorContext.activeFile?.path || 'editor';
        badges.push(`Sel: ${src} L${editorContext.selection.startLine}-${editorContext.selection.endLine}`);
      }
      for (const m of (editorContext?.mentionedFiles || [])) {
        badges.push(`@${m}`);
      }
      enqueueTimelineOp(() =>
        conversationMgr.appendTimelineEntry({
          kind: 'user',
          content: trimmed,
          ...(badges.length > 0 ? { contextBadges: badges } : {})
        })
      );
    }

    const sessionId = crypto.randomUUID();
    const adapter = new WebUiAdapter({
      sessionId,
      emit: (evt, payload) => {
        recordServerEvent(evt, payload);
        broadcast(evt, payload);
      },
      config: activeConfig,
      cwd
    });

    const wfState = { sessionId, command: trimmed, adapter, promise: null };
    activeWorkflow = wfState;
    broadcast('workflow:started', { sessionId, command: trimmed });

    // Bind live Groq retry/quota hooks for this active run
    if (groqClient) {
      groqClient.activeSignal = adapter.signal;
      groqClient.onRetryWait = async (targetWait, model) => {
        const handler = adapter.createCooldownHandler({
          isPaid: false,
          model,
          reason: 'rate_limit_429'
        });
        await handler(targetWait, targetWait, adapter.signal);
      };
      groqClient.onQuotaUpdate = (model, snapshot) => {
        if (groqClient?.quotaManager?.getDashboardData) {
          groqClient.quotaManager.getDashboardData(cwd)
            .then((quota) => broadcast('quota:updated', { model, snapshot, quota }))
            .catch(() => broadcast('quota:updated', { model, snapshot }));
        } else {
          broadcast('quota:updated', { model, snapshot });
        }
      };
    }

    const runPromise = (async () => {
      try {
      const lower = trimmed.toLowerCase();

      if (lower === '/init' || lower.startsWith('/init ')) {
        const synopsis = trimmed.slice(5).trim();
        await runInitProjectWorkflow({
          cwd,
          groqClient,
          vectorStore,
          embedder,
          config: activeConfig,
          synopsis,
          ui: adapter
        });
      } else if (lower === '/bible' || lower.startsWith('/bible ')) {
        const arg = trimmed.slice(6).trim();
        await runBibleQuery({
          query: arg,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config: activeConfig,
          ui: adapter,
          editorContext
        });
      } else if (lower === '/plan' || lower.startsWith('/plan ')) {
        const arg = trimmed.slice(5).trim();
        await runPlanChapterWorkflow({
          chapterArg: arg || undefined,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config: activeConfig,
          ui: adapter
        });
      } else if (lower === '/write' || lower.startsWith('/write ')) {
        const arg = trimmed.slice(6).trim();
        await runWriteChapterWorkflow({
          chapterArg: arg || undefined,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config: activeConfig,
          ui: adapter
        });
      } else if (lower === '/butterfly' || lower.startsWith('/butterfly ')) {
        const arg = trimmed.slice(10).trim();
        const parts = arg.split(/\s+/).filter(Boolean);
        const st = await loadState(cwd);
        const ch = parseInt(parts[0], 10) || st.activeChapter || 1;
        const b = parseInt(parts[1], 10) || st.activeBeat || 1;
        const fileType = parts.includes('plan') ? 'plan' : 'chapter';
        const spin = adapter.spinner(`Running Butterfly Check from Ch ${ch} Beat ${b} (${fileType})...`).start();
        const res = await runButterflyCheck({
          cwd,
          editedChapter: ch,
          editedBeat: b,
          fileType,
          groqClient,
          config: activeConfig,
          vectorStore,
          embedder,
          signal: adapter.signal,
          onProgress: (evt) => {
            if (evt.message) spin.text = evt.message;
          }
        });
        spin.succeed(`Butterfly Check complete: ${res.issues.length} issue(s) across ${res.wavesScanned} wave(s).`);
        adapter.emitMeta('butterfly_result', res);
      } else if (lower === '/export' || lower.startsWith('/export ')) {
        const arg = trimmed.slice(7).trim();
        const exportRes = await runExportWorkflow({
          arg: arg || undefined,
          cwd,
          config: activeConfig,
          ui: adapter
        });
        if (exportRes) {
          adapter.emitMeta('export_result', exportRes);
        }
      } else if (lower === '/sync') {
        const syncRes = await performSync('command');
        adapter.notify('success', `Sync complete. Indexed ${syncRes.indexedCount} chunk(s), removed ${syncRes.deletedCount} deleted.`);
      } else if (lower === '/new') {
        await conversationMgr.startNewSession();
        performSync('session-archive').catch(() => {});
        const current = conversationMgr.getCurrentSessionState();
        const archived = await conversationMgr.listArchivedSessions();
        broadcast('session:updated', { current, archived });
        adapter.notify('success', `Started fresh conversation session [${current?.id}].`);
      } else if (lower === '/archive') {
        const ok = await conversationMgr.archiveCurrentAndReset();
        if (ok) performSync('session-archive').catch(() => {});
        const current = conversationMgr.getCurrentSessionState();
        const archived = await conversationMgr.listArchivedSessions();
        broadcast('session:updated', { current, archived });
        adapter.notify(ok ? 'success' : 'warn', ok ? 'Archived active conversation and reset current session.' : 'No conversation turns to archive.');
      } else if (lower === '/load') {
        const archived = await conversationMgr.listArchivedSessions();
        if (archived.length === 0) {
          adapter.notify('warn', 'No archived sessions found in conversations/archive/.');
        } else {
          const chosen = await adapter.select({
            message: 'Select an archived conversation session to restore:',
            choices: [
              ...archived.map((s) => ({
                name: `${s.filename} (${s.turnCount} turns) — ${s.preview}`,
                value: s.filename
              })),
              { name: 'Cancel', value: '__cancel__' }
            ]
          });
          if (chosen && chosen !== '__cancel__') {
            const current = await conversationMgr.loadSessionByFilename(chosen);
            const refreshed = await conversationMgr.listArchivedSessions();
            broadcast('session:updated', { current, archived: refreshed });
            adapter.notify('success', `Loaded archived session [${current?.id}].`);
          }
        }
      } else if (lower === '/status') {
        const st = await buildStatusPayload();
        adapter.emitMeta('status_snapshot', st);
        adapter.notify(
          'info',
          `**${st.projectTitle}** — Active: Chapter ${st.activeChapter}, Beat ${st.activeBeat} | Tracked Files: ${st.trackedFilesCount} | LanceDB Chunks: ${st.lanceDbChunks} | Planning Mode: balanced | Tier: ${activeConfig?.apiTier || 'free'}`
        );
      } else if (lower === '/help') {
        adapter.notify(
          'info',
          'Available commands: `/write`, `/plan`, `/bible`, `/init`, `/export`, `/sync`, `/status`, `/config`, `/new`, `/load`, `/archive` — or ask any question directly to query all project files via Hybrid RAG.'
        );
      } else if (lower === '/config') {
        adapter.emitMeta('open_modal', { modal: 'settings' });
      } else {
        await runAutonomousAgent({
          message: trimmed,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config: activeConfig,
          ui: adapter,
          editorContext
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        enqueueTimelineOp(() =>
          conversationMgr.appendTimelineEntry({ kind: 'log', level: 'warn', content: 'Workflow cancelled.' })
        );
        broadcast('workflow:cancelled', { sessionId });
      } else {
        const errMsg = err?.message || String(err);
        enqueueTimelineOp(() =>
          conversationMgr.appendTimelineEntry({ kind: 'log', level: 'error', content: `Workflow error: ${errMsg}` })
        );
        broadcast('workflow:error', { sessionId, error: errMsg });
      }
    } finally {
      if (groqClient && groqClient.activeSignal === adapter.signal) {
        groqClient.activeSignal = null;
        groqClient.onRetryWait = null;
        groqClient.onQuotaUpdate = null;
      }
      if (activeWorkflow?.sessionId === sessionId) {
        activeWorkflow = null;
      }
      await timelineQueue;
      const status = await buildStatusPayload().catch(() => null);
      const current = conversationMgr?.getCurrentSessionState ? conversationMgr.getCurrentSessionState() : null;
      broadcast('workflow:ended', { sessionId, status, conversation: current });
    }
    })();

    wfState.promise = runPromise;
    await runPromise;
  }

  function syncWsClient(ws) {
    if (activeWorkflow) {
      try {
        ws.send(JSON.stringify({
          event: 'workflow:sync',
          data: {
            sessionId: activeWorkflow.sessionId,
            command: activeWorkflow.command
          }
        }));
        const pendingReqs = activeWorkflow.adapter?.getPendingSnapshot?.() || [];
        for (const reqItem of pendingReqs) {
          ws.send(JSON.stringify({ event: reqItem.eventType, data: reqItem.payload }));
        }
      } catch {}
    }
  }

  function handleWsMessage(rawMsg) {
    let msg;
    try {
      msg = typeof rawMsg === 'string' || Buffer.isBuffer(rawMsg)
        ? JSON.parse(rawMsg.toString('utf8'))
        : rawMsg;
    } catch {
      return;
    }
    const { event, data = {} } = msg || {};

    if (event === 'prompt:respond') {
      if (!data.sessionId || data.sessionId === activeWorkflow?.sessionId) {
        activeWorkflow?.adapter?.resolveRequest(data.requestId, data.payload);
      }
    } else if (event === 'cooldown:skip') {
      if (!data.sessionId || data.sessionId === activeWorkflow?.sessionId) {
        activeWorkflow?.adapter?.skipCooldown(data.requestId);
      }
    } else if (event === 'workflow:cancel') {
      if (!data.sessionId || data.sessionId === activeWorkflow?.sessionId) {
        activeWorkflow?.adapter?.abort();
      }
    } else if (event === 'chat:send') {
      executeInteractiveCommand({
        commandText: data.text,
        editorContext: data.editorContext || null
      });
    } else if (event === 'workflow:start') {
      const fullCommand = data.arg ? `${data.command} ${data.arg}` : data.command;
      executeInteractiveCommand({
        commandText: fullCommand,
        editorContext: data.editorContext || null
      });
    }
  }

  if (wss) {
    wss.on('connection', (ws, req) => {
      if (req?.headers?.origin && !isLoopbackAddress(req.headers.origin)) {
        ws.close(1008, 'Forbidden cross-origin WebSocket connection.');
        return;
      }
      clients.add(ws);
      syncWsClient(ws);

      ws.on('message', (rawMsg) => {
        handleWsMessage(rawMsg);
      });

      ws.on('close', () => {
        clients.delete(ws);
      });
    });
  }

  if (standalone) {
    app.use('/api', (req, res) => {
      res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
    });
  }

  // ----------------------------
  // Static Frontend Serving (web/dist)
  // ----------------------------
  if (standalone && webDistPath) {
    app.use(express.static(webDistPath));
    app.get('*', async (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path === '/ws') {
        next();
        return;
      }
      try {
        await fs.access(path.join(webDistPath, 'index.html'));
        res.sendFile(path.join(webDistPath, 'index.html'));
      } catch {
        res.status(200).type('html').send(
          `<!doctype html><html><body style="font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:40px">
            <h2>Quillbot Web IDE bundle not built yet</h2>
            <p>Run <code>npm run ui:build</code> (or <code>npm --prefix web run build</code>) and reload, or run <code>npm run ui:dev</code> for Vite dev mode.</p>
          </body></html>`
        );
      }
    });
  }

  // Error handler
  app.use((err, _req, res, _next) => {
    const msg = err?.message || '';
    const status = msg.includes('not permitted') || msg.includes('denied') || msg.includes('escapes') || msg.includes('blocked')
      ? 403
      : err?.code === 'ENOENT'
        ? 404
        : 400;
    res.status(status).json({ error: msg || 'Internal server error' });
  });

  return {
    app,
    server,
    wss,
    broadcast,
    performSync,
    syncWsClient,
    handleWsMessage,
    setOllamaStatus: (next) => {
      ollamaStatus = next;
      broadcast('ollama:status', next);
    },
    getConfig: () => activeConfig,
    close: async () => {
      for (const timer of tasteDebounceTimers.values()) {
        clearTimeout(timer);
      }
      tasteDebounceTimers.clear();
      activeWorkflow?.adapter?.abort();
      if (wss) {
        for (const ws of clients) {
          try { ws.terminate(); } catch {}
        }
        await new Promise((resolve) => wss.close(() => resolve()));
      }
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
      }
    }
  };
}
