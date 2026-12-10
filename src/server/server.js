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
import { runBibleQuery, runGeneralQuery } from '../workflows/chatBible.js';
import { runPlanChapterWorkflow } from '../workflows/planChapter.js';
import { runWriteChapterWorkflow } from '../workflows/writeChapter.js';
import { runExportWorkflow } from '../workflows/exportManuscript.js';
import { WebUiAdapter } from './webUiAdapter.js';
import {
  getWorkspaceTree,
  readWorkspaceFile,
  writeWorkspaceFile,
  createWorkspaceEntry,
  createChapterScaffold,
  renameWorkspaceEntry,
  deleteWorkspaceEntry,
  uploadReferenceFile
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
  runSync = syncAllFiles
} = {}) {
  let activeConfig = initialConfig;
  let ollamaStatus = initialOllamaStatus;
  let activeWorkflow = null;
  let isSyncing = false;
  let cachedTrackedFilesCount = null;
  let cachedHasStoryBible = null;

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

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set();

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
      planningCreativity: activeConfig?.generation?.planningCreativity || activeConfig?.defaultPlanningCreativity || 'balanced',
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
    res.json({ groqApiKey: activeConfig?.groqApiKey || '' });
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
    const tree = await getWorkspaceTree(cwd, activeConfig);
    res.json(tree);
  }));

  app.get('/api/file', asyncRoute(async (req, res) => {
    const relPath = req.query.path;
    const data = await readWorkspaceFile(cwd, String(relPath || ''));
    res.json(data);
  }));

  app.put('/api/file', asyncRoute(async (req, res) => {
    const { path: relPath, content, sync = true } = req.body || {};
    const saved = await writeWorkspaceFile(cwd, relPath, content);
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'editor' });
    if (sync && /\.(md|txt)$/i.test(saved.path)) {
      performSync('save').catch(() => {});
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

  app.patch('/api/file/rename', asyncRoute(async (req, res) => {
    const { oldPath, newPath } = req.body || {};
    const renamed = await renameWorkspaceEntry(cwd, oldPath, newPath);
    if (vectorStore && typeof vectorStore.deleteBySourcePath === 'function') {
      await vectorStore.deleteBySourcePath(renamed.oldPath);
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
    if (running.promise) {
      await Promise.race([
        running.promise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500))
      ]);
    }
    if (activeWorkflow?.sessionId === running.sessionId) {
      activeWorkflow = null;
    }
    return true;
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

    const sessionId = crypto.randomUUID();
    const adapter = new WebUiAdapter({
      sessionId,
      emit: (evt, payload) => broadcast(evt, payload),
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
          `**${st.projectTitle}** — Active: Chapter ${st.activeChapter}, Beat ${st.activeBeat} | Tracked Files: ${st.trackedFilesCount} | LanceDB Chunks: ${st.lanceDbChunks} | Creativity: ${st.planningCreativity} | Tier: ${activeConfig?.apiTier || 'free'}`
        );
      } else if (lower === '/help') {
        adapter.notify(
          'info',
          'Available commands: `/write`, `/plan`, `/bible`, `/init`, `/export`, `/sync`, `/status`, `/config`, `/new`, `/load`, `/archive` — or ask any question directly to query all project files via Hybrid RAG.'
        );
      } else if (lower === '/config') {
        adapter.emitMeta('open_modal', { modal: 'settings' });
      } else {
        await runGeneralQuery({
          query: trimmed,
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
        broadcast('workflow:cancelled', { sessionId });
      } else {
        broadcast('workflow:error', { sessionId, error: err?.message || String(err) });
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
      const status = await buildStatusPayload().catch(() => null);
      const current = conversationMgr?.getCurrentSessionState ? conversationMgr.getCurrentSessionState() : null;
      broadcast('workflow:ended', { sessionId, status, conversation: current });
    }
    })();

    wfState.promise = runPromise;
    await runPromise;
  }

  wss.on('connection', (ws, req) => {
    if (req?.headers?.origin && !isLoopbackAddress(req.headers.origin)) {
      ws.close(1008, 'Forbidden cross-origin WebSocket connection.');
      return;
    }
    clients.add(ws);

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

    ws.on('message', (rawMsg) => {
      let msg;
      try {
        msg = JSON.parse(rawMsg.toString('utf8'));
      } catch {
        return;
      }
      const { event, data = {} } = msg || {};

      if (event === 'prompt:respond') {
        activeWorkflow?.adapter?.resolveRequest(data.requestId, data.payload);
      } else if (event === 'cooldown:skip') {
        activeWorkflow?.adapter?.skipCooldown(data.requestId);
      } else if (event === 'workflow:cancel') {
        activeWorkflow?.adapter?.abort();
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
    });

    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
  });

  // ----------------------------
  // Static Frontend Serving (web/dist)
  // ----------------------------
  if (webDistPath) {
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
    setOllamaStatus: (next) => {
      ollamaStatus = next;
      broadcast('ollama:status', next);
    },
    getConfig: () => activeConfig,
    close: async () => {
      activeWorkflow?.adapter?.abort();
      for (const ws of clients) {
        try { ws.terminate(); } catch {}
      }
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
