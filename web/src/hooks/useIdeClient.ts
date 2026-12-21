import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ArchivedSessionSummary,
  BootstrapState,
  ConversationSession,
  DependencyCheckStatus,
  DesktopState,
  InlineAssistRequest,
  InlineAssistResponse,
  LibraryProjectSummary,
  QuotaDashboard,
  WorkspaceTree
} from '../types/ide';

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
    requestInlineAssist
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
    requestInlineAssist
  ]);
}

export type { QuotaDashboard };
