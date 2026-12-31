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
import { getPublicProvidersMeta } from '../llm/providers.js';
import { getEffectiveTierPolicy, TIER_SIMULATION_MODES } from '../llm/tierPolicy.js';
import { defaultPricingCatalog } from '../llm/pricingCatalog.js';
import { UsageLedger } from '../llm/usageLedger.js';
import { getAllProviderKeyStatuses } from '../config/keyVault.js';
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
import { BIBLE_ENTRY_ONLY_SYSTEM_PROMPT, GENERAL_QUERY_IMPROVISE_SYSTEM_PROMPT, buildStoryBibleContext } from '../llm/prompts.js';
import { normalizeBibleEntityKind } from '../parsers/bibleParser.js';
import {
  loadIgnoredEntities,
  addIgnoredEntity,
  removeIgnoredEntity
} from '../config/ignoredEntitiesManager.js';
import {
  scanBibleRippleCandidates,
  proposeBibleFilePatches,
  applyBibleRippleFile
} from '../workflows/bible/ripple.js';
import {
  getStoryBibleGraphData,
  saveStoryBibleGraphLayout,
  loadStoryBibleGraphContext
} from './graphService.js';
import {
  formatEntityTag,
  formatFileTag,
  buildEntityTagIndex,
  buildLinkAddPatch,
  buildLinkRemovePatch,
  autoTagTextWithWorkspaceBible
} from '../parsers/tagParser.js';
import { enforceWorkflowCooldown } from '../llm/quotaManager.js';
import { ChapterWizardManager } from './chapterWizardManager.js';
import {
  getMemoryGraphData,
  saveMemoryLayout,
  saveMemoryBeat,
  saveMemoryStorySection,
  saveMemoryRawFile
} from './memoryService.js';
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
  readBibleEntity,
  saveBibleEntity,
  deleteBibleEntity,
  searchWorkspaceContent,
  resolveSafeWorkspacePath,
  assertRealPathInsideRoot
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
  const activeBgControllers = new Set();
  const lastAutosaveBackupMap = new Map();
  let chapterWizard = null;
  const usageLedger = groqClient?.usageLedger || new UsageLedger(cwd);
  const pricingCatalog = groqClient?.pricingCatalog || defaultPricingCatalog;

  // Hook live usage/cost updates to WebSocket clients
  if (groqClient) {
    groqClient.onUsageUpdate = (entry, summary) => {
      broadcast('usage:updated', { entry, summary });
    };
  }

  function getTierPolicy() {
    return getEffectiveTierPolicy(activeConfig || {});
  }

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
        activeBgControllers.add(bgController);
        let res;
        try {
          res = await learnFromAuthorChange({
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
        } finally {
          activeBgControllers.delete(bgController);
        }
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

    let usage = null;
    try {
      usage = await usageLedger.getSummary(activeConfig, cwd);
    } catch {}

    const tierPolicy = getTierPolicy();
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
      tierSimulation: tierPolicy.mode,
      isRestricted: tierPolicy.isRestricted,
      activeChapter: state.activeChapter || 1,
      activeBeat: state.activeBeat || 1,
      activeSessionId: conversationMgr?.current?.id || 'none',
      trackedFilesCount: trackedCount,
      lanceDbChunks,
      isSyncing,
      models: activeConfig?.models || {},
      modelSlots: activeConfig?.modelSlots || {},
      ollama: {
        ...(activeConfig?.ollama || {}),
        status: ollamaStatus
      },
      quota,
      usage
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

  chapterWizard = new ChapterWizardManager({
    cwd,
    getConfig: () => activeConfig,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    broadcast,
    performSync: (source) => performSync(source)
  });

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
    const masked = maskConfigForUi(activeConfig || {}, { hostKeys: groqClient?.hostKeys || null });
    res.json({
      groqApiKey: '',
      hasGroqApiKey: Boolean(masked.hasGroqApiKey),
      maskedGroqApiKey: masked.groqApiKeyMasked || ''
    });
  });

  // ----------------------------
  // Multi-Provider BYOK, Pricing, Usage & Tier Simulation Routes
  // ----------------------------
  app.get('/api/llm/providers', (_req, res) => {
    const statuses = getAllProviderKeyStatuses(activeConfig || {}, { hostKeys: groqClient?.hostKeys || null });
    res.json({
      providers: getPublicProvidersMeta(),
      statuses,
      modelSlots: activeConfig?.modelSlots || {},
      fallbackModel: activeConfig?.fallbackModel || { enabled: false, provider: '', model: '' },
      customPricing: activeConfig?.customPricing || {},
      budget: activeConfig?.budget || { warningThresholdUsd: null, warningScope: 'daily' },
      tierSimulation: getTierPolicy().mode,
      catalog: pricingCatalog.getCatalogSummary()
    });
  });

  app.post('/api/llm/probe', asyncRoute(async (req, res) => {
    const { providerId = 'groq', apiKey = '', baseUrl = '', model = '' } = req.body || {};
    if (groqClient?.probeProvider) {
      const result = await groqClient.probeProvider({ providerId, apiKey, baseUrl, model });
      res.json(result);
      return;
    }
    const result = await probeApiKey({ apiKey: String(apiKey || activeConfig?.groqApiKey || '').trim(), model: model || undefined, baseUrl: baseUrl || undefined });
    res.json(result);
  }));

  app.get('/api/llm/models', asyncRoute(async (req, res) => {
    const providerId = String(req.query.providerId || 'groq').trim().toLowerCase();
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (refresh) {
      await pricingCatalog.refreshCatalog({ force: true }).catch(() => {});
    }
    const conn = groqClient?._getProviderConnection ? groqClient._getProviderConnection(providerId) : { apiKey: activeConfig?.groqApiKey || '', baseUrl: '' };
    const listing = await pricingCatalog.listProviderModels({
      providerId,
      apiKey: conn.apiKey,
      baseUrl: conn.baseUrl,
      config: activeConfig
    });
    res.json(listing);
  }));

  app.get('/api/llm/pricing', (_req, res) => {
    res.json({
      summary: pricingCatalog.getCatalogSummary(),
      customPricing: activeConfig?.customPricing || {}
    });
  });

  app.post('/api/llm/pricing/refresh', asyncRoute(async (_req, res) => {
    const result = await pricingCatalog.refreshCatalog({ force: true });
    res.json({
      ...result,
      summary: pricingCatalog.getCatalogSummary()
    });
  }));

  app.get('/api/usage', asyncRoute(async (_req, res) => {
    const summary = await usageLedger.getSummary(activeConfig, cwd);
    res.json(summary);
  }));

  app.post('/api/usage/reset-session', asyncRoute(async (_req, res) => {
    usageLedger.resetSession();
    const summary = await usageLedger.getSummary(activeConfig, cwd);
    broadcast('usage:updated', { entry: null, summary });
    res.json(summary);
  }));

  app.post('/api/config/tier-simulation', asyncRoute(async (req, res) => {
    const requested = String(req.body?.mode || 'off').trim().toLowerCase();
    if (!TIER_SIMULATION_MODES.includes(requested)) {
      res.status(400).json({ error: `Invalid tier simulation mode "${requested}". Expected off, free, or paid.` });
      return;
    }
    const saved = await validateAndSaveConfigUpdate(cwd, { tierSimulation: requested, skipProbe: true, allowNoKeys: true }, { hostKeys: groqClient?.hostKeys || null });
    activeConfig = saved.config;
    groqClient?.updateConfig?.(activeConfig);
    vectorStore?.updateConfig?.(activeConfig);
    if (conversationMgr) conversationMgr.config = activeConfig;
    performSync('tier-switch').catch(() => {});
    const bootstrap = await buildBootstrapPayload();
    broadcast('config:updated', { config: bootstrap.config, status: bootstrap });
    if (bootstrap.quota) {
      broadcast('quota:updated', { quota: bootstrap.quota });
    }
    res.json(bootstrap);
  }));

  app.post('/api/onboarding/probe', asyncRoute(async (req, res) => {
    const { apiKey, model, providerId = 'groq', baseUrl = '' } = req.body || {};
    if (providerId && providerId !== 'groq' && groqClient?.probeProvider) {
      const result = await groqClient.probeProvider({ providerId, apiKey: String(apiKey || '').trim(), model, baseUrl });
      res.json(result);
      return;
    }
    const targetKey = String(apiKey || activeConfig?.groqApiKey || '').trim();
    const targetModel = model || activeConfig?.models?.small || 'openai/gpt-oss-20b';
    const result = await probeApiKey({ apiKey: targetKey, model: targetModel, baseUrl: baseUrl || undefined });
    res.json(result);
  }));

  app.post('/api/onboarding/save', asyncRoute(async (req, res) => {
    let saved = await validateAndSaveConfigUpdate(cwd, req.body || {}, { hostKeys: groqClient?.hostKeys || null });
    activeConfig = saved.config;
    groqClient?.updateConfig?.(activeConfig);
    embedder?.updateConfig?.(activeConfig);
    vectorStore?.updateConfig?.(activeConfig);
    reranker?.updateConfig?.(activeConfig);
    if (conversationMgr) {
      conversationMgr.config = activeConfig;
    }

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

  // ----------------------------
  // Unified Global Search API (Exact Content + Zero-Token Local Hybrid RAG + Optional 20B Smart Rewrite)
  // ----------------------------
  app.get('/api/search', asyncRoute(async (req, res) => {
    const rawQuery = String(req.query.q || '').trim();
    const mode = String(req.query.mode || 'all').toLowerCase();
    const includeArchives = req.query.includeArchives === '1' || req.query.includeArchives === 'true';
    const smartRewrite = req.query.smartRewrite === '1' || req.query.smartRewrite === 'true';

    if (!rawQuery || rawQuery.length < 2) {
      res.json({
        query: rawQuery,
        rewrittenQuery: null,
        contentHits: [],
        ragHits: [],
        ragAvailable: Boolean(embedder && vectorStore?.table),
        ragError: null
      });
      return;
    }

    const wantContent = mode === 'all' || mode === 'content';
    const wantRag = mode === 'all' || mode === 'rag';
    const isPaid = getTierPolicy().isPaid;

    const contentPromise = wantContent
      ? searchWorkspaceContent(cwd, rawQuery, {
          includeArchives,
          maxResults: mode === 'content' ? 50 : 25,
          maxPerFile: mode === 'content' ? 8 : 4,
          config: activeConfig
        })
      : Promise.resolve([]);

    let rewrittenQuery = null;
    let ragHits = [];
    let ragAvailable = Boolean(embedder && vectorStore?.table);
    let ragError = null;

    const ragPromise = wantRag
      ? (async () => {
          if (!embedder || !vectorStore || !vectorStore.table) {
            ragAvailable = false;
            ragError = 'RAG index unavailable (sync or start Ollama).';
            return;
          }
          try {
            let searchText = rawQuery;
            if (smartRewrite && groqClient && typeof groqClient.chatCompletion === 'function') {
              try {
                const improvised = await groqClient.chatCompletion({
                  model: 'small',
                  messages: [
                    { role: 'system', content: GENERAL_QUERY_IMPROVISE_SYSTEM_PROMPT },
                    { role: 'user', content: `Author search query:\n${rawQuery}` }
                  ],
                  temperature: 0.1,
                  maxTokens: 120,
                  reasoningEffort: 'low',
                  sessionId: 'quick_open_rewrite',
                  workflow: 'QUERY_REWRITE'
                });
                const cleaned = String(improvised || '').trim().replace(/^["']|["']$/g, '').trim();
                if (cleaned) {
                  rewrittenQuery = cleaned;
                  searchText = cleaned;
                }
              } catch {}
            }

            const queryVector = await embedder.embedQuery(searchText);
            const candidates = await vectorStore.hybridSearch({
              queryText: searchText,
              queryVector,
              vectorTopK: 15,
              bm25TopK: 15,
              isPaid
            });

            const filteredCandidates = (candidates || []).filter((c) => {
              const sp = String(c.source_path || '').replace(/\\/g, '/').toLowerCase();
              if (!isPaid && sp.startsWith('story-bible/references/')) return false;
              if (!includeArchives && (sp.startsWith('exports/') || sp.startsWith('conversations/archive/'))) {
                return false;
              }
              return true;
            });

            let ranked = filteredCandidates;
            if (reranker && filteredCandidates.length > 0) {
              try {
                ranked = await reranker.rerank({
                  queryText: searchText,
                  candidates: filteredCandidates,
                  topK: mode === 'rag' ? 15 : 10
                });
              } catch {
                ranked = filteredCandidates.slice(0, mode === 'rag' ? 15 : 10);
              }
            } else {
              ranked = filteredCandidates.slice(0, mode === 'rag' ? 15 : 10);
            }

            ragHits = ranked.map((c) => {
              const sourcePath = String(c.source_path || '').replace(/\\/g, '/');
              const lowerPath = sourcePath.toLowerCase();
              const secTitle = String(c.section_title || '').trim();
              const beatMatch = secTitle.match(/\bBeat\s+(\d+)\b/i) || String(c.text || '').match(/<!--\s*BEAT\s+(\d+)\s*-->/i);
              const entityKind = lowerPath === 'story-bible/characters.md'
                ? 'characters'
                : lowerPath === 'story-bible/locations.md'
                  ? 'locations'
                  : null;
              const entityName = entityKind && secTitle && !/^(characters|locations)$/i.test(secTitle)
                ? secTitle.replace(/^#+\s*/, '').trim()
                : null;
              const rawText = String(c.text || '').replace(/<!--\s*BEAT\s+\d+\s*-->/gi, '').replace(/\s+/g, ' ').trim();
              const snippet = rawText.length > 180 ? `${rawText.slice(0, 180)}…` : rawText;

              return {
                sourcePath,
                name: path.basename(sourcePath),
                sectionTitle: secTitle || 'General',
                sourceType: c.source_type || '',
                authorityTier: Number(c.authority_tier) || null,
                score: typeof c.rerank_score === 'number'
                  ? Number(c.rerank_score.toFixed(3))
                  : typeof c.rrf_score === 'number'
                    ? Number(c.rrf_score.toFixed(3))
                    : null,
                snippet,
                beatNum: beatMatch ? parseInt(beatMatch[1], 10) : null,
                entityKind,
                entityName
              };
            });
            ragAvailable = true;
          } catch (err) {
            ragAvailable = false;
            ragError = err?.message || 'RAG search unavailable.';
          }
        })()
      : Promise.resolve();

    const [contentHits] = await Promise.all([contentPromise, ragPromise]);
    res.json({
      query: rawQuery,
      rewrittenQuery,
      contentHits,
      ragHits,
      ragAvailable,
      ragError
    });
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

  // ----------------------------
  // Story Bible Entity API (Characters & Locations)
  // ----------------------------
  app.get('/api/bible/entity', asyncRoute(async (req, res) => {
    const kind = String(req.query.kind || '');
    const name = String(req.query.name || '');
    const entity = await readBibleEntity(cwd, kind, name);
    res.json(entity);
  }));

  app.post('/api/bible/entity/generate', asyncRoute(async (req, res) => {
    const {
      kind = 'characters',
      name = '',
      role = '',
      description = '',
      feedback = '',
      previousDraft = ''
    } = req.body || {};

    const info = normalizeBibleEntityKind(kind);
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      res.status(400).json({ error: `${info.kind === 'characters' ? 'Character' : 'Location'} name is required.` });
      return;
    }

    if (!groqClient || typeof groqClient.chatCompletion !== 'function') {
      res.status(503).json({ error: 'LLM client is not configured.' });
      return;
    }

    let existingCanonXml = '';
    try {
      if (embedder && vectorStore && reranker) {
        const qText = `${cleanName} ${role} ${description}`.trim();
        const queryVector = await embedder.embedQuery(qText);
        const candidates = await vectorStore.hybridSearch({
          queryText: qText,
          queryVector,
          vectorTopK: 8,
          bm25TopK: 8,
          sourceTypes: ['story-bible'],
          authorityTiers: [1],
          isPaid: getTierPolicy().allowReferences
        });
        const ranked = await reranker.rerank({ queryText: qText, candidates, topK: 4 });
        if (ranked.length > 0) {
          existingCanonXml = buildStoryBibleContext(ranked);
        }
      }
    } catch {}

    const entityLabel = info.kind === 'characters' ? 'character' : 'location';
    const graphContextXml = await loadStoryBibleGraphContext(cwd, activeConfig, [cleanName, role, description], 1400);
    const schemaHint = info.kind === 'characters'
      ? `Use this exact Markdown schema (NO - **OKF:**, NO - **Links:**, NO [[...]] — weave inline @Varun / @[Multi Word (Role)] tags directly into the prose sentences):\n## ${cleanName}\n- **Role & Alignment:** ...\n- **Physical Description:** ...\n- **Core Motivation & Arc:** ...\n- **Relationships:** ... (tag related Story Bible characters/locations inline, e.g. ${formatEntityTag(cleanName)} is allied with @Mira.)\n- **Key Dialogue / Voice Cadence:** ...`
      : `Use this exact Markdown schema (NO - **OKF:**, NO - **Links:**, NO [[...]] — weave inline @Varun / @[Multi Word (Role)] tags directly into the prose sentences):\n## ${cleanName}\n- **Layout & Landmarks:** ...\n- **Atmosphere & Sensory Anchors:** ...\n- **Social / Thematic Significance:** ... (tag connected Story Bible characters/locations inline as @Name or @[Multi Word].)`;

    const userPrompt = `Project Title: ${activeConfig?.projectTitle || 'Novel'}
Writing Style: ${activeConfig?.writingStyle || 'Literary prose'}
${existingCanonXml ? `\n${existingCanonXml}\n` : ''}${graphContextXml ? `\n${graphContextXml}\n` : ''}
Create a single grounded Story Bible ${entityLabel} entry for "${cleanName}".
${role ? `Role / Alignment: ${String(role).trim()}\n` : ''}Author Description & Notes:
${String(description || '').trim() || 'No extra details specified — keep omitted fields as "Not specified by author".'}
${previousDraft ? `\nPrevious Draft to Revise:\n${String(previousDraft).trim()}\n` : ''}${feedback ? `\nRevision Feedback:\n${String(feedback).trim()}\n` : ''}
${schemaHint}
For any detail NOT explicitly stated by the author or established canon, write "Not specified by author". Do NOT invent unrequested facts or plot twists.`;

    const isPaid = getTierPolicy().isPaid;
    const abortController = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onDisconnect);
    let draft;
    try {
      await enforceWorkflowCooldown({
        groqClient,
        config: activeConfig,
        activeUi: {
          isInteractive: !isPaid,
          signal: abortController.signal
        },
        modelKey: 'large',
        estimatedTokens: 1200
      });

      draft = await groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: BIBLE_ENTRY_ONLY_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        maxTokens: 2048,
        reasoningEffort: 'medium',
        sessionId: `bible_entity_${info.kind}`,
        workflow: 'CREATE_BIBLE_ENTRY',
        signal: abortController.signal
      });
      groqClient?.quotaManager?.recordGenerationEnd?.();
    } finally {
      res.off('close', onDisconnect);
    }

    const rawCleanedDraft = String(draft || '')
      .trim()
      .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
      .trim();
    const cleanedDraft = await autoTagTextWithWorkspaceBible(rawCleanedDraft, cwd, activeConfig, {
      filePath: info.relPath,
      removeLegacyBoilerplate: true,
      stripUnresolvedTags: true
    });

    res.json({
      kind: info.kind,
      filePath: info.relPath,
      name: cleanName,
      draft: cleanedDraft
    });
  }));

  app.put('/api/bible/entity', asyncRoute(async (req, res) => {
    const { kind, originalName = '', content = '' } = req.body || {};
    const saved = await saveBibleEntity(cwd, kind, { originalName, content });
    chapterWizard?.refreshMissingEntities?.().catch(() => {});
    broadcast('workspace:filesChanged', { paths: [saved.filePath], source: 'bible-entity' });
    performSync('save').catch(() => {});
    res.json(saved);
  }));

  app.delete('/api/bible/entity', asyncRoute(async (req, res) => {
    const kind = String(req.query.kind || '');
    const name = String(req.query.name || '');
    const deleted = await deleteBibleEntity(cwd, kind, name);
    broadcast('workspace:filesChanged', { paths: [deleted.filePath], source: 'bible-entity' });
    performSync('delete').catch(() => {});
    res.json(deleted);
  }));

  // ----------------------------
  // Ignored / Dismissed Entities API (.quillbot/ignored-entities.json)
  // ----------------------------
  app.get('/api/bible/ignored', asyncRoute(async (_req, res) => {
    const ignored = await loadIgnoredEntities(cwd);
    res.json({ ignored });
  }));

  app.post('/api/bible/ignored', asyncRoute(async (req, res) => {
    const { kind, name } = req.body || {};
    const ignored = await addIgnoredEntity(cwd, { kind, name });
    await chapterWizard?.refreshMissingEntities?.();
    res.json({ ignored });
  }));

  app.delete('/api/bible/ignored', asyncRoute(async (req, res) => {
    const kind = String(req.query.kind || '');
    const name = String(req.query.name || '');
    const ignored = await removeIgnoredEntity(cwd, { kind, name });
    res.json({ ignored });
  }));

  // ----------------------------
  // Story Bible Knowledge Graph API (inline @tags + natural relation extraction)
  // ----------------------------
  app.get('/api/bible/graph', asyncRoute(async (_req, res) => {
    const graph = await getStoryBibleGraphData(cwd, activeConfig);
    res.json(graph);
  }));

  app.put('/api/bible/graph/layout', asyncRoute(async (req, res) => {
    const layout = await saveStoryBibleGraphLayout(cwd, req.body || {});
    res.json({ layout });
  }));

  app.post('/api/bible/graph/link', asyncRoute(async (req, res) => {
    const {
      sourceFilePath = '',
      sourceHeading = '',
      targetName = '',
      relation = 'related to',
      previousRelation = '',
      mode = 'add',
      apply = false
    } = req.body || {};

    const { fullPath, normalized: safeRel } = resolveSafeWorkspacePath(cwd, sourceFilePath, { forWrite: Boolean(apply) });
    await assertRealPathInsideRoot(cwd, fullPath);
    const content = await fs.readFile(fullPath, 'utf8');
    const stat = await fs.stat(fullPath);

    let patch = null;
    if (mode === 'remove') {
      patch = buildLinkRemovePatch(content, { sourceHeading, targetName, relation: previousRelation || relation });
      if (!patch) {
        res.status(404).json({ error: `No matching link to "${targetName}" found in "${sourceHeading}".` });
        return;
      }
    } else {
      patch = buildLinkAddPatch(content, { sourceHeading, targetName, relation });
    }

    const enrichedPatch = {
      id: 'link-1',
      ...patch,
      valid: true,
      previewBefore: patch.before || `(In "${sourceHeading}")`,
      previewAfter: patch.after || '(removed)'
    };

    if (!apply) {
      res.json({ filePath: safeRel, mtimeMs: stat.mtimeMs, patch: enrichedPatch, originalContent: content });
      return;
    }

    const applied = await applyBibleRippleFile({
      cwd,
      config: activeConfig,
      mode: mode === 'remove' ? 'delete' : 'at_tag',
      targetFilePath: safeRel,
      expectedMtimeMs: stat.mtimeMs,
      patches: [enrichedPatch],
      selectedPatchIds: ['link-1'],
      triggerKind: 'characters',
      triggerName: sourceHeading,
      vectorStore,
      embedder,
      performSync: async () => {
        await performSync('bible-graph-link');
      }
    });
    if (applied.changed) {
      broadcast('workspace:filesChanged', { paths: [safeRel], source: 'bible-graph' });
    }
    const graph = await getStoryBibleGraphData(cwd, activeConfig);
    res.json({ applied, graph });
  }));

  // ----------------------------
  // Inline @ / # Tag Suggestion & Resolution API (autocomplete + click-to-jump)
  // ----------------------------
  async function loadWorkspaceTagFiles(extraFilePath = '') {
    const isPaid = getTierPolicy().isPaid;
    const collected = [];
    const seen = new Set();
    const walkDir = async (dirRel) => {
      const root = path.join(cwd, dirRel);
      let entries = [];
      try { entries = await fs.readdir(root, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.') && dirRel !== '.condensed') continue;
        const childRel = `${dirRel}/${e.name}`.replace(/\\/g, '/');
        if (e.isDirectory()) {
          if (!isPaid && childRel.toLowerCase() === 'story-bible/references') continue;
          await walkDir(childRel);
        } else if (e.isFile() && /\.(md|txt)$/i.test(e.name)) {
          if (!isPaid && childRel.toLowerCase().startsWith('story-bible/references/')) continue;
          if (seen.has(childRel.toLowerCase())) continue;
          seen.add(childRel.toLowerCase());
          try {
            const content = await fs.readFile(path.join(cwd, childRel), 'utf8');
            collected.push({ filePath: childRel, content });
          } catch {}
        }
      }
    };
    await walkDir('story-bible');
    await walkDir('project');
    await walkDir('.condensed');
    if (extraFilePath) {
      try {
        const { fullPath, normalized } = resolveSafeWorkspacePath(cwd, extraFilePath);
        await assertRealPathInsideRoot(cwd, fullPath);
        if (!seen.has(normalized.toLowerCase()) && !(!isPaid && normalized.toLowerCase().startsWith('story-bible/references/'))) {
          const content = await fs.readFile(fullPath, 'utf8');
          collected.push({ filePath: normalized, content });
        }
      } catch {}
    }
    return collected;
  }

  app.get('/api/tags/suggest', asyncRoute(async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const mode = String(req.query.mode || 'at').toLowerCase() === 'hash' ? 'hash' : 'at';
    const currentFile = String(req.query.file || '').trim();
    const targetFile = String(req.query.targetFile || currentFile).trim();

    const files = await loadWorkspaceTagFiles(targetFile || currentFile);
    const index = buildEntityTagIndex(files);
    const items = [];

    if (mode === 'hash') {
      const normTarget = targetFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      let rec = index.filesByPath.get(normTarget);
      if (!rec && normTarget) {
        for (const [k, v] of index.filesByPath.entries()) {
          if (k.endsWith(`/${normTarget}`)) { rec = v; break; }
        }
      }
      if (rec) {
        for (const h of rec.headings || []) {
          const label = `${h.heading} (L${h.startLine})`;
          if (q && !label.toLowerCase().includes(q) && !String(h.startLine).startsWith(q)) continue;
          items.push({
            kind: 'line',
            label,
            insertText: String(h.startLine),
            detail: `${rec.filePath}#${h.startLine}`,
            filePath: rec.filePath,
            line: h.startLine
          });
        }
        rec.lines.forEach((lineText, idx) => {
          const beatMatch = lineText.match(/<!--\s*BEAT\s+(\d+)\s*-->/i);
          if (!beatMatch) return;
          const ln = idx + 1;
          const label = `Beat ${beatMatch[1]} (L${ln})`;
          if (q && !label.toLowerCase().includes(q) && !String(ln).startsWith(q)) return;
          items.push({
            kind: 'line',
            label,
            insertText: String(ln),
            detail: `${rec.filePath}#${ln}`,
            filePath: rec.filePath,
            line: ln
          });
        });
      }
      res.json({ mode: 'hash', items: items.slice(0, 40) });
      return;
    }

    // Entities first (characters, locations, plot, lore)
    for (const node of index.nodes) {
      const insertText = formatEntityTag(node.name);
      if (q && !node.name.toLowerCase().includes(q) && !insertText.toLowerCase().includes(q) && !(node.aliases || []).some((a) => a.toLowerCase().includes(q))) {
        continue;
      }
      items.push({
        kind: node.kind === 'characters' ? 'character' : (node.kind === 'locations' ? 'location' : node.kind),
        label: node.name,
        insertText,
        detail: `${node.type} · ${node.filePath}#${node.startLine}`,
        filePath: node.filePath,
        line: node.startLine
      });
    }

    // Workspace files (story-bible/, project/, .condensed/)
    for (const rec of index.filesByPath.values()) {
      const insertText = formatFileTag(rec.filePath);
      if (q && !rec.filePath.toLowerCase().includes(q) && !insertText.toLowerCase().includes(q)) continue;
      items.push({
        kind: 'file',
        label: rec.filePath,
        insertText,
        detail: `${rec.lineCount} lines`,
        filePath: rec.filePath,
        line: 1
      });
    }

    res.json({ mode: 'at', items: items.slice(0, 50) });
  }));

  app.post('/api/tags/resolve', asyncRoute(async (req, res) => {
    const rawTag = String(req.body?.tag || '').trim();
    const currentFilePath = String(req.body?.currentFilePath || '').trim();
    if (!rawTag) {
      res.status(400).json({ error: 'tag is required.' });
      return;
    }
    const isPaid = getTierPolicy().isPaid;
    // Guard explicit file refs against path traversal before loading
    const maybeFileMatch = rawTag.match(/^@\[?([A-Za-z0-9_.\-/\\]+\.(?:md|txt))/i);
    if (maybeFileMatch) {
      try {
        const { fullPath, normalized } = resolveSafeWorkspacePath(cwd, maybeFileMatch[1]);
        await assertRealPathInsideRoot(cwd, fullPath);
        if (!isPaid && normalized.toLowerCase().startsWith('story-bible/references/')) {
          res.status(403).json({ error: 'Reference files are not accessible on the Free tier.' });
          return;
        }
      } catch (err) {
        res.status(400).json({ error: err.message || 'Invalid file reference path.' });
        return;
      }
    }
    const files = await loadWorkspaceTagFiles(currentFilePath);
    const index = buildEntityTagIndex(files);
    const resolved = index.resolveTag(rawTag, { currentFilePath });
    res.json(resolved);
  }));

  // ----------------------------
  // Story Bible Targeted Ripple Update API (Opt-in, 1 file at a time, NDJSON rate-limit safe)
  // ----------------------------
  app.post('/api/bible/ripple/scan', asyncRoute(async (req, res) => {
    const {
      mode = 'add',
      kind = 'characters',
      name = '',
      content = '',
      deletedId = '',
      deletedAliases = [],
      deletedLineRange = null
    } = req.body || {};
    const result = await scanBibleRippleCandidates({
      cwd,
      config: activeConfig,
      mode,
      kind,
      entityName: name,
      entityContent: content,
      deletedId,
      deletedAliases,
      deletedLineRange,
      vectorStore,
      embedder,
      reranker
    });
    res.json(result);
  }));

  app.post('/api/bible/ripple/propose', asyncRoute(async (req, res) => {
    const reqMode = String(req.body?.mode || 'add').toLowerCase();
    const isZeroTokenAtTag = reqMode === 'at_tag' || reqMode === 'okf_tag';
    if (!isZeroTokenAtTag && activeWorkflow) {
      res.status(409).json({ error: `Another workflow (${activeWorkflow.command}) is running. Wait or cancel it first.` });
      return;
    }
    if (!isZeroTokenAtTag && (!groqClient || typeof groqClient.jsonCompletion !== 'function')) {
      res.status(503).json({ error: 'LLM client is not configured.' });
      return;
    }

    const {
      mode = 'add',
      triggerKind = 'characters',
      triggerName = '',
      triggerContent = '',
      deletedId = '',
      deletedAliases = [],
      deletedLineRange = null,
      targetFilePath = '',
      matchedSections = [],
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
      const proposal = await proposeBibleFilePatches({
        cwd,
        config: activeConfig,
        groqClient,
        mode,
        triggerKind,
        triggerName,
        triggerContent,
        deletedId,
        deletedAliases,
        deletedLineRange,
        targetFilePath,
        matchedSections,
        signal: abortController.signal,
        onProgress: wantsNdjson ? (evt) => writeNdjson(evt) : null
      });
      if (wantsNdjson) {
        writeNdjson({ type: 'result', data: proposal });
        res.end();
      } else {
        res.json(proposal);
      }
    } catch (err) {
      if (wantsNdjson) {
        if (!res.writableEnded) {
          writeNdjson({
            type: err?.name === 'AbortError' ? 'cancelled' : 'error',
            error: err?.message || 'Failed to inspect target Story Bible file.'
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

  app.post('/api/bible/ripple/apply', asyncRoute(async (req, res) => {
    const {
      mode = 'add',
      targetFilePath = '',
      expectedMtimeMs = null,
      patches = [],
      selectedPatchIds = [],
      manualContent = null,
      excludedHeading = '',
      triggerKind = 'characters',
      triggerName = '',
      visitedKeys = []
    } = req.body || {};

    const result = await applyBibleRippleFile({
      cwd,
      config: activeConfig,
      mode,
      targetFilePath,
      expectedMtimeMs,
      patches,
      selectedPatchIds,
      manualContent,
      excludedHeading,
      triggerKind,
      triggerName,
      visitedKeys,
      vectorStore,
      embedder,
      performSync: async () => {
        await performSync('bible-ripple');
      }
    });

    if (result.changed) {
      await chapterWizard?.refreshMissingEntities?.();
      broadcast('workspace:filesChanged', { paths: [result.filePath], source: 'bible-ripple' });
      if (conversationMgr?.recordWorkflowEvent) {
        await conversationMgr.recordWorkflowEvent({
          workflow: 'bible_ripple',
          summary: `Applied ${result.applied.length} targeted update(s) to ${result.filePath}`,
          filePath: result.filePath
        }).catch(() => {});
      }
    }

    res.json(result);
  }));

  // ----------------------------
  // Chapter Creation / Planning / Prefetch Writing Wizard API
  // ----------------------------
  app.get('/api/wizard/state', (_req, res) => {
    res.json({ state: chapterWizard?.getState() || null });
  });

  app.post('/api/wizard/start', asyncRoute(async (req, res) => {
    if (activeWorkflow) {
      res.status(409).json({ error: `Another workflow (${activeWorkflow.command}) is running. Wait or cancel it first.` });
      return;
    }
    const { chapterNum, mode = 'new' } = req.body || {};
    const state = await chapterWizard.startWizard({ chapterNum, mode });
    res.json({ state });
  }));

  app.post('/api/wizard/foundation', asyncRoute(async (req, res) => {
    const state = await chapterWizard.submitFoundation(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/beat', asyncRoute(async (req, res) => {
    const state = await chapterWizard.submitBeatInput(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/finish-plan', asyncRoute(async (req, res) => {
    const state = await chapterWizard.finishChapterPlan(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/clarifications', asyncRoute(async (req, res) => {
    const state = await chapterWizard.submitClarifications(req.body || {});
    res.json({ state });
  }));

  app.put('/api/wizard/plan/foundation', (req, res) => {
    const state = chapterWizard.updateFoundationDraft(req.body || {});
    res.json({ state });
  });

  app.put('/api/wizard/plan/beat', (req, res) => {
    const state = chapterWizard.updateBeatPlanDraft(req.body || {});
    res.json({ state });
  });

  app.post('/api/wizard/plan/beat/retry', asyncRoute(async (req, res) => {
    const state = await chapterWizard.retryBeatPlan(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/plan/entity-resolved', asyncRoute(async (req, res) => {
    const state = await chapterWizard.resolveMissingEntity(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/plan/save', asyncRoute(async (_req, res) => {
    const result = await chapterWizard.savePlanOnly();
    res.json({ ...result, state: chapterWizard.getState() });
  }));

  app.post('/api/wizard/plan/approve', asyncRoute(async (_req, res) => {
    const state = await chapterWizard.approvePlanAndStartWriting();
    res.json({ state });
  }));

  app.post('/api/wizard/plan/approve-for-questions', asyncRoute(async (_req, res) => {
    const state = await chapterWizard.approvePlanForQuestions();
    res.json({ state });
  }));

  app.put('/api/wizard/write/draft', (req, res) => {
    const state = chapterWizard.updateBeatWriteDraft(req.body || {});
    res.json({ state });
  });

  app.post('/api/wizard/write/accept-all', asyncRoute(async (req, res) => {
    const state = await chapterWizard.acceptAllAndFinishChapter(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/write/regenerate-later', asyncRoute(async (req, res) => {
    const state = await chapterWizard.regenerateLaterBeats(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/write/accept', asyncRoute(async (req, res) => {
    const state = await chapterWizard.acceptBeat(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/write/retry', asyncRoute(async (req, res) => {
    const state = await chapterWizard.retryBeatWrite(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/write/regenerate-stale', asyncRoute(async (req, res) => {
    const state = await chapterWizard.regenerateStaleBeat(req.body || {});
    res.json({ state });
  }));

  app.post('/api/wizard/write/dismiss-stale', (req, res) => {
    const state = chapterWizard.dismissStaleFlag(req.body || {});
    res.json({ state });
  });

  app.post('/api/wizard/navigate', (req, res) => {
    const state = chapterWizard.setNavigation(req.body || {});
    res.json({ state });
  });

  app.post('/api/wizard/cooldown/skip', (_req, res) => {
    const skipped = chapterWizard.skipCooldown();
    res.json({ skipped, state: chapterWizard.getState() });
  });

  app.post('/api/wizard/close', asyncRoute(async (req, res) => {
    const result = await chapterWizard.closeWizard(req.body || {});
    res.json(result);
  }));

  // ----------------------------
  // Visual Memory Tab API (.condensed/ + .quillbot/memory-layout.json)
  // ----------------------------
  app.get('/api/memory', asyncRoute(async (_req, res) => {
    const data = await getMemoryGraphData(cwd);
    res.json(data);
  }));

  app.put('/api/memory/layout', asyncRoute(async (req, res) => {
    const layout = await saveMemoryLayout(cwd, req.body || {});
    res.json({ layout });
  }));

  app.put('/api/memory/beat', asyncRoute(async (req, res) => {
    const saved = await saveMemoryBeat(cwd, req.body || {});
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'memory' });
    performSync('memory-edit').catch(() => {});
    const data = await getMemoryGraphData(cwd);
    res.json({ saved, data });
  }));

  app.put('/api/memory/story-section', asyncRoute(async (req, res) => {
    const saved = await saveMemoryStorySection(cwd, req.body || {});
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'memory' });
    performSync('memory-edit').catch(() => {});
    const data = await getMemoryGraphData(cwd);
    res.json({ saved, data });
  }));

  app.put('/api/memory/raw', asyncRoute(async (req, res) => {
    const saved = await saveMemoryRawFile(cwd, req.body || {});
    broadcast('workspace:filesChanged', { paths: [saved.path], source: 'memory' });
    performSync('memory-edit').catch(() => {});
    const data = await getMemoryGraphData(cwd);
    res.json({ saved, data });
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
      const matched = targetBeat !== undefined && targetBeat !== null
        ? beats.find((b) => b.num === Number(targetBeat))
        : beats[0];
      if (!matched) {
        if (beats.length === 0) {
          res.status(400).json({ error: 'No beats found in plan.md to audit.' });
        } else {
          res.status(404).json({ error: `Beat ${targetBeat} not found in plan.md. Available beats: ${beats.map((b) => b.num).join(', ')}.` });
        }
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

    // Bind live retry/quota hooks for this active run
    if (groqClient) {
      groqClient.activeSignal = adapter.signal;
      groqClient.onRetryWait = async (targetWait, model, _reqWait, _attempt, _sig, reason, providerId) => {
        if (targetWait <= 0) return;
        const handler = adapter.createCooldownHandler({
          isPaid: getTierPolicy().isPaid,
          model,
          reason: reason || 'rate_limit_429',
          providerId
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
      } else if (lower === '/tier' || lower.startsWith('/tier ')) {
        const modeArg = trimmed.slice(5).trim().toLowerCase();
        if (!modeArg) {
          const policy = getTierPolicy();
          adapter.notify('info', `Tier Simulation is **${policy.mode}** (${policy.label}). Usage: \`/tier off|free|paid\``);
        } else if (!TIER_SIMULATION_MODES.includes(modeArg)) {
          adapter.notify('warn', `Invalid tier mode "${modeArg}". Use \`/tier off\`, \`/tier free\`, or \`/tier paid\`.`);
        } else {
          const saved = await validateAndSaveConfigUpdate(cwd, { tierSimulation: modeArg, skipProbe: true, allowNoKeys: true }, { hostKeys: groqClient?.hostKeys || null });
          activeConfig = saved.config;
          groqClient?.updateConfig?.(activeConfig);
          vectorStore?.updateConfig?.(activeConfig);
          if (conversationMgr) conversationMgr.config = activeConfig;
          performSync('tier-switch').catch(() => {});
          const bootstrap = await buildBootstrapPayload();
          broadcast('config:updated', { config: bootstrap.config, status: bootstrap });
          if (bootstrap.quota) broadcast('quota:updated', { quota: bootstrap.quota });
          adapter.notify('success', `Tier Simulation switched to **${modeArg}** (${getEffectiveTierPolicy(activeConfig).label}).`);
        }
      } else if (lower === '/cost' || lower === '/usage') {
        const summary = await usageLedger.getSummary(activeConfig, cwd);
        const fmt = (n) => `$${(Number(n) || 0).toFixed(4)}`;
        adapter.notify(
          'info',
          `**Estimated Usage Cost**\n- Session: **${fmt(summary.session.costUsd)}** (${summary.session.totalTokens.toLocaleString()} tok, ${summary.session.requests} req)\n- Today (${summary.todayKey}): **${fmt(summary.today.costUsd)}** (${summary.today.totalTokens.toLocaleString()} tok, ${summary.today.requests} req)\n- Project Total: **${fmt(summary.totals.costUsd)}** (${summary.totals.totalTokens.toLocaleString()} tok, ${summary.totals.requests} req)`
        );
      } else if (lower === '/status') {
        const st = await buildStatusPayload();
        adapter.emitMeta('status_snapshot', st);
        const todayCost = st.usage?.today?.costUsd ?? 0;
        adapter.notify(
          'info',
          `**${st.projectTitle}** — Active: Chapter ${st.activeChapter}, Beat ${st.activeBeat} | Tracked Files: ${st.trackedFilesCount} | LanceDB Chunks: ${st.lanceDbChunks} | Tier Sim: **${st.tierSimulation}** | Today Cost: **$${Number(todayCost).toFixed(4)}**`
        );
      } else if (lower === '/help') {
        adapter.notify(
          'info',
          'Available commands: `/write`, `/plan`, `/bible`, `/init`, `/export`, `/sync`, `/tier [off|free|paid]`, `/cost`, `/status`, `/config`, `/new`, `/load`, `/archive` — or ask any question directly to query all project files via Hybrid RAG.'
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
    updateConfig: (next) => {
      activeConfig = next;
      if (conversationMgr) conversationMgr.config = next;
      buildBootstrapPayload()
        .then((b) => broadcast('config:updated', { config: b.config, status: b }))
        .catch(() => {});
    },
    getConfig: () => activeConfig,
    close: async () => {
      for (const timer of tasteDebounceTimers.values()) {
        clearTimeout(timer);
      }
      tasteDebounceTimers.clear();
      for (const ctrl of activeBgControllers) {
        try { ctrl.abort(); } catch {}
      }
      activeBgControllers.clear();
      chapterWizard?.dispose?.();
      activeWorkflow?.adapter?.abort();
      if (activeWorkflow?.promise) {
        await Promise.race([
          activeWorkflow.promise.catch(() => {}),
          new Promise((r) => setTimeout(r, 1500))
        ]);
      }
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
