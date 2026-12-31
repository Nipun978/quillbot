import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ArchivedSessionSummary,
  BibleEntityKind,
  BibleRippleApplyResult,
  BibleRippleCandidate,
  BibleRippleMode,
  BibleRipplePatch,
  BibleRippleProposal,
  BootstrapState,
  ButterflyResult,
  ChapterRefWarning,
  ChapterWizardState,
  IgnoredEntitiesState,
  StoryBibleGraphData,
  ConversationSession,
  CriticAuditResponse,
  DependencyCheckStatus,
  DesktopState,
  InlineAssistProgressEvent,
  InlineAssistRequest,
  InlineAssistResponse,
  LibraryProjectSummary,
  MemoryGraphData,
  MemoryLayout,
  ModelCatalogEntry,
  ProvidersApiResponse,
  QuotaDashboard,
  TagResolveResult,
  TagSuggestion,
  TierSimulationMode,
  UsageLedgerSummary,
  WorkspaceSearchResponse,
  WorkspaceTree
} from '../types/ide';

async function consumeNdjsonStream<T>(
  res: Response,
  onProgress?: (evt: any) => void,
  emptyMsg = 'Stream ended without a result.'
): Promise<T> {
  const reader = res.body?.getReader();
  if (!reader) return res.json();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: T | null = null;
  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let evt: any;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return;
    }
    onProgress?.(evt);
    if (evt.type === 'result' && evt.data !== undefined) {
      finalResult = evt.data as T;
    }
    if (evt.type === 'error') {
      throw new Error(evt.error || 'Stream error.');
    }
    if (evt.type === 'cancelled') {
      const err = new Error('Cancelled.');
      err.name = 'AbortError';
      throw err;
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      processLine(line);
    }
  }
  if (buffer.trim()) {
    processLine(buffer);
  }
  if (finalResult === null) {
    throw new Error(emptyMsg);
  }
  return finalResult;
}

export interface ServerWsMessage {
  event: string;
  data: Record<string, any>;
}

async function apiJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
    ...options
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  return body as T;
}

export function useIdeClient(onWsEvent: (msg: ServerWsMessage) => void) {
  const [wsConnected, setWsConnected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const handlerRef = useRef(onWsEvent);
  handlerRef.current = onWsEvent;

  useEffect(() => {
    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!disposed) setWsConnected(true);
      };
      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(evt.data);
          handlerRef.current?.(parsed);
        } catch {}
      };
      ws.onclose = () => {
        if (!disposed) {
          setWsConnected(false);
          reconnectTimer = setTimeout(connect, 1500);
        }
      };
      ws.onerror = () => {
        try { ws.close(); } catch {}
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { wsRef.current?.close(); } catch {}
    };
  }, []);

  const sendWs = useCallback((event: string, data: Record<string, unknown> = {}) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify({ event, data }));
    return true;
  }, []);

  const fetchBootstrap = useCallback(() => apiJson<BootstrapState>('/api/bootstrap'), []);
  const fetchTree = useCallback(() => apiJson<WorkspaceTree>('/api/tree'), []);
  const fetchStatus = useCallback(
    (quick = false) => apiJson<BootstrapState>(quick ? '/api/status?quick=1' : '/api/status'),
    []
  );
  const fetchApiKey = useCallback(() => apiJson<{ groqApiKey: string }>('/api/config/api-key'), []);

  const readFile = useCallback(
    (relPath: string) =>
      apiJson<{
        path: string;
        name: string;
        content: string;
        mtimeMs: number;
        wordCount: number;
        lineCount: number;
        fileKind?: 'plan' | 'chapter' | 'story-bible' | 'condensed' | 'markdown';
        beats?: any[];
        planHeader?: any;
      }>(`/api/file?path=${encodeURIComponent(relPath)}`),
    []
  );

  const saveFile = useCallback(
    (relPath: string, content: string, sync = true, reason: 'manual' | 'autosave' = 'manual') =>
      apiJson<{ path: string; wordCount: number; mtimeMs: number; backupPath: string | null }>('/api/file', {
        method: 'PUT',
        body: JSON.stringify({ path: relPath, content, sync, reason })
      }),
    []
  );

  const createEntry = useCallback(
    (relPath: string, type: 'file' | 'dir' = 'file', content = '') =>
      apiJson<{ path: string; type: string }>('/api/file', {
        method: 'POST',
        body: JSON.stringify({ path: relPath, type, content })
      }),
    []
  );

  const createChapter = useCallback(
    (chapterNum: number) =>
      apiJson<{ chapterNum: number; path: string }>('/api/file', {
        method: 'POST',
        body: JSON.stringify({ kind: 'chapter', chapterNum })
      }),
    []
  );

  const renameEntry = useCallback(
    (oldPath: string, newPath: string) =>
      apiJson<{ oldPath: string; newPath: string }>('/api/file/rename', {
        method: 'PATCH',
        body: JSON.stringify({ oldPath, newPath })
      }),
    []
  );

  const renameChapter = useCallback(
    (chapterNum: number, title: string) =>
      apiJson<{ chapterNum: number; title: string; changedPaths: string[] }>('/api/chapter/rename', {
        method: 'PATCH',
        body: JSON.stringify({ chapterNum, title })
      }),
    []
  );

  const deleteEntry = useCallback(
    (relPath: string) =>
      apiJson<{ deletedPath: string; backupPath: string | null }>(
        `/api/file?path=${encodeURIComponent(relPath)}`,
        { method: 'DELETE' }
      ),
    []
  );

  const uploadReference = useCallback(
    (filename: string, content: string) =>
      apiJson<{ path: string; syncResult: any }>('/api/references/upload', {
        method: 'POST',
        body: JSON.stringify({ filename, content })
      }),
    []
  );

  const triggerSync = useCallback(
    () => apiJson<{ result: any; status: BootstrapState }>('/api/sync', { method: 'POST' }),
    []
  );

  const probeGroqKey = useCallback(
    (apiKey: string, model?: string) =>
      apiJson<{
        valid: boolean;
        tier?: string;
        limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
        remaining?: { tpm: number; rpd: number };
        error?: string;
      }>('/api/onboarding/probe', {
        method: 'POST',
        body: JSON.stringify({ apiKey, model })
      }),
    []
  );

  const saveConfig = useCallback(
    (payload: Record<string, unknown>) =>
      apiJson<BootstrapState & { probeResult?: unknown }>('/api/onboarding/save', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const exportManuscript = useCallback(
    (arg: string) =>
      apiJson<{
        relativePath: string;
        fileName: string;
        content: string;
        totalWords: number;
        chaptersExported: number;
        chapterRange: string;
        chapters: Array<{ num: number; title: string; wordCount: number }>;
      }>('/api/export', {
        method: 'POST',
        body: JSON.stringify({ arg })
      }),
    []
  );

  const startNewSession = useCallback(
    () =>
      apiJson<{ current: ConversationSession; archived: ArchivedSessionSummary[] }>('/api/sessions/new', {
        method: 'POST'
      }),
    []
  );

  const archiveSession = useCallback(
    () =>
      apiJson<{ archivedOk: boolean; current: ConversationSession; archived: ArchivedSessionSummary[] }>(
        '/api/sessions/archive',
        { method: 'POST' }
      ),
    []
  );

  const loadSession = useCallback(
    (filename: string) =>
      apiJson<{ current: ConversationSession; archived: ArchivedSessionSummary[] }>('/api/sessions/load', {
        method: 'POST',
        body: JSON.stringify({ filename })
      }),
    []
  );

  // Desktop Workspace Library & Dependency Setup APIs
  const fetchDesktopState = useCallback(
    (checkDeps = false) =>
      apiJson<DesktopState>(checkDeps ? '/api/desktop/state?checkDeps=1' : '/api/desktop/state'),
    []
  );

  const fetchDesktopDependencies = useCallback(
    (opts?: { probeGroq?: boolean; ollamaUrl?: string; embeddingModel?: string }) => {
      const params = new URLSearchParams();
      if (opts?.probeGroq) params.set('probeGroq', '1');
      if (opts?.ollamaUrl) params.set('ollamaUrl', opts.ollamaUrl);
      if (opts?.embeddingModel) params.set('embeddingModel', opts.embeddingModel);
      const q = params.toString();
      return apiJson<DependencyCheckStatus>(`/api/desktop/dependencies${q ? `?${q}` : ''}`);
    },
    []
  );

  const probeDesktopGroqKey = useCallback(
    (apiKey: string, save = true) =>
      apiJson<{
        valid: boolean;
        tier?: string;
        limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
        error?: string;
      }>('/api/desktop/dependencies/probe-groq', {
        method: 'POST',
        body: JSON.stringify({ apiKey, save })
      }),
    []
  );

  const runDesktopDependencySetup = useCallback(
    (payload: {
      installOllama?: boolean;
      pullModel?: boolean;
      warmReranker?: boolean;
      ollamaUrl?: string;
      embeddingModel?: string;
      groqApiKey?: string;
      skipOllama?: boolean;
    }) =>
      apiJson<{
        ok: boolean;
        ready: boolean;
        dependencyStatus: DependencyCheckStatus;
        state: DesktopState;
      }>('/api/desktop/dependencies/setup', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const completeDesktopSetup = useCallback(
    (skippedOllama = false) =>
      apiJson<DesktopState>('/api/desktop/dependencies/complete', {
        method: 'POST',
        body: JSON.stringify({ skippedOllama })
      }),
    []
  );

  const pickWorkspaceLibrary = useCallback(
    (title?: string) =>
      apiJson<{
        canceled: boolean;
        libraryDir?: string;
        projects?: LibraryProjectSummary[];
        recentLibraries?: string[];
      }>('/api/desktop/library/pick', {
        method: 'POST',
        body: JSON.stringify({ title })
      }),
    []
  );

  const selectWorkspaceLibrary = useCallback(
    (libraryDir: string) =>
      apiJson<{
        libraryDir: string;
        projects: LibraryProjectSummary[];
        recentLibraries: string[];
      }>('/api/desktop/library/select', {
        method: 'POST',
        body: JSON.stringify({ libraryDir })
      }),
    []
  );

  const fetchLibraryProjects = useCallback(
    () => apiJson<{ libraryDir: string; projects: LibraryProjectSummary[] }>('/api/desktop/projects'),
    []
  );

  const createLibraryProject = useCallback(
    (payload: {
      libraryDir?: string;
      title: string;
      writingStyle?: string;
      reasoningEffort?: 'low' | 'medium' | 'high';
      synopsis?: string;
      autoLaunchInit?: boolean;
      openNow?: boolean;
    }) =>
      apiJson<{
        project: LibraryProjectSummary;
        opened: boolean;
        pendingInitSynopsis: string;
      }>('/api/desktop/projects/create', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const importLibraryProject = useCallback(
    (payload: { libraryDir?: string; sourceDir?: string; pickFolder?: boolean; copyIntoLibrary?: boolean }) =>
      apiJson<{ canceled: boolean; project?: LibraryProjectSummary }>('/api/desktop/projects/import', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const openLibraryProject = useCallback(
    (projectDir: string, libraryDir?: string) =>
      apiJson<{ ok: boolean; projectDir: string; pendingInitSynopsis: string }>('/api/desktop/projects/open', {
        method: 'POST',
        body: JSON.stringify({ projectDir, libraryDir })
      }),
    []
  );

  const closeLibraryProject = useCallback(
    () => apiJson<{ ok: boolean }>('/api/desktop/projects/close', { method: 'POST' }),
    []
  );

  const renameLibraryProject = useCallback(
    (id: string, title: string, libraryDir?: string) =>
      apiJson<{ project: LibraryProjectSummary }>(`/api/desktop/projects/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ title, libraryDir })
      }),
    []
  );

  const deleteLibraryProject = useCallback(
    (id: string, deleteFiles = false, libraryDir?: string) => {
      const params = new URLSearchParams();
      if (deleteFiles) params.set('deleteFiles', '1');
      if (libraryDir) params.set('libraryDir', libraryDir);
      return apiJson<{ removedId: string; deletedFiles: boolean }>(
        `/api/desktop/projects/${encodeURIComponent(id)}?${params.toString()}`,
        { method: 'DELETE' }
      );
    },
    []
  );

  const revealPathInExplorer = useCallback(
    (path: string) =>
      apiJson<{ ok: boolean }>('/api/desktop/reveal', {
        method: 'POST',
        body: JSON.stringify({ path })
      }),
    []
  );

  const saveGlobalDefaults = useCallback(
    (payload: Record<string, unknown>) =>
      apiJson<{ ok: boolean; hasGroqApiKey: boolean; apiTier: string }>('/api/desktop/global-config', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const requestInlineAssist = useCallback(
    (payload: InlineAssistRequest) =>
      apiJson<InlineAssistResponse>('/api/editor/assist', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const runInlineAssistStream = useCallback(
    async (
      payload: InlineAssistRequest,
      onProgress: (evt: InlineAssistProgressEvent) => void,
      signal?: AbortSignal
    ): Promise<InlineAssistResponse> => {
      const res = await fetch('/api/editor/assist', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson'
        },
        body: JSON.stringify({ ...payload, stream: true }),
        signal
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      return consumeNdjsonStream<InlineAssistResponse>(res, onProgress, 'Stream ended without a proposal.');
    },
    []
  );

  const runEditorCritic = useCallback(
    (payload: { path: string; beatNum?: number; content?: string }) =>
      apiJson<CriticAuditResponse>('/api/editor/critic', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const runButterflyCheckStream = useCallback(
    async (
      payload: { chapterNum: number; beatNum: number; fileType?: 'chapter' | 'plan'; beforeContent?: string; afterContent?: string },
      onProgress?: (evt: { type: string; message?: string; remaining?: number; total?: number }) => void,
      signal?: AbortSignal
    ): Promise<ButterflyResult> => {
      const res = await fetch('/api/butterfly/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ ...payload, stream: true }),
        signal
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      return consumeNdjsonStream<ButterflyResult>(res, onProgress, 'Butterfly check ended without results.');
    },
    []
  );

  const fetchProviders = useCallback(
    () => apiJson<ProvidersApiResponse>('/api/llm/providers'),
    []
  );

  const probeProvider = useCallback(
    (payload: { providerId: string; apiKey?: string; baseUrl?: string; model?: string }) =>
      apiJson<{
        valid: boolean;
        providerId?: string;
        tier?: string;
        models?: ModelCatalogEntry[];
        limits?: { tpm: number | null; rpd: number | null };
        error?: string;
      }>('/api/llm/probe', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const fetchProviderModels = useCallback(
    (providerId: string, refresh = false) =>
      apiJson<{ providerId: string; liveListed: boolean; error: string | null; models: ModelCatalogEntry[] }>(
        `/api/llm/models?providerId=${encodeURIComponent(providerId)}${refresh ? '&refresh=1' : ''}`
      ),
    []
  );

  const refreshPricingCatalog = useCallback(
    () =>
      apiJson<{ refreshed: boolean; count: number; fetchedAt: number; sources: string[]; errors?: string[] }>(
        '/api/llm/pricing/refresh',
        { method: 'POST' }
      ),
    []
  );

  const fetchUsageLedger = useCallback(
    () => apiJson<UsageLedgerSummary>('/api/usage'),
    []
  );

  const resetSessionUsage = useCallback(
    () => apiJson<UsageLedgerSummary>('/api/usage/reset-session', { method: 'POST' }),
    []
  );

  const setTierSimulation = useCallback(
    (mode: TierSimulationMode) =>
      apiJson<BootstrapState>('/api/config/tier-simulation', {
        method: 'POST',
        body: JSON.stringify({ mode })
      }),
    []
  );

  const fetchDesktopProviders = useCallback(
    () => apiJson<ProvidersApiResponse>('/api/desktop/llm/providers'),
    []
  );

  const probeDesktopProvider = useCallback(
    (payload: { providerId: string; apiKey?: string; baseUrl?: string; model?: string }) =>
      apiJson<{
        valid: boolean;
        providerId?: string;
        tier?: string;
        models?: ModelCatalogEntry[];
        limits?: { tpm: number | null; rpd: number | null };
        error?: string;
      }>('/api/desktop/llm/probe', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const fetchDesktopProviderModels = useCallback(
    (providerId: string, refresh = false) =>
      apiJson<{ providerId: string; liveListed: boolean; error: string | null; models: ModelCatalogEntry[] }>(
        `/api/desktop/llm/models?providerId=${encodeURIComponent(providerId)}${refresh ? '&refresh=1' : ''}`
      ),
    []
  );

  const refreshDesktopPricing = useCallback(
    () =>
      apiJson<{ refreshed: boolean; count: number; fetchedAt: number; sources: string[]; errors?: string[] }>(
        '/api/desktop/llm/pricing/refresh',
        { method: 'POST' }
      ),
    []
  );

  const fetchDesktopUsage = useCallback(
    () => apiJson<UsageLedgerSummary>('/api/desktop/usage'),
    []
  );

  const setDesktopTierSimulation = useCallback(
    (mode: TierSimulationMode) =>
      apiJson<{ ok: boolean; tierSimulation: TierSimulationMode }>('/api/desktop/llm/tier-simulation', {
        method: 'POST',
        body: JSON.stringify({ mode })
      }),
    []
  );

  const saveButterflyReport = useCallback(
    (payload: ButterflyResult) =>
      apiJson<{ relativePath: string; fileName: string; markdown: string }>('/api/butterfly/report', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const learnTaste = useCallback(
    (payload: {
      path?: string;
      scope?: 'writing' | 'planning';
      changeKind?: string;
      beforeContent?: string;
      afterContent?: string;
      feedbackText?: string;
      contextLabel?: string;
    }) =>
      apiJson<any>('/api/taste/learn', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const updateTasteEntry = useCallback(
    (payload: {
      lessonId: string;
      scope: 'writing' | 'planning';
      intent: string;
      tasteLesson: string;
      exactChanges?: Array<{ category: string; before: string; after: string }>;
    }) =>
      apiJson<any>('/api/taste/entry', {
        method: 'PATCH',
        body: JSON.stringify(payload)
      }),
    []
  );

  const undoTasteLesson = useCallback(
    (lessonId?: string) =>
      apiJson<any>('/api/taste/undo', {
        method: 'POST',
        body: JSON.stringify({ lessonId })
      }),
    []
  );

  // Story Bible Entity API (Characters & Locations)
  const fetchBibleEntity = useCallback(
    (kind: BibleEntityKind, name: string) =>
      apiJson<{
        kind: BibleEntityKind;
        filePath: string;
        id: string;
        name: string;
        content: string;
        wordCount: number;
        headingLevel: number;
        mtimeMs: number;
      }>(`/api/bible/entity?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(name)}`),
    []
  );

  const generateBibleEntity = useCallback(
    (payload: {
      kind: BibleEntityKind;
      name: string;
      role?: string;
      description?: string;
      feedback?: string;
      previousDraft?: string;
    }) =>
      apiJson<{ kind: BibleEntityKind; filePath: string; name: string; draft: string }>('/api/bible/entity/generate', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const saveBibleEntity = useCallback(
    (payload: { kind: BibleEntityKind; originalName?: string; content: string }) =>
      apiJson<{ kind: BibleEntityKind; filePath: string; name: string; content: string; wordCount: number; mtimeMs: number }>(
        '/api/bible/entity',
        {
          method: 'PUT',
          body: JSON.stringify(payload)
        }
      ),
    []
  );

  const deleteBibleEntity = useCallback(
    (kind: BibleEntityKind, name: string) =>
      apiJson<{
        kind: BibleEntityKind;
        filePath: string;
        deletedName: string;
        deletedId?: string;
        deletedAliases?: string[];
        deletedLineRange?: { startLine: number; endLine: number } | null;
        deletedContent?: string;
        backupPath: string | null;
      }>(
        `/api/bible/entity?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(name)}`,
        { method: 'DELETE' }
      ),
    []
  );

  const fetchIgnoredEntities = useCallback(
    () => apiJson<{ ignored: IgnoredEntitiesState }>('/api/bible/ignored'),
    []
  );

  const addIgnoredEntity = useCallback(
    (kind: BibleEntityKind, name: string) =>
      apiJson<{ ignored: IgnoredEntitiesState }>('/api/bible/ignored', {
        method: 'POST',
        body: JSON.stringify({ kind, name })
      }),
    []
  );

  const removeIgnoredEntity = useCallback(
    (kind: BibleEntityKind, name: string) =>
      apiJson<{ ignored: IgnoredEntitiesState }>(
        `/api/bible/ignored?kind=${encodeURIComponent(kind)}&name=${encodeURIComponent(name)}`,
        { method: 'DELETE' }
      ),
    []
  );

  const scanBibleRipple = useCallback(
    (payload: {
      mode?: BibleRippleMode;
      kind: BibleEntityKind;
      name: string;
      content: string;
      deletedId?: string;
      deletedAliases?: string[];
      deletedLineRange?: { startLine: number; endLine: number } | null;
    }) =>
      apiJson<{
        mode: BibleRippleMode;
        trigger: { kind: BibleEntityKind; name: string; filePath: string };
        candidates: BibleRippleCandidate[];
        chapterWarnings?: ChapterRefWarning[];
      }>(
        '/api/bible/ripple/scan',
        {
          method: 'POST',
          body: JSON.stringify(payload)
        }
      ),
    []
  );

  const proposeBibleRippleStream = useCallback(
    async (
      payload: {
        mode?: BibleRippleMode;
        triggerKind: BibleEntityKind;
        triggerName: string;
        triggerContent: string;
        deletedId?: string;
        deletedAliases?: string[];
        deletedLineRange?: { startLine: number; endLine: number } | null;
        targetFilePath: string;
        matchedSections?: string[];
      },
      onProgress?: (evt: { type: string; message?: string; remaining?: number; total?: number; reason?: string }) => void,
      signal?: AbortSignal
    ): Promise<BibleRippleProposal> => {
      const res = await fetch('/api/bible/ripple/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ ...payload, stream: true }),
        signal
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      return consumeNdjsonStream<BibleRippleProposal>(res, onProgress, 'Ripple inspection ended without results.');
    },
    []
  );

  const applyBibleRipple = useCallback(
    (payload: {
      mode?: BibleRippleMode;
      targetFilePath: string;
      expectedMtimeMs?: number | null;
      patches: BibleRipplePatch[];
      selectedPatchIds: string[];
      manualContent?: string | null;
      excludedHeading?: string;
      triggerKind: BibleEntityKind;
      triggerName: string;
      visitedKeys: string[];
    }) =>
      apiJson<BibleRippleApplyResult>('/api/bible/ripple/apply', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const fetchBibleGraph = useCallback(
    () => apiJson<StoryBibleGraphData>('/api/bible/graph'),
    []
  );

  const saveBibleGraphLayout = useCallback(
    (layout: { nodes: Record<string, { x: number; y: number }> }) =>
      apiJson<{ layout: { nodes: Record<string, { x: number; y: number }> } }>('/api/bible/graph/layout', {
        method: 'PUT',
        body: JSON.stringify(layout)
      }),
    []
  );

  const manageBibleGraphLink = useCallback(
    (payload: {
      sourceFilePath: string;
      sourceHeading: string;
      targetName: string;
      relation: string;
      previousRelation?: string;
      mode: 'add' | 'remove' | 'update';
      apply: boolean;
    }) =>
      apiJson<{
        filePath?: string;
        mtimeMs?: number;
        patch?: BibleRipplePatch;
        originalContent?: string;
        applied?: BibleRippleApplyResult;
        graph?: StoryBibleGraphData;
      }>('/api/bible/graph/link', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const fetchTagSuggestions = useCallback(
    (params: { q: string; mode: 'at' | 'hash'; file?: string; targetFile?: string }) => {
      const qs = new URLSearchParams({
        q: params.q,
        mode: params.mode,
        ...(params.file ? { file: params.file } : {}),
        ...(params.targetFile ? { targetFile: params.targetFile } : {})
      });
      return apiJson<{ mode: 'at' | 'hash'; items: TagSuggestion[] }>(`/api/tags/suggest?${qs.toString()}`);
    },
    []
  );

  const resolveTag = useCallback(
    (tag: string, currentFilePath = '') =>
      apiJson<TagResolveResult>('/api/tags/resolve', {
        method: 'POST',
        body: JSON.stringify({ tag, currentFilePath })
      }),
    []
  );

  const resolveWizardMissingEntity = useCallback(
    (payload: { kind: BibleEntityKind; name: string; resolution: 'added' | 'dismissed' }) =>
      apiJson<{ state: ChapterWizardState | null }>('/api/wizard/plan/entity-resolved', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  // Chapter Creation / Planning / Prefetch Writing Wizard API
  const fetchWizardState = useCallback(
    () => apiJson<{ state: ChapterWizardState | null }>('/api/wizard/state'),
    []
  );

  const startWizard = useCallback(
    (chapterNum: number, mode: 'new' | 'resume' = 'new') =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/start', {
        method: 'POST',
        body: JSON.stringify({ chapterNum, mode })
      }),
    []
  );

  const submitWizardFoundation = useCallback(
    (payload: { title: string; events: string; notes: string; advance?: boolean }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/foundation', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const submitWizardBeat = useCallback(
    (payload: { beatNum: number; events: string; notes: string; advance?: boolean }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/beat', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const finishWizardPlan = useCallback(
    (payload: { currentBeatNum?: number | null; events?: string; notes?: string }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/finish-plan', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const submitWizardClarifications = useCallback(
    (payload: { items?: Array<{ id: string; answer: string }>; skipAll?: boolean }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/clarifications', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const updateWizardFoundationDraft = useCallback(
    (payload: { title?: string; content?: string }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/plan/foundation', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const updateWizardBeatPlanDraft = useCallback(
    (payload: { beatNum: number; content: string }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/plan/beat', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const retryWizardBeatPlan = useCallback(
    (payload: { beatNum: number; feedback?: string; fixCriticIndices?: number[] }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/plan/beat/retry', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const saveWizardPlanOnly = useCallback(
    () =>
      apiJson<{ planPath: string; beatCount: number; state: ChapterWizardState }>('/api/wizard/plan/save', {
        method: 'POST'
      }),
    []
  );

  const approveWizardPlan = useCallback(
    () => apiJson<{ state: ChapterWizardState }>('/api/wizard/plan/approve', { method: 'POST' }),
    []
  );

  const approveWizardPlanForQuestions = useCallback(
    () => apiJson<{ state: ChapterWizardState }>('/api/wizard/plan/approve-for-questions', { method: 'POST' }),
    []
  );

  const updateWizardBeatWriteDraft = useCallback(
    (payload: { beatNum: number; content: string }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/draft', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const acceptAllWizardBeats = useCallback(
    (drafts: Record<number, string> = {}) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/accept-all', {
        method: 'POST',
        body: JSON.stringify({ drafts })
      }),
    []
  );

  const regenerateLaterWizardBeats = useCallback(
    (fromBeatNum?: number) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/regenerate-later', {
        method: 'POST',
        body: JSON.stringify({ fromBeatNum })
      }),
    []
  );

  const acceptWizardBeat = useCallback(
    (payload: { beatNum: number; content: string }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/accept', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const retryWizardBeatWrite = useCallback(
    (payload: { beatNum: number; feedback?: string; fixCriticIndices?: number[] }) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/retry', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const regenerateStaleWizardBeat = useCallback(
    (beatNum: number) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/regenerate-stale', {
        method: 'POST',
        body: JSON.stringify({ beatNum })
      }),
    []
  );

  const dismissStaleWizardBeat = useCallback(
    (beatNum: number) =>
      apiJson<{ state: ChapterWizardState }>('/api/wizard/write/dismiss-stale', {
        method: 'POST',
        body: JSON.stringify({ beatNum })
      }),
    []
  );

  const navigateWizard = useCallback(
    (payload: { inputPage?: number; activeWriteBeatNum?: number; minimized?: boolean }) =>
      apiJson<{ state: ChapterWizardState | null }>('/api/wizard/navigate', {
        method: 'POST',
        body: JSON.stringify(payload)
      }),
    []
  );

  const skipWizardCooldown = useCallback(
    () => apiJson<{ skipped: boolean; state: ChapterWizardState | null }>('/api/wizard/cooldown/skip', { method: 'POST' }),
    []
  );

  const closeWizard = useCallback(
    (cancelPending = false, deleteUnsavedDraftFolder = false) =>
      apiJson<{ closed: boolean; deletedFolder?: boolean; state: ChapterWizardState | null }>('/api/wizard/close', {
        method: 'POST',
        body: JSON.stringify({ cancelPending, deleteUnsavedDraftFolder })
      }),
    []
  );

  // Visual Memory Tab API
  const fetchMemoryGraph = useCallback(
    () => apiJson<MemoryGraphData>('/api/memory'),
    []
  );

  const saveMemoryLayout = useCallback(
    (layout: MemoryLayout) =>
      apiJson<{ layout: MemoryLayout }>('/api/memory/layout', {
        method: 'PUT',
        body: JSON.stringify(layout)
      }),
    []
  );

  const saveMemoryBeat = useCallback(
    (payload: {
      chapterNum: number;
      beatNum: number;
      title?: string;
      facts?: string;
      dialogue?: string;
      sensory?: string;
      endState?: string;
    }) =>
      apiJson<{ saved: { path: string }; data: MemoryGraphData }>('/api/memory/beat', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const saveMemoryStorySection = useCallback(
    (payload: { sectionId?: string; title?: string; facts?: string; endState?: string }) =>
      apiJson<{ saved: { path: string }; data: MemoryGraphData }>('/api/memory/story-section', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const saveMemoryRawFile = useCallback(
    (payload: { target: 'story-so-far' | 'chapter'; chapterNum?: number | null; content: string }) =>
      apiJson<{ saved: { path: string }; data: MemoryGraphData }>('/api/memory/raw', {
        method: 'PUT',
        body: JSON.stringify(payload)
      }),
    []
  );

  const searchWorkspace = useCallback(
    (params: {
      q: string;
      mode?: 'all' | 'content' | 'rag';
      includeArchives?: boolean;
      smartRewrite?: boolean;
      signal?: AbortSignal;
    }) => {
      const qs = new URLSearchParams({
        q: params.q,
        mode: params.mode || 'all',
        includeArchives: params.includeArchives ? '1' : '0',
        smartRewrite: params.smartRewrite ? '1' : '0'
      });
      return apiJson<WorkspaceSearchResponse>(`/api/search?${qs.toString()}`, {
        signal: params.signal
      });
    },
    []
  );

  return useMemo(() => ({
    wsConnected,
    sendWs,
    fetchBootstrap,
    fetchTree,
    fetchStatus,
    fetchApiKey,
    readFile,
    saveFile,
    createEntry,
    createChapter,
    renameEntry,
    renameChapter,
    deleteEntry,
    uploadReference,
    triggerSync,
    probeGroqKey,
    saveConfig,
    exportManuscript,
    startNewSession,
    archiveSession,
    loadSession,
    fetchDesktopState,
    fetchDesktopDependencies,
    probeDesktopGroqKey,
    runDesktopDependencySetup,
    completeDesktopSetup,
    pickWorkspaceLibrary,
    selectWorkspaceLibrary,
    fetchLibraryProjects,
    createLibraryProject,
    importLibraryProject,
    openLibraryProject,
    closeLibraryProject,
    renameLibraryProject,
    deleteLibraryProject,
    revealPathInExplorer,
    saveGlobalDefaults,
    requestInlineAssist,
    runInlineAssistStream,
    runEditorCritic,
    runButterflyCheckStream,
    saveButterflyReport,
    fetchProviders,
    probeProvider,
    fetchProviderModels,
    refreshPricingCatalog,
    fetchUsageLedger,
    resetSessionUsage,
    setTierSimulation,
    fetchDesktopProviders,
    probeDesktopProvider,
    fetchDesktopProviderModels,
    refreshDesktopPricing,
    fetchDesktopUsage,
    setDesktopTierSimulation,
    learnTaste,
    updateTasteEntry,
    undoTasteLesson,
    fetchBibleEntity,
    generateBibleEntity,
    saveBibleEntity,
    deleteBibleEntity,
    fetchIgnoredEntities,
    addIgnoredEntity,
    removeIgnoredEntity,
    scanBibleRipple,
    proposeBibleRippleStream,
    applyBibleRipple,
    fetchBibleGraph,
    saveBibleGraphLayout,
    manageBibleGraphLink,
    fetchTagSuggestions,
    resolveTag,
    resolveWizardMissingEntity,
    fetchWizardState,
    startWizard,
    submitWizardFoundation,
    submitWizardBeat,
    finishWizardPlan,
    submitWizardClarifications,
    updateWizardFoundationDraft,
    updateWizardBeatPlanDraft,
    retryWizardBeatPlan,
    saveWizardPlanOnly,
    approveWizardPlan,
    approveWizardPlanForQuestions,
    updateWizardBeatWriteDraft,
    acceptAllWizardBeats,
    regenerateLaterWizardBeats,
    acceptWizardBeat,
    retryWizardBeatWrite,
    regenerateStaleWizardBeat,
    dismissStaleWizardBeat,
    navigateWizard,
    skipWizardCooldown,
    closeWizard,
    fetchMemoryGraph,
    saveMemoryLayout,
    saveMemoryBeat,
    saveMemoryStorySection,
    saveMemoryRawFile,
    searchWorkspace
  }), [
    wsConnected,
    sendWs,
    fetchBootstrap,
    fetchTree,
    fetchStatus,
    fetchApiKey,
    readFile,
    saveFile,
    createEntry,
    createChapter,
    renameEntry,
    renameChapter,
    deleteEntry,
    uploadReference,
    triggerSync,
    probeGroqKey,
    saveConfig,
    exportManuscript,
    startNewSession,
    archiveSession,
    loadSession,
    fetchDesktopState,
    fetchDesktopDependencies,
    probeDesktopGroqKey,
    runDesktopDependencySetup,
    completeDesktopSetup,
    pickWorkspaceLibrary,
    selectWorkspaceLibrary,
    fetchLibraryProjects,
    createLibraryProject,
    importLibraryProject,
    openLibraryProject,
    closeLibraryProject,
    renameLibraryProject,
    deleteLibraryProject,
    revealPathInExplorer,
    saveGlobalDefaults,
    requestInlineAssist,
    runInlineAssistStream,
    runEditorCritic,
    runButterflyCheckStream,
    saveButterflyReport,
    learnTaste,
    updateTasteEntry,
    undoTasteLesson,
    fetchBibleEntity,
    generateBibleEntity,
    saveBibleEntity,
    deleteBibleEntity,
    fetchIgnoredEntities,
    addIgnoredEntity,
    removeIgnoredEntity,
    scanBibleRipple,
    proposeBibleRippleStream,
    applyBibleRipple,
    fetchBibleGraph,
    saveBibleGraphLayout,
    manageBibleGraphLink,
    fetchTagSuggestions,
    resolveTag,
    resolveWizardMissingEntity,
    fetchWizardState,
    startWizard,
    submitWizardFoundation,
    submitWizardBeat,
    finishWizardPlan,
    submitWizardClarifications,
    updateWizardFoundationDraft,
    updateWizardBeatPlanDraft,
    retryWizardBeatPlan,
    saveWizardPlanOnly,
    approveWizardPlan,
    approveWizardPlanForQuestions,
    updateWizardBeatWriteDraft,
    acceptAllWizardBeats,
    regenerateLaterWizardBeats,
    acceptWizardBeat,
    retryWizardBeatWrite,
    regenerateStaleWizardBeat,
    dismissStaleWizardBeat,
    navigateWizard,
    skipWizardCooldown,
    closeWizard,
    fetchMemoryGraph,
    saveMemoryLayout,
    saveMemoryBeat,
    saveMemoryStorySection,
    saveMemoryRawFile,
    searchWorkspace,
    fetchProviders,
    probeProvider,
    fetchProviderModels,
    refreshPricingCatalog,
    fetchUsageLedger,
    resetSessionUsage,
    setTierSimulation
  ]);
}

export type { QuotaDashboard };
