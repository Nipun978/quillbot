import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import chokidar from 'chokidar';
import { WebSocketServer } from 'ws';
import {
  hasConfig,
  loadConfig,
  getDefaultConfig,
  ensureProjectDirectories
} from '../config/configManager.js';
import { GroqClient } from '../llm/groqClient.js';
import { probeApiKey } from '../llm/quotaManager.js';
import { getPublicProvidersMeta } from '../llm/providers.js';
import { getEffectiveTierPolicy, TIER_SIMULATION_MODES } from '../llm/tierPolicy.js';
import { defaultPricingCatalog } from '../llm/pricingCatalog.js';
import { UsageLedger, getLocalDateString } from '../llm/usageLedger.js';
import { getAllProviderKeyStatuses, setGlobalProviderKey } from '../config/keyVault.js';
import { OllamaEmbedder } from '../rag/embedder.js';
import { VectorStore } from '../rag/vectorStore.js';
import { CrossEncoderReranker } from '../rag/reranker.js';
import { syncAllFiles, startFileWatcher } from '../rag/fileSync.js';
import { ConversationManager } from '../workflows/conversationMgr.js';
import { createIdeServer } from './server.js';
import {
  ensureLibrary,
  listLibraryProjects,
  createLibraryProject,
  importExistingProject,
  renameLibraryProject,
  removeLibraryProject,
  consumePendingInitSynopsis
} from '../desktop/libraryManager.js';
import {
  checkDependencies,
  findOllamaBinary,
  installAndStartOllama,
  pullOllamaModelStreaming,
  prewarmReranker,
  startOllamaWithBinary
} from '../desktop/dependencyManager.js';
import { isLocalOllama, probeOllama, waitForOllama } from '../rag/ollamaManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function extractHostname(hostOrOrigin = '') {
  const raw = String(hostOrOrigin || '').trim();
  if (!raw) return '';
  try {
    if (raw.includes('://')) return new URL(raw).hostname.toLowerCase();
    return new URL(`http://${raw}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackAddress(hostOrOrigin = '') {
  const host = extractHostname(hostOrOrigin);
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function maskKey(key = '') {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function listenWithFallback(server, host, preferredPort) {
  return new Promise((resolve, reject) => {
    const tryListen = (portToTry) => {
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' && portToTry !== 0) {
          server.removeListener('error', onError);
          tryListen(0);
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(portToTry, host, () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      });
    };
    tryListen(preferredPort);
  });
}

function createInMemoryConfigStore(initial = {}) {
  let state = {
    lastLibraryDir: '',
    recentLibraries: [],
    groqApiKey: process.env.GROQ_API_KEY || '',
    apiTier: 'free',
    cooldownSeconds: 45,
    rateLimits: {},
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    ollama: { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 768 },
    setupCompleted: false,
    skippedOllama: false,
    ...initial
  };
  return {
    get: async () => ({ ...state }),
    save: async (patch = {}) => {
      state = {
        ...state,
        ...patch,
        models: { ...state.models, ...(patch.models || {}) },
        ollama: { ...state.ollama, ...(patch.ollama || {}) }
      };
      return { ...state };
    }
  };
}

/**
 * Starts the persistent Quillbot Desktop HTTP + WebSocket host with
 * Workspace Library management, Dependency Setup, and hot-swappable Project IDE sessions.
 */
export async function startDesktopServer({
  port = 4173,
  webDistPath = path.resolve(__dirname, '../../web/dist'),
  desktopBridge = null,
  runSync = syncAllFiles,
  dependencyChecker = checkDependencies,
  autoEnsureOllamaOnBoot = true,
  findBinaryFn = findOllamaBinary,
  probeOllamaFn = probeOllama,
  startOllamaFn = startOllamaWithBinary,
  waitForOllamaFn = waitForOllama
} = {}) {
  const fallbackStore = createInMemoryConfigStore();
  const getGlobalConfig = desktopBridge?.getGlobalConfig || fallbackStore.get;
  const saveGlobalConfig = desktopBridge?.saveGlobalConfig || fallbackStore.save;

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
  const sharedClients = new Set();

  function broadcast(event, data = {}) {
    const packet = JSON.stringify({ event, data });
    for (const ws of sharedClients) {
      if (ws.readyState === 1) {
        try {
          ws.send(packet);
        } catch {}
      }
    }
  }

  let activeProject = null; // { dir, ideServer, vectorStore, ragWatcher, uiWatcher, disposed }
  let mountLock = Promise.resolve();
  let lastDependencyStatus = null;
  let lastOllamaBootStatus = { ok: false, checking: false, phase: 'idle', message: '' };
  let bootOllamaEnsurePromise = null;

  async function ensureOllamaRunningIfInstalled({ ollamaUrl, embeddingModel, groqApiKey } = {}) {
    const cleanUrl = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
    if (!isLocalOllama(cleanUrl)) {
      const ok = await probeOllamaFn(cleanUrl, 2000);
      lastOllamaBootStatus = {
        ok,
        checking: false,
        phase: ok ? 'ready' : 'offline',
        message: ok ? 'Remote Ollama connected.' : `Could not reach remote Ollama at ${cleanUrl}.`
      };
      broadcast('desktop:ollamaStatus', lastOllamaBootStatus);
      return lastOllamaBootStatus;
    }

    if (await probeOllamaFn(cleanUrl, 1500)) {
      lastOllamaBootStatus = { ok: true, checking: false, phase: 'ready', message: 'Ollama server is running.' };
      broadcast('desktop:ollamaStatus', lastOllamaBootStatus);
      return lastOllamaBootStatus;
    }

    const binaryPath = await findBinaryFn();
    if (!binaryPath) {
      lastOllamaBootStatus = {
        ok: false,
        checking: false,
        phase: 'not_installed',
        message: 'Ollama is not installed on this system yet.'
      };
      broadcast('desktop:ollamaStatus', lastOllamaBootStatus);
      return lastOllamaBootStatus;
    }

    lastOllamaBootStatus = {
      ok: false,
      checking: true,
      phase: 'starting',
      message: 'Starting local Ollama server automatically...'
    };
    broadcast('desktop:ollamaStatus', lastOllamaBootStatus);

    const started = await startOllamaFn(binaryPath);
    const up = started ? await waitForOllamaFn(cleanUrl, 15000) : false;
    lastOllamaBootStatus = {
      ok: up,
      checking: false,
      phase: up ? 'ready' : 'offline',
      message: up ? 'Ollama server started automatically.' : 'Ollama was launched but did not respond in time.'
    };
    broadcast('desktop:ollamaStatus', lastOllamaBootStatus);

    lastDependencyStatus = await dependencyChecker({
      ollamaUrl: cleanUrl,
      embeddingModel: embeddingModel || 'embeddinggemma',
      groqApiKey: groqApiKey || ''
    });
    broadcast('desktop:dependenciesUpdated', { dependencyStatus: lastDependencyStatus });
    return lastOllamaBootStatus;
  }

  function triggerBootOllamaEnsure() {
    if (!autoEnsureOllamaOnBoot) return null;
    if (bootOllamaEnsurePromise) return bootOllamaEnsurePromise;
    bootOllamaEnsurePromise = (async () => {
      try {
        const cfg = await getGlobalConfig();
        if (cfg.skippedOllama) return null;
        return await ensureOllamaRunningIfInstalled({
          ollamaUrl: cfg.ollama?.baseUrl,
          embeddingModel: cfg.ollama?.embeddingModel,
          groqApiKey: cfg.groqApiKey || ''
        });
      } catch {
        return null;
      }
    })();
    return bootOllamaEnsurePromise;
  }

  function withMountLock(fn) {
    const next = mountLock.then(fn, fn);
    mountLock = next.catch(() => {});
    return next;
  }

  async function unmountProjectInternal() {
    if (!activeProject) return;
    const current = activeProject;
    activeProject = null;
    current.disposed = true;
    try { await current.ragWatcher?.close(); } catch {}
    try {
      if (current.uiDebounce) clearTimeout(current.uiDebounce);
    } catch {}
    try { await current.uiWatcher?.close(); } catch {}
    try { await current.ideServer?.close(); } catch {}
    try { await current.vectorStore?.close(); } catch {}
  }

  async function mountProjectInternal(projectDir) {
    const resolvedCwd = path.resolve(projectDir);
    await unmountProjectInternal();

    const globalCfg = await getGlobalConfig();
    const configured = await hasConfig(resolvedCwd);
    const config = configured ? await loadConfig(resolvedCwd) : getDefaultConfig();
    if (!config.groqApiKey && globalCfg.groqApiKey) {
      config.groqApiKey = globalCfg.groqApiKey;
      config.apiTier = globalCfg.apiTier || config.apiTier;
      if (globalCfg.cooldownSeconds !== undefined && config.cooldownSeconds === 45) {
        config.cooldownSeconds = globalCfg.cooldownSeconds;
      }
      if (globalCfg.rateLimits && Object.keys(config.rateLimits || {}).length === 0) {
        config.rateLimits = globalCfg.rateLimits;
      }
    }
    if (globalCfg.providerKeys && typeof globalCfg.providerKeys === 'object') {
      config._vaultKeys = { ...globalCfg.providerKeys };
    }
    if (globalCfg.tierSimulation && !config.tierSimulation) {
      config.tierSimulation = globalCfg.tierSimulation;
    }

    if (configured) {
      await ensureProjectDirectories(resolvedCwd, config);
    }

    const embedder = new OllamaEmbedder(config);
    const vectorStore = new VectorStore(config, resolvedCwd);
    if (configured) {
      await vectorStore.init();
    }
    const reranker = new CrossEncoderReranker(config);
    const groqClient = new GroqClient(config, resolvedCwd);
    const conversationMgr = new ConversationManager({ cwd: resolvedCwd, groqClient, config });
    if (configured) {
      await conversationMgr.init();
    }

    const initialOllamaStatus = { ok: false, checking: true, error: 'Checking Ollama...' };
    const ideServer = createIdeServer({
      cwd: resolvedCwd,
      config,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      ollamaStatus: initialOllamaStatus,
      webDistPath: null,
      runSync,
      standalone: false,
      sharedClients
    });

    const ragWatcher = startFileWatcher({
      cwd: resolvedCwd,
      vectorStore,
      embedder,
      config: () => ideServer.getConfig(),
      onSync: (res) => {
        ideServer.broadcast('rag:syncState', { isSyncing: false, source: 'watcher', result: res });
      }
    });

    let uiDebounce = null;
    const changedBatch = new Set();
    const uiWatcher = chokidar.watch(
      [
        path.join(resolvedCwd, 'story-bible'),
        path.join(resolvedCwd, 'project'),
        path.join(resolvedCwd, '.condensed'),
        path.join(resolvedCwd, 'exports'),
        path.join(resolvedCwd, '.quillbot', 'instructions.md'),
        path.join(resolvedCwd, '.quillbot', 'author-taste.md')
      ],
      {
        ignoreInitial: true,
        persistent: true,
        ignored: (p) => p.replace(/\\/g, '/').includes('/.quillbot/index')
      }
    );

    const queueUiRefresh = (filePath) => {
      const rel = path.relative(resolvedCwd, filePath).replace(/\\/g, '/');
      changedBatch.add(rel);
      if (uiDebounce) clearTimeout(uiDebounce);
      uiDebounce = setTimeout(() => {
        const paths = Array.from(changedBatch);
        changedBatch.clear();
        ideServer.broadcast('workspace:filesChanged', { paths, source: 'watcher' });
      }, 250);
    };
    uiWatcher.on('add', queueUiRefresh).on('change', queueUiRefresh).on('unlink', queueUiRefresh);

    const session = {
      dir: resolvedCwd,
      config,
      groqClient,
      embedder,
      reranker,
      ideServer,
      vectorStore,
      ragWatcher,
      uiWatcher,
      get uiDebounce() { return uiDebounce; },
      disposed: false
    };
    activeProject = session;

    // Background Ollama probe + sync
    embedder.checkConnection({
      autoStart: !globalCfg.skippedOllama,
      onStatus: (info) => {
        if (session.disposed) return;
        const msgText = typeof info === 'string'
          ? info
          : (info?.message || info?.error || 'Checking Ollama...');
        const ok = typeof info === 'object' && info !== null && typeof info.ok === 'boolean' ? info.ok : false;
        ideServer.broadcast('ollama:status', {
          ok,
          checking: !ok,
          error: ok ? '' : String(msgText),
          message: String(msgText)
        });
      }
    })
      .then(async (nextStatus) => {
        if (session.disposed) return;
        ideServer.setOllamaStatus(nextStatus);
        if (configured && nextStatus?.ok) {
          try {
            const res = await runSync({ cwd: resolvedCwd, vectorStore, embedder, config: ideServer.getConfig() });
            if (!session.disposed && res?.hasChanges) {
              ideServer.broadcast('rag:syncState', { isSyncing: false, result: res });
            }
          } catch {}
        }
      })
      .catch((err) => {
        if (session.disposed) return;
        ideServer.setOllamaStatus({ ok: false, error: err?.message || 'Ollama offline' });
      });

    return session;
  }

  async function selectLibrary(libraryDir) {
    const resolved = path.resolve(libraryDir);
    await ensureLibrary(resolved);
    const projects = await listLibraryProjects(resolved);
    const cfg = await getGlobalConfig();
    const recent = [resolved, ...(cfg.recentLibraries || []).filter((p) => path.resolve(p) !== resolved)].slice(0, 8);
    await saveGlobalConfig({ lastLibraryDir: resolved, recentLibraries: recent });
    return { libraryDir: resolved, projects, recentLibraries: recent };
  }

  async function buildDesktopStatePayload({ includeDependencies = false } = {}) {
    const cfg = await getGlobalConfig();
    if (includeDependencies && bootOllamaEnsurePromise) {
      await Promise.race([
        bootOllamaEnsurePromise,
        new Promise((resolve) => setTimeout(resolve, 6000))
      ]);
    }
    if (includeDependencies || !lastDependencyStatus) {
      lastDependencyStatus = await dependencyChecker({
        ollamaUrl: cfg.ollama?.baseUrl,
        embeddingModel: cfg.ollama?.embeddingModel,
        groqApiKey: cfg.groqApiKey || ''
      });
    }

    let activeLibraryDir = cfg.lastLibraryDir || '';
    let projects = [];
    if (activeLibraryDir) {
      try {
        await fs.access(activeLibraryDir);
        projects = await listLibraryProjects(activeLibraryDir);
      } catch {
        activeLibraryDir = '';
      }
    }

    const activeTierSim = cfg.tierSimulation || 'off';
    return {
      isDesktop: true,
      hasElectronBridge: Boolean(desktopBridge?.isElectron),
      activeLibraryDir,
      recentLibraries: cfg.recentLibraries || [],
      activeProjectDir: activeProject?.dir || null,
      projects,
      setupCompleted: Boolean(cfg.setupCompleted),
      skippedOllama: Boolean(cfg.skippedOllama),
      hasGroqApiKey: Boolean(String(cfg.groqApiKey || '').trim()),
      groqApiKeyMasked: maskKey(cfg.groqApiKey || ''),
      apiTier: cfg.apiTier || 'free',
      tierSimulation: activeTierSim,
      ollama: cfg.ollama || { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 768 },
      models: cfg.models || { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
      modelSlots: cfg.modelSlots || {
        large: { provider: 'groq', model: cfg.models?.large || 'openai/gpt-oss-120b' },
        small: { provider: 'groq', model: cfg.models?.small || 'openai/gpt-oss-20b' }
      },
      fallbackModel: cfg.fallbackModel || { enabled: false, provider: '', model: '' },
      providers: cfg.providers || {},
      customPricing: cfg.customPricing || {},
      budget: cfg.budget || { warningThresholdUsd: null, warningScope: 'daily' },
      dependencyStatus: lastDependencyStatus
    };
  }

  // ----------------------------
  // Desktop Control Plane API (/api/desktop/*)
  // ----------------------------
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, mode: 'desktop', activeProjectDir: activeProject?.dir || null });
  });

  app.get('/api/desktop/state', asyncRoute(async (req, res) => {
    const refreshDeps = req.query.checkDeps === '1' || req.query.checkDeps === 'true';
    res.json(await buildDesktopStatePayload({ includeDependencies: refreshDeps }));
  }));

  app.get('/api/desktop/dependencies', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const probeGroq = req.query.probeGroq === '1' || req.query.probeGroq === 'true';
    const ollamaUrl = String(req.query.ollamaUrl || cfg.ollama?.baseUrl || 'http://127.0.0.1:11434');
    const embeddingModel = String(req.query.embeddingModel || cfg.ollama?.embeddingModel || 'embeddinggemma');

    if (!cfg.skippedOllama && autoEnsureOllamaOnBoot) {
      await ensureOllamaRunningIfInstalled({
        ollamaUrl,
        embeddingModel,
        groqApiKey: cfg.groqApiKey || ''
      });
    }

    const keyStatuses = getAllProviderKeyStatuses(cfg, { hostKeys: cfg.providerKeys || null });
    const hasAnyProviderKey = Object.values(keyStatuses).some((s) => s.hasApiKey);
    lastDependencyStatus = await dependencyChecker({
      ollamaUrl,
      embeddingModel,
      groqApiKey: cfg.groqApiKey || '',
      hasAnyProviderKey,
      probeGroq
    });
    res.json(lastDependencyStatus);
  }));

  // Global desktop LLM endpoints so the unified 5-page Control Center works with or without an open project
  app.get('/api/desktop/llm/providers', asyncRoute(async (_req, res) => {
    const cfg = await getGlobalConfig();
    const statuses = getAllProviderKeyStatuses(cfg, { hostKeys: cfg.providerKeys || null });
    res.json({
      providers: getPublicProvidersMeta(),
      statuses,
      modelSlots: cfg.modelSlots || {
        large: { provider: 'groq', model: cfg.models?.large || 'openai/gpt-oss-120b' },
        small: { provider: 'groq', model: cfg.models?.small || 'openai/gpt-oss-20b' }
      },
      fallbackModel: cfg.fallbackModel || { enabled: false, provider: '', model: '' },
      customPricing: cfg.customPricing || {},
      budget: cfg.budget || { warningThresholdUsd: null, warningScope: 'daily' },
      tierSimulation: getEffectiveTierPolicy(cfg).mode,
      catalog: defaultPricingCatalog.getCatalogSummary()
    });
  }));

  app.post('/api/desktop/llm/probe', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const { providerId = 'groq', apiKey = '', baseUrl = '', model = '' } = req.body || {};
    const tempClient = new GroqClient(cfg, process.cwd(), null, { hostKeys: cfg.providerKeys || null });
    const result = await tempClient.probeProvider({ providerId, apiKey, baseUrl, model });
    res.json(result);
  }));

  app.get('/api/desktop/llm/models', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const providerId = String(req.query.providerId || 'groq').trim().toLowerCase();
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (refresh) {
      await defaultPricingCatalog.refreshCatalog({ force: true }).catch(() => {});
    }
    const tempClient = new GroqClient(cfg, process.cwd(), null, { hostKeys: cfg.providerKeys || null });
    const conn = tempClient._getProviderConnection(providerId);
    const listing = await defaultPricingCatalog.listProviderModels({
      providerId,
      apiKey: conn.apiKey,
      baseUrl: conn.baseUrl,
      config: cfg
    });
    res.json(listing);
  }));

  app.post('/api/desktop/llm/pricing/refresh', asyncRoute(async (_req, res) => {
    const result = await defaultPricingCatalog.refreshCatalog({ force: true });
    res.json({ ...result, summary: defaultPricingCatalog.getCatalogSummary() });
  }));

  app.post('/api/desktop/llm/tier-simulation', asyncRoute(async (req, res) => {
    const mode = String(req.body?.mode || 'off').trim().toLowerCase();
    if (!TIER_SIMULATION_MODES.includes(mode)) {
      res.status(400).json({ error: `Invalid tier simulation mode "${mode}".` });
      return;
    }
    const next = await saveGlobalConfig({ tierSimulation: mode });
    if (activeProject?.groqClient) {
      const merged = { ...activeProject.config, tierSimulation: next.tierSimulation };
      activeProject.config = merged;
      activeProject.groqClient.updateConfig?.(merged, { hostKeys: next.providerKeys || null });
      activeProject.vectorStore?.updateConfig?.(merged);
      activeProject.ideServer?.updateConfig?.(merged);
    }
    res.json({ ok: true, tierSimulation: next.tierSimulation });
  }));

  app.get('/api/desktop/usage', asyncRoute(async (_req, res) => {
    const cfg = await getGlobalConfig();
    const todayKey = getLocalDateString();
    const emptyBucket = () => ({
      requests: 0, promptTokens: 0, completionTokens: 0,
      cachedInputTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
      totalTokens: 0, costUsd: 0, unknownCostRequests: 0
    });
    const mergeBucket = (target, src) => {
      if (!src) return;
      target.requests += Number(src.requests) || 0;
      target.promptTokens += Number(src.promptTokens) || 0;
      target.completionTokens += Number(src.completionTokens) || 0;
      target.cachedInputTokens += Number(src.cachedInputTokens) || 0;
      target.cacheWriteTokens += Number(src.cacheWriteTokens) || 0;
      target.reasoningTokens += Number(src.reasoningTokens) || 0;
      target.totalTokens += Number(src.totalTokens) || 0;
      target.costUsd = Math.round((target.costUsd + (Number(src.costUsd) || 0)) * 1_000_000) / 1_000_000;
      target.unknownCostRequests += Number(src.unknownCostRequests) || 0;
    };

    const agg = {
      sessionStartedAt: new Date().toISOString(),
      session: emptyBucket(),
      todayKey,
      today: emptyBucket(),
      totals: emptyBucket(),
      byProvider: {},
      byModel: {},
      byWorkflow: {},
      recent: [],
      budgetWarning: null,
      projectsIncluded: 0
    };

    const projectDirs = new Set();
    if (activeProject?.dir) projectDirs.add(path.resolve(activeProject.dir));
    if (cfg.lastLibraryDir) {
      try {
        const list = await listLibraryProjects(cfg.lastLibraryDir);
        for (const p of list) projectDirs.add(path.resolve(p.dir));
      } catch {}
    }

    for (const dir of projectDirs) {
      try {
        const ledger = new UsageLedger(dir);
        const s = await ledger.getSummary(cfg, dir);
        mergeBucket(agg.today, s.today);
        mergeBucket(agg.totals, s.totals);
        for (const [k, b] of Object.entries(s.byProvider || {})) {
          if (!agg.byProvider[k]) agg.byProvider[k] = emptyBucket();
          mergeBucket(agg.byProvider[k], b);
        }
        for (const [k, b] of Object.entries(s.byModel || {})) {
          if (!agg.byModel[k]) agg.byModel[k] = emptyBucket();
          mergeBucket(agg.byModel[k], b);
        }
        for (const [k, b] of Object.entries(s.byWorkflow || {})) {
          if (!agg.byWorkflow[k]) agg.byWorkflow[k] = emptyBucket();
          mergeBucket(agg.byWorkflow[k], b);
        }
        const projectName = path.basename(dir);
        for (const entry of s.recent || []) {
          agg.recent.push({ ...entry, projectName });
        }
        if ((s.totals?.requests || 0) > 0) agg.projectsIncluded += 1;
      } catch {}
    }

    if (activeProject?.groqClient?.usageLedger) {
      mergeBucket(agg.session, activeProject.groqClient.usageLedger.session);
    }

    agg.recent.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
    agg.recent = agg.recent.slice(0, 500);
    res.json(agg);
  }));

  app.post('/api/desktop/dependencies/probe-groq', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const apiKey = String(req.body?.apiKey || cfg.groqApiKey || '').trim();
    const model = req.body?.model || cfg.models?.small || 'openai/gpt-oss-20b';
    const result = await probeApiKey({ apiKey, model });
    if (result.valid && req.body?.save !== false) {
      const tier = result.tier === 'developer' ? 'paid' : (result.tier || 'free');
      await saveGlobalConfig({
        groqApiKey: apiKey,
        apiTier: tier,
        cooldownSeconds: tier === 'paid' ? 0 : 45,
        rateLimits: result.limits || {}
      });
    }
    res.json(result);
  }));

  app.post('/api/desktop/dependencies/setup', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const {
      installOllama = true,
      pullModel = true,
      warmReranker = true,
      ollamaUrl = cfg.ollama?.baseUrl || 'http://127.0.0.1:11434',
      embeddingModel = cfg.ollama?.embeddingModel || 'embeddinggemma',
      groqApiKey,
      skipOllama = false
    } = req.body || {};

    const emitProgress = (evt) => {
      broadcast('desktop:setupProgress', evt);
    };

    if (groqApiKey && String(groqApiKey).trim()) {
      const probe = await probeApiKey({ apiKey: String(groqApiKey).trim(), model: cfg.models?.small });
      if (!probe.valid) {
        res.status(400).json({ error: probe.error || 'Groq API key could not be verified.' });
        return;
      }
      const tier = probe.tier === 'developer' ? 'paid' : (probe.tier || 'free');
      await saveGlobalConfig({
        groqApiKey: String(groqApiKey).trim(),
        apiTier: tier,
        cooldownSeconds: tier === 'paid' ? 0 : 45,
        rateLimits: probe.limits || {}
      });
    }

    await saveGlobalConfig({
      ollama: { ...cfg.ollama, baseUrl: ollamaUrl, embeddingModel },
      skippedOllama: Boolean(skipOllama)
    });

    if (!skipOllama && installOllama) {
      await installAndStartOllama({ ollamaUrl, onProgress: emitProgress });
    }
    if (!skipOllama && pullModel) {
      await pullOllamaModelStreaming({ baseUrl: ollamaUrl, model: embeddingModel, onProgress: emitProgress });
    }
    if (warmReranker) {
      await prewarmReranker({ onProgress: emitProgress });
    }

    const latestCfg = await getGlobalConfig();
    lastDependencyStatus = await dependencyChecker({
      ollamaUrl,
      embeddingModel,
      groqApiKey: latestCfg.groqApiKey || ''
    });

    const ready = Boolean(
      lastDependencyStatus.runtime.ok &&
      lastDependencyStatus.groq.configured &&
      (skipOllama || (lastDependencyStatus.ollama.running && lastDependencyStatus.ollama.embeddingModelReady))
    );

    if (ready) {
      await saveGlobalConfig({ setupCompleted: true, skippedOllama: Boolean(skipOllama) });
    }

    res.json({
      ok: true,
      ready,
      dependencyStatus: lastDependencyStatus,
      state: await buildDesktopStatePayload()
    });
  }));

  app.post('/api/desktop/dependencies/complete', asyncRoute(async (req, res) => {
    const skippedOllama = Boolean(req.body?.skippedOllama);
    await saveGlobalConfig({ setupCompleted: true, skippedOllama });
    res.json(await buildDesktopStatePayload({ includeDependencies: true }));
  }));

  app.post('/api/desktop/global-config', asyncRoute(async (req, res) => {
    const patch = req.body || {};
    const cfg = await getGlobalConfig();
    const safeApiTier = patch.apiTier && ['free', 'paid', 'developer'].includes(String(patch.apiTier).toLowerCase())
      ? String(patch.apiTier).toLowerCase()
      : undefined;
    const safeTierSim = patch.tierSimulation && ['off', 'free', 'paid'].includes(String(patch.tierSimulation).toLowerCase())
      ? String(patch.tierSimulation).toLowerCase()
      : undefined;
    const rawCd = patch.cooldownSeconds;
    const safeCd = (rawCd !== undefined && rawCd !== null && rawCd !== '' && Number.isFinite(Number(rawCd)))
      ? Math.max(0, Math.floor(Number(rawCd)))
      : undefined;

    if (patch.providerKeys && typeof patch.providerKeys === 'object') {
      for (const [k, v] of Object.entries(patch.providerKeys)) {
        if (typeof v === 'string' && v.trim()) {
          await setGlobalProviderKey(k, v.trim()).catch(() => {});
        }
      }
    }
    if (Array.isArray(patch.clearProviders)) {
      for (const k of patch.clearProviders) {
        await setGlobalProviderKey(k, '').catch(() => {});
      }
    }
    const next = await saveGlobalConfig({
      ...(Object.prototype.hasOwnProperty.call(patch, 'groqApiKey') ? { groqApiKey: String(patch.groqApiKey || '').trim() } : {}),
      ...(patch.providerKeys && typeof patch.providerKeys === 'object' ? { providerKeys: patch.providerKeys } : {}),
      ...(safeApiTier ? { apiTier: safeApiTier } : {}),
      ...(safeTierSim ? { tierSimulation: safeTierSim } : {}),
      ...(safeCd !== undefined ? { cooldownSeconds: safeCd } : {}),
      ...(patch.models ? { models: { ...cfg.models, ...patch.models } } : {}),
      ...(patch.modelSlots ? { modelSlots: patch.modelSlots } : {}),
      ...(patch.fallbackModel ? { fallbackModel: patch.fallbackModel } : {}),
      ...(patch.customPricing ? { customPricing: patch.customPricing } : {}),
      ...(patch.budget ? { budget: patch.budget } : {}),
      ...(patch.providers ? { providers: { ...(cfg.providers || {}), ...patch.providers } } : {}),
      ...(patch.ollama ? { ollama: { ...cfg.ollama, ...patch.ollama } } : {}),
      ...(patch.setupCompleted !== undefined ? { setupCompleted: Boolean(patch.setupCompleted) } : {})
    });
    if (activeProject?.groqClient) {
      const merged = {
        ...activeProject.config,
        ...(next.groqApiKey ? { groqApiKey: next.groqApiKey } : {}),
        ...(next.providerKeys ? { _vaultKeys: { ...next.providerKeys } } : {}),
        ...(safeApiTier ? { apiTier: next.apiTier } : {}),
        ...(safeTierSim ? { tierSimulation: next.tierSimulation } : {}),
        ...(safeCd !== undefined ? { cooldownSeconds: next.cooldownSeconds } : {}),
        ...(patch.models ? { models: next.models } : {}),
        ...(patch.modelSlots ? { modelSlots: next.modelSlots } : {}),
        ...(patch.providers ? { providers: next.providers } : {}),
        ...(patch.ollama ? { ollama: next.ollama } : {})
      };
      activeProject.config = merged;
      activeProject.groqClient.updateConfig?.(merged, { hostKeys: next.providerKeys || null });
      activeProject.embedder?.updateConfig?.(merged);
      activeProject.vectorStore?.updateConfig?.(merged);
      activeProject.reranker?.updateConfig?.(merged);
      activeProject.ideServer?.updateConfig?.(merged);
    }
    res.json({
      ok: true,
      hasGroqApiKey: Boolean(next.groqApiKey),
      apiTier: next.apiTier,
      tierSimulation: next.tierSimulation || 'off'
    });
  }));

  app.post('/api/desktop/library/pick', asyncRoute(async (req, res) => {
    if (!desktopBridge?.pickFolder) {
      res.status(400).json({ error: 'Native File Explorer picker is only available inside the Quillbot Desktop app.' });
      return;
    }
    const cfg = await getGlobalConfig();
    const selected = await desktopBridge.pickFolder({
      title: req.body?.title || 'Select Folder for Your Quillbot Workspace Library',
      defaultPath: cfg.lastLibraryDir || undefined
    });
    if (!selected) {
      res.json({ canceled: true });
      return;
    }
    const result = await selectLibrary(selected);
    res.json({ canceled: false, ...result });
  }));

  app.post('/api/desktop/library/select', asyncRoute(async (req, res) => {
    const targetDir = String(req.body?.libraryDir || '').trim();
    if (!targetDir) {
      res.status(400).json({ error: 'libraryDir is required.' });
      return;
    }
    const result = await selectLibrary(targetDir);
    res.json(result);
  }));

  app.get('/api/desktop/projects', asyncRoute(async (_req, res) => {
    const cfg = await getGlobalConfig();
    if (!cfg.lastLibraryDir) {
      res.json({ libraryDir: '', projects: [] });
      return;
    }
    const projects = await listLibraryProjects(cfg.lastLibraryDir);
    res.json({ libraryDir: cfg.lastLibraryDir, projects });
  }));

  app.post('/api/desktop/projects/create', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const libraryDir = String(req.body?.libraryDir || cfg.lastLibraryDir || '').trim();
    if (!libraryDir) {
      res.status(400).json({ error: 'Select a Workspace Library folder first.' });
      return;
    }
    const {
      title,
      writingStyle = '',
      reasoningEffort = 'medium',
      synopsis = '',
      autoLaunchInit = false,
      openNow = true
    } = req.body || {};

    const created = await createLibraryProject({
      libraryDir,
      title,
      writingStyle,
      reasoningEffort,
      synopsis,
      autoLaunchInit,
      defaults: {
        groqApiKey: cfg.groqApiKey || '',
        apiTier: cfg.apiTier || 'free',
        cooldownSeconds: cfg.cooldownSeconds,
        rateLimits: cfg.rateLimits,
        models: cfg.models,
        ollama: cfg.ollama
      }
    });

    let pendingInitSynopsis = '';
    if (openNow) {
      await withMountLock(() => mountProjectInternal(created.projectDir));
      pendingInitSynopsis = await consumePendingInitSynopsis(libraryDir, created.projectDir);
      broadcast('desktop:projectChanged', { projectDir: created.projectDir, project: created.project });
    }

    res.json({
      project: created.project,
      opened: Boolean(openNow),
      pendingInitSynopsis
    });
  }));

  app.post('/api/desktop/projects/import', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const libraryDir = String(req.body?.libraryDir || cfg.lastLibraryDir || '').trim();
    if (!libraryDir) {
      res.status(400).json({ error: 'Select a Workspace Library folder first.' });
      return;
    }

    let sourceDir = String(req.body?.sourceDir || '').trim();
    if (!sourceDir && req.body?.pickFolder) {
      if (!desktopBridge?.pickFolder) {
        res.status(400).json({ error: 'Native folder picker unavailable.' });
        return;
      }
      sourceDir = (await desktopBridge.pickFolder({
        title: 'Select Existing Novel Folder to Import into Workspace Library'
      })) || '';
      if (!sourceDir) {
        res.json({ canceled: true });
        return;
      }
    }

    if (!sourceDir) {
      res.status(400).json({ error: 'sourceDir is required.' });
      return;
    }

    const imported = await importExistingProject({
      libraryDir,
      sourceDir,
      copyIntoLibrary: Boolean(req.body?.copyIntoLibrary),
      defaults: {
        groqApiKey: cfg.groqApiKey || '',
        apiTier: cfg.apiTier || 'free',
        cooldownSeconds: cfg.cooldownSeconds,
        models: cfg.models,
        ollama: cfg.ollama
      }
    });
    res.json({ canceled: false, project: imported.project });
  }));

  app.post('/api/desktop/projects/open', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const libraryDir = String(req.body?.libraryDir || cfg.lastLibraryDir || '').trim();
    const projectDir = String(req.body?.projectDir || '').trim();
    if (!projectDir) {
      res.status(400).json({ error: 'projectDir is required.' });
      return;
    }

    await fs.access(projectDir);
    await withMountLock(() => mountProjectInternal(projectDir));
    const pendingInitSynopsis = libraryDir
      ? await consumePendingInitSynopsis(libraryDir, projectDir)
      : '';

    broadcast('desktop:projectChanged', { projectDir: path.resolve(projectDir) });
    res.json({
      ok: true,
      projectDir: path.resolve(projectDir),
      pendingInitSynopsis
    });
  }));

  app.post('/api/desktop/projects/close', asyncRoute(async (_req, res) => {
    await withMountLock(() => unmountProjectInternal());
    broadcast('desktop:projectChanged', { projectDir: null });
    res.json({ ok: true });
  }));

  app.patch('/api/desktop/projects/:id', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const libraryDir = String(req.body?.libraryDir || cfg.lastLibraryDir || '').trim();
    if (!libraryDir) {
      res.status(400).json({ error: 'No Workspace Library selected.' });
      return;
    }
    const updated = await renameLibraryProject({
      libraryDir,
      projectIdOrDir: req.params.id,
      newTitle: req.body?.title
    });
    res.json({ project: updated });
  }));

  app.delete('/api/desktop/projects/:id', asyncRoute(async (req, res) => {
    const cfg = await getGlobalConfig();
    const libraryDir = String(req.query.libraryDir || cfg.lastLibraryDir || '').trim();
    if (!libraryDir) {
      res.status(400).json({ error: 'No Workspace Library selected.' });
      return;
    }
    const deleteFiles = req.query.deleteFiles === '1' || req.query.deleteFiles === 'true';

    // Close active project if we are deleting it
    const list = await listLibraryProjects(libraryDir);
    const target = list.find((p) => p.id === req.params.id);
    if (target && activeProject && path.resolve(activeProject.dir) === path.resolve(target.dir)) {
      await withMountLock(() => unmountProjectInternal());
    }

    const result = await removeLibraryProject({
      libraryDir,
      projectIdOrDir: req.params.id,
      deleteFiles
    });
    res.json(result);
  }));

  app.post('/api/desktop/reveal', asyncRoute(async (req, res) => {
    const targetPath = String(req.body?.path || '').trim();
    if (!targetPath || !desktopBridge?.revealInExplorer) {
      res.status(400).json({ error: 'Unable to reveal path.' });
      return;
    }
    await desktopBridge.revealInExplorer(targetPath);
    res.json({ ok: true });
  }));

  // ----------------------------
  // Active Project IDE Delegation (/api/*)
  // ----------------------------
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/') || req.path.startsWith('/api/desktop/') || req.path === '/api/health') {
      next();
      return;
    }
    if (!activeProject?.ideServer?.app) {
      res.status(409).json({ error: 'No active novel project mounted. Select or create a project from the Workspace Library.' });
      return;
    }
    activeProject.ideServer.app(req, res, next);
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: `API route not found: ${req.method} ${req.originalUrl}` });
  });

  // Static frontend serving (web/dist)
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
            <p>Run <code>npm run ui:build</code> and restart.</p>
          </body></html>`
        );
      }
    });
  }

  app.use((err, _req, res, _next) => {
    const msg = err?.message || 'Internal server error';
    const status = err?.status || err?.statusCode || (err?.code === 'ENOENT' ? 404 : (err?.code === 'EACCES' || err?.code === 'EPERM' ? 403 : 400));
    res.status(status).json({ error: msg });
  });

  wss.on('connection', (ws, req) => {
    if (req?.headers?.origin && !isLoopbackAddress(req.headers.origin)) {
      ws.close(1008, 'Forbidden cross-origin WebSocket connection.');
      return;
    }
    sharedClients.add(ws);
    if (lastOllamaBootStatus?.phase && lastOllamaBootStatus.phase !== 'idle') {
      try {
        ws.send(JSON.stringify({ event: 'desktop:ollamaStatus', data: lastOllamaBootStatus }));
      } catch {}
    }
    activeProject?.ideServer?.syncWsClient?.(ws);

    ws.on('message', (rawMsg) => {
      activeProject?.ideServer?.handleWsMessage?.(rawMsg);
    });

    ws.on('close', () => {
      sharedClients.delete(ws);
    });
  });

  const boundPort = await listenWithFallback(server, '127.0.0.1', port);
  const url = `http://127.0.0.1:${boundPort}`;

  // Automatically check and start Ollama as soon as the app server boots
  triggerBootOllamaEnsure();

  const close = async () => {
    await withMountLock(() => unmountProjectInternal());
    for (const ws of sharedClients) {
      try { ws.terminate(); } catch {}
    }
    await new Promise((resolve) => wss.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    app,
    server,
    wss,
    port: boundPort,
    url,
    broadcast,
    getActiveProjectDir: () => activeProject?.dir || null,
    openProject: (dir) => withMountLock(() => mountProjectInternal(dir)),
    closeProject: () => withMountLock(() => unmountProjectInternal()),
    close
  };
}
