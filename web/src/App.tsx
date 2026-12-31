import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import {
  normalizeThemeMode,
  type AgentPlanState,
  type BibleEntityKind,
  type BibleRippleMode,
  type BootstrapState,
  type ButterflyIssue,
  type ButterflyResult,
  type ChapterWizardState,
  type ChatTimelineEntry,
  type ConversationSession,
  type ConversationTurn,
  type CooldownState,
  type DesktopSetupProgress,
  type DesktopState,
  type DocumentEditRequestData,
  type EditorContextSelection,
  type EditorViewMode,
  type InlineAssistMode,
  type OpenTab,
  type PromptRequestData,
  type ReviewRequestData,
  type TasteLessonNotice,
  type TasteSuggestion,
  type ThemeMode,
  type WorkspaceTree
} from './types/ide';
import { useIdeClient, type ServerWsMessage } from './hooks/useIdeClient';
import { TopBar } from './components/layout/TopBar';
import { StatusBar } from './components/layout/StatusBar';
import { FileExplorer } from './components/sidebar/FileExplorer';
import { EditorPane, isMarkdownFilePath } from './components/editor/EditorPane';
import { ChatSidebar } from './components/chat/ChatSidebar';
import { ButterflyCard } from './components/chat/ButterflyCard';
import { OnboardingModal } from './components/modals/OnboardingModal';
import { ControlCenterModal } from './components/modals/ControlCenterModal';
import { ExportModal } from './components/modals/ExportModal';
import { QuickOpenModal } from './components/modals/QuickOpenModal';
import { TasteToast } from './components/modals/TasteToast';
import { BibleEntryCreateModal } from './components/modals/BibleEntryCreateModal';
import { BibleRippleModal } from './components/modals/BibleRippleModal';
import { TagNavigationProvider } from './contexts/TagNavigationContext';
import { ChapterWizardModal } from './components/modals/ChapterWizardModal';
import { LibraryHubView } from './components/desktop/LibraryHubView';

function makeId(prefix = 'id'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function countWords(text = ''): number {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function turnsToTimeline(turns: ConversationTurn[] = []): ChatTimelineEntry[] {
  return turns
    .filter((t) => t.role === 'user' || t.role === 'assistant')
    .map((t, idx) => ({
      id: `hist-${idx}-${t.timestamp || ''}`,
      kind: t.role === 'user' ? 'user' : 'assistant',
      content: t.content,
      timestamp: t.timestamp || new Date().toISOString()
    }));
}

function sessionToTimeline(session: ConversationSession | null | undefined): ChatTimelineEntry[] {
  if (!session) return [];
  if (Array.isArray(session.timeline) && session.timeline.length > 0) {
    return session.timeline.map((item) => ({
      ...item,
      isStreaming: false
    }));
  }
  return turnsToTimeline(session.turns || []);
}

export default function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [tree, setTree] = useState<WorkspaceTree | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [theme, setTheme] = useState<ThemeMode>(() =>
    normalizeThemeMode(localStorage.getItem('quillbot.theme'))
  );
  const [autosaveEnabled, setAutosaveEnabled] = useState<boolean>(
    () => localStorage.getItem('quillbot.autosave') === 'true'
  );

  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [selection, setSelection] = useState<EditorContextSelection | null>(null);
  const [pendingJumpBeat, setPendingJumpBeat] = useState<{ path: string; beatNum?: number; line?: number } | null>(null);

  const [timeline, setTimeline] = useState<ChatTimelineEntry[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [runningCommand, setRunningCommand] = useState<string | null>(null);
  const [spinnerText, setSpinnerText] = useState<string | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PromptRequestData | null>(null);
  const [pendingReview, setPendingReview] = useState<ReviewRequestData | null>(null);
  const [editedDraftOverride, setEditedDraftOverride] = useState<string | undefined>(undefined);
  const [cooldown, setCooldown] = useState<CooldownState | null>(null);
  const [waitingDocTitle, setWaitingDocTitle] = useState<string | null>(null);

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showExport, setShowExport] = useState(false);
  const [exportInitialChapter, setExportInitialChapter] = useState<number | null>(null);
  const [showQuickOpen, setShowQuickOpen] = useState(false);

  // Author Taste Toast & Butterfly Engine UI State
  const [tasteSuggestion, setTasteSuggestion] = useState<TasteSuggestion | null>(null);
  const [tasteLesson, setTasteLesson] = useState<TasteLessonNotice | null>(null);
  const [tasteLoading, setTasteLoading] = useState(false);
  const [butterflySuggest, setButterflySuggest] = useState<{
    chapterNum: number;
    beatNum: number;
    fileType: 'chapter' | 'plan';
    beforeContent?: string;
    afterContent?: string;
  } | null>(null);
  const [butterflyResult, setButterflyResult] = useState<ButterflyResult | null>(null);
  const [butterflyStatus, setButterflyStatus] = useState<string | null>(null);
  const [butterflyDismissed, setButterflyDismissed] = useState<Set<string>>(new Set());
  const [butterflyResolved, setButterflyResolved] = useState<Set<string>>(new Set());

  // Desktop Shell State (Setup Wizard & Workspace Library Hub)
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [desktopScreen, setDesktopScreen] = useState<'loading' | 'setup' | 'library' | 'ide'>('loading');
  const [setupRevisit, setSetupRevisit] = useState(false);
  const [setupProgress, setSetupProgress] = useState<DesktopSetupProgress | null>(null);
  const [desktopOllamaStatus, setDesktopOllamaStatus] = useState<{
    ok: boolean;
    checking: boolean;
    phase?: string;
    message?: string;
  } | null>(null);
  const [pendingInitSynopsis, setPendingInitSynopsis] = useState<string>('');
  const [wizardState, setWizardState] = useState<ChapterWizardState | null>(null);
  const [createBibleEntityKind, setCreateBibleEntityKind] = useState<BibleEntityKind | null>(null);
  const [createBibleEntityPrefill, setCreateBibleEntityPrefill] = useState<{
    name?: string;
    role?: string;
    description?: string;
    source?: 'explorer' | 'wizard' | 'ripple';
    depth?: number;
    visitedKeys?: string[];
  } | null>(null);
  const [rippleSession, setRippleSession] = useState<{
    mode: BibleRippleMode;
    trigger: {
      kind: BibleEntityKind;
      name: string;
      filePath: string;
      content: string;
      deletedId?: string;
      deletedAliases?: string[];
      deletedLineRange?: { startLine: number; endLine: number } | null;
    };
    depth: number;
    visitedKeys: string[];
    fromWizard?: boolean;
  } | null>(null);
  const [pendingJumpLine, setPendingJumpLine] = useState<{ path: string; line: number } | null>(null);

  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string | null>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const activeSessionIdRef = useRef<string | null>(null);
  const streamEntryMapRef = useRef<Map<string, string>>(new Map());
  const lastAssistantEntryIdRef = useRef<string | null>(null);
  const pendingCitationsRef = useRef<{ citedFiles: string[]; improvisedQuery?: string } | null>(null);
  const onboardingCheckedRef = useRef(false);
  const syncRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wsHandlerRef = useRef<(msg: ServerWsMessage) => void>(() => {});
  const client = useIdeClient(
    useCallback((msg: ServerWsMessage) => {
      wsHandlerRef.current(msg);
    }, [])
  );

  // Sync theme & autosave persistence
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('quillbot.theme', theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem('quillbot.autosave', autosaveEnabled ? 'true' : 'false');
  }, [autosaveEnabled]);

  const appendTimeline = useCallback((entry: Omit<ChatTimelineEntry, 'id' | 'timestamp'> & { id?: string }) => {
    const id = entry.id || makeId(entry.kind);
    const full: ChatTimelineEntry = {
      ...entry,
      id,
      timestamp: new Date().toISOString()
    };
    if (entry.kind === 'assistant' || entry.kind === 'stream') {
      lastAssistantEntryIdRef.current = id;
    }
    setTimeline((prev) => [...prev, full]);
    return id;
  }, []);

  const refreshTreeAndStatus = useCallback(async () => {
    try {
      const [nextTree, nextStatus] = await Promise.all([
        client.fetchTree(),
        client.fetchStatus()
      ]);
      setTree(nextTree);
      setBootstrap((prev) => (prev ? { ...prev, ...nextStatus } : prev));
    } catch {}
  }, [client]);

  const refreshStatusOnly = useCallback(async () => {
    try {
      const nextStatus = await client.fetchStatus(true);
      setBootstrap((prev) => (prev ? { ...prev, ...nextStatus } : prev));
    } catch {}
  }, [client]);

  const syncOpenTabsWithDisk = useCallback(
    async (changedPaths: string[] = []) => {
      const openRegularTabs = tabsRef.current.filter(
        (t) => !t.specialKind && !t.bibleEntity && t.tabKind !== 'memory' && t.tabKind !== 'bible-directory' && t.tabKind !== 'bible-graph'
      );
      const targets =
        changedPaths.length > 0
          ? openRegularTabs.filter((t) => changedPaths.includes(t.path))
          : openRegularTabs;

      if (targets.length === 0) return;

      for (const tab of targets) {
        try {
          const fresh = await client.readFile(tab.path);
          setTabs((prev) =>
            prev.map((curr) => {
              if (curr.id !== tab.id) return curr;
              if (fresh.content === curr.savedContent) return curr;
              const isDirty = curr.content !== curr.savedContent;
              if (!isDirty) {
                return {
                  ...curr,
                  content: fresh.content,
                  savedContent: fresh.content,
                  mtimeMs: fresh.mtimeMs,
                  wordCount: fresh.wordCount,
                  fileKind: fresh.fileKind,
                  beats: fresh.beats,
                  planHeader: fresh.planHeader,
                  externalConflict: null
                };
              }
              return {
                ...curr,
                externalConflict: {
                  diskContent: fresh.content,
                  mtimeMs: fresh.mtimeMs
                }
              };
            })
          );
        } catch {
          // File may have been deleted on disk; leave user's buffer intact
        }
      }
    },
    [client]
  );

  // WebSocket event dispatcher
  wsHandlerRef.current = (msg: ServerWsMessage) => {
    const { event, data = {} } = msg;

    if (event === 'workflow:started' || event === 'workflow:sync') {
      activeSessionIdRef.current = data.sessionId || null;
      setIsRunning(true);
      setRunningCommand(data.command || 'workflow');
      setPendingPrompt(null);
      setPendingReview(null);
      setEditedDraftOverride(undefined);
      setCooldown(null);
      setWaitingDocTitle(null);
      pendingCitationsRef.current = null;
      lastAssistantEntryIdRef.current = null;
      return;
    }

    if (event === 'workflow:ended') {
      activeSessionIdRef.current = null;
      setIsRunning(false);
      setRunningCommand(null);
      setSpinnerText(null);
      setPendingPrompt(null);
      setPendingReview(null);
      setEditedDraftOverride(undefined);
      setCooldown(null);
      setWaitingDocTitle(null);
      pendingCitationsRef.current = null;
      lastAssistantEntryIdRef.current = null;
      if (data.status) {
        setBootstrap((prev) => (prev ? { ...prev, ...data.status, conversation: data.conversation || prev.conversation } : prev));
      }
      refreshTreeAndStatus();
      syncOpenTabsWithDisk([]);
      return;
    }

    if (event === 'workflow:cancelled') {
      appendTimeline({ kind: 'log', level: 'warn', content: 'Workflow cancelled.' });
      const nextTabs = tabsRef.current.filter((t) => !t.specialKind);
      setTabs(nextTabs);
      if (activeTabId && !nextTabs.some((t) => t.id === activeTabId)) {
        setActiveTabId(nextTabs[nextTabs.length - 1]?.id || null);
      }
      return;
    }

    if (event === 'workflow:error') {
      appendTimeline({
        kind: 'log',
        level: 'error',
        content: `Workflow error: ${data.error || 'Unknown error'}`
      });
      return;
    }

    if (event === 'workflow:log') {
      appendTimeline({
        kind: 'log',
        level: data.level || 'info',
        content: data.message || ''
      });
      return;
    }

    if (event === 'spinner:state') {
      if (data.status === 'running') {
        setSpinnerText(data.text || 'Working...');
      } else {
        setSpinnerText(null);
        if (data.text && (data.status === 'fail' || data.status === 'warn')) {
          appendTimeline({
            kind: 'log',
            level: data.status === 'fail' ? 'error' : 'warn',
            content: data.text
          });
        }
      }
      return;
    }

    if (event === 'stream:start') {
      const mode = data.mode || 'raw';
      const label =
        data.label ||
        (mode === 'chat'
          ? 'Quillbot Response'
          : mode === 'plan'
            ? 'Generating Chapter Plan'
            : mode === 'prose'
              ? 'Writing Chapter Prose'
              : 'Generating...');
      const id = makeId('stream');
      streamEntryMapRef.current.set(data.streamId, id);
      const pendingCit = pendingCitationsRef.current;
      pendingCitationsRef.current = null;
      appendTimeline({
        id,
        kind: mode === 'chat' ? 'assistant' : 'stream',
        content: '',
        streamLabel: mode === 'chat' ? undefined : label,
        isStreaming: true,
        citations: pendingCit?.citedFiles,
        improvisedQuery: pendingCit?.improvisedQuery
      });
      return;
    }

    if (event === 'stream:delta') {
      const entryId = streamEntryMapRef.current.get(data.streamId);
      if (!entryId) return;
      setTimeline((prev) =>
        prev.map((item) =>
          item.id === entryId ? { ...item, content: `${item.content}${data.delta || ''}` } : item
        )
      );
      return;
    }

    if (event === 'stream:end') {
      const entryId = streamEntryMapRef.current.get(data.streamId);
      if (!entryId) return;
      streamEntryMapRef.current.delete(data.streamId);
      setTimeline((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                content: data.fullText || item.content,
                isStreaming: false
              }
            : item
        )
      );
      return;
    }

    if (event === 'prompt:request') {
      setPendingReview(null);
      setPendingPrompt(data as PromptRequestData);
      return;
    }

    if (event === 'review:request') {
      setPendingPrompt(null);
      setEditedDraftOverride(undefined);
      setPendingReview(data as ReviewRequestData);
      return;
    }

    if (event === 'document:editRequest') {
      const req = data as DocumentEditRequestData;
      const tabId = `special:${req.requestId}`;
      const isClarifications = req.kind === 'clarifications';
      setWaitingDocTitle(req.title);
      const docTab: OpenTab = {
        id: tabId,
        path: req.targetPath || req.title,
        name: isClarifications ? 'Clarifications' : req.title,
        content: req.content || '',
        savedContent: req.content || '',
        wordCount: countWords(req.content),
        viewMode: 'inline',
        specialKind: isClarifications ? 'clarifications' : 'document-edit',
        specialRequestId: req.requestId,
        specialTitle: req.title,
        specialHelpText: req.helpText
      };
      setTabs((prev) => [...prev.filter((t) => t.id !== tabId), docTab]);
      setActiveTabId(tabId);
      return;
    }

    if (event === 'cooldown:tick') {
      setCooldown(data as CooldownState);
      return;
    }

    if (event === 'cooldown:done') {
      setCooldown(null);
      return;
    }

    if (event === 'meta:event') {
      const { type, payload = {} } = data;
      if (type === 'citations') {
        const citedFiles: string[] = Array.isArray(payload.sources)
          ? payload.sources
          : Array.isArray(payload.citedFiles)
            ? payload.citedFiles
            : [];
        const improvisedQuery: string | undefined = payload.improvisedQuery;
        const lastId = lastAssistantEntryIdRef.current;
        if (lastId) {
          setTimeline((prev) =>
            prev.map((item) =>
              item.id === lastId
                ? {
                    ...item,
                    citations: citedFiles,
                    improvisedQuery: improvisedQuery || item.improvisedQuery
                  }
                : item
            )
          );
        } else {
          pendingCitationsRef.current = { citedFiles, improvisedQuery };
        }
      } else if (type === 'critic_report') {
        const statusWord = payload.skipped
          ? `Critic skipped (${payload.skipReason || 'unavailable'})`
          : payload.passed
            ? 'PASSED'
            : `${String(payload.severity || 'issues').toUpperCase()} (${payload.issues?.length || 0} issue(s))`;
        appendTimeline({
          kind: 'log',
          level: payload.passed || payload.skipped ? 'info' : 'warn',
          content: `Continuity Critic [Ch ${payload.chapterNum} Beat ${payload.beatNum}]: **${statusWord}**`
        });
      } else if (type === 'export_result' && payload.relativePath) {
        appendTimeline({
          kind: 'log',
          level: 'success',
          content: `Exported ${payload.chaptersExported} chapter(s) (${payload.totalWords?.toLocaleString() || 0} words) -> \`${payload.relativePath}\``
        });
      } else if (type === 'agent_plan' && payload.planId) {
        const plan = payload as AgentPlanState;
        const entryId = `agent-plan:${plan.planId}`;
        setTimeline((prev) => {
          const exists = prev.some((item) => item.id === entryId);
          if (exists) {
            return prev.map((item) => (item.id === entryId ? { ...item, agentPlan: plan } : item));
          }
          return [
            ...prev,
            {
              id: entryId,
              kind: 'agent-plan',
              content: '',
              agentPlan: plan,
              timestamp: new Date().toISOString()
            }
          ];
        });
      } else if (type === 'open_modal' && payload.modal === 'settings') {
        setShowSettings(true);
      } else if (type === 'butterfly_suggest') {
        setButterflySuggest({
          chapterNum: payload.chapterNum,
          beatNum: payload.beatNum,
          fileType: payload.fileType === 'plan' ? 'plan' : 'chapter',
          beforeContent: payload.beforeContent,
          afterContent: payload.afterContent
        });
      } else if (type === 'butterfly_result') {
        setButterflyResult(payload as ButterflyResult);
        setButterflyDismissed(new Set());
        setButterflyResolved(new Set());
      } else if (type === 'files_changed') {
        const changedPaths: string[] = Array.isArray(payload.paths) ? payload.paths : [];
        refreshTreeAndStatus();
        syncOpenTabsWithDisk(changedPaths);
      } else if (type === 'status_snapshot') {
        setBootstrap((prev) => (prev ? { ...prev, ...payload } : prev));
      }
      return;
    }

    if (event === 'taste:suggest') {
      setTasteSuggestion({
        path: String(data.path || ''),
        scope: data.scope === 'planning' ? 'planning' : 'writing',
        changedWords: Number(data.changedWords) || 0,
        diffPreview: data.diffPreview,
        beforeContent: String(data.beforeContent || ''),
        afterContent: String(data.afterContent || '')
      });
      return;
    }

    if (event === 'taste:updated') {
      const tastePath = typeof data.path === 'string' && data.path ? data.path : '.quillbot/author-taste.md';
      refreshTreeAndStatus();
      syncOpenTabsWithDisk([tastePath]);
      if (data.lessonId && (data.tasteLesson || data.intent)) {
        setTasteLesson({
          lessonId: String(data.lessonId),
          scope: data.scope === 'planning' ? 'planning' : 'writing',
          sourcePath: data.sourcePath,
          intent: String(data.intent || ''),
          tasteLesson: String(data.tasteLesson || ''),
          exactChanges: Array.isArray(data.exactChanges) ? data.exactChanges : undefined,
          autonomous: Boolean(data.autonomous)
        });
      }
      return;
    }

    if (event === 'workspace:filesChanged') {
      if (syncRefreshTimerRef.current) clearTimeout(syncRefreshTimerRef.current);
      const changedPaths: string[] = Array.isArray(data.paths) ? data.paths : [];
      syncRefreshTimerRef.current = setTimeout(() => {
        refreshTreeAndStatus();
        if (changedPaths.length > 0 || data.source === 'sync') {
          syncOpenTabsWithDisk(changedPaths);
        }
      }, 150);
      return;
    }

    if (event === 'rag:syncState') {
      setBootstrap((prev) =>
        prev
          ? {
              ...prev,
              isSyncing: Boolean(data.isSyncing),
              lanceDbChunks:
                typeof data.lanceDbChunks === 'number' ? data.lanceDbChunks : prev.lanceDbChunks
            }
          : prev
      );
      return;
    }

    if (event === 'config:updated' && data.config) {
      const nextTierSim = data.config.tierSimulation || data.status?.tierSimulation || 'off';
      setBootstrap((prev) =>
        prev
          ? {
              ...prev,
              projectTitle: data.config.projectTitle || prev.projectTitle,
              writingStyle: data.config.writingStyle || prev.writingStyle,
              enhancedWritingStyle: data.config.enhancedWritingStyle ?? prev.enhancedWritingStyle,
              reasoningEffort: data.config.generation?.defaultReasoningEffort || prev.reasoningEffort,
              planningCreativity: data.config.generation?.planningCreativity || prev.planningCreativity,
              tierSimulation: nextTierSim,
              isRestricted: nextTierSim === 'free',
              models: data.config.models || prev.models,
              modelSlots: data.config.modelSlots || prev.modelSlots,
              quota: data.status?.quota || (prev.quota ? { ...prev.quota, isPaid: nextTierSim !== 'free', isRestricted: nextTierSim === 'free', tierSimulation: nextTierSim } : prev.quota),
              config: data.config
            }
          : prev
      );
      return;
    }

    if (event === 'usage:updated' && data.summary) {
      setBootstrap((prev) => (prev ? { ...prev, usage: data.summary } : prev));
      return;
    }

    if (event === 'session:updated') {
      setIsRunning(false);
      setRunningCommand(null);
      setSpinnerText(null);
      setPendingPrompt(null);
      setPendingReview(null);
      setEditedDraftOverride(undefined);
      setCooldown(null);
      setWaitingDocTitle(null);
      pendingCitationsRef.current = null;
      lastAssistantEntryIdRef.current = null;
      setTabs((prev) => prev.filter((t) => !t.specialKind));
      setBootstrap((prev) =>
        prev
          ? {
              ...prev,
              activeSessionId: data.current?.id || prev.activeSessionId,
              conversation: data.current || prev.conversation,
              archivedSessions: data.archived || prev.archivedSessions
            }
          : prev
      );
      if (data.current) {
        setTimeline(sessionToTimeline(data.current));
      } else {
        setTimeline([]);
      }
      return;
    }

    if (event === 'quota:updated') {
      if (data.quota) {
        setBootstrap((prev) => (prev ? { ...prev, quota: data.quota } : prev));
      } else if (data.model && data.snapshot) {
        setBootstrap((prev) => {
          if (!prev?.quota) return prev;
          const models = prev.quota.models.map((m) =>
            m.model === data.model
              ? {
                  ...m,
                  remainingTpm: data.snapshot.remainingTpm ?? m.remainingTpm,
                  limitTpm: data.snapshot.limitTpm ?? m.limitTpm,
                  usedTpm: data.snapshot.usedTpm ?? m.usedTpm,
                  remainingRpd: data.snapshot.remainingRpd ?? m.remainingRpd,
                  limitRpd: data.snapshot.limitRpd ?? m.limitRpd,
                  usedRpd: data.snapshot.usedRpd ?? m.usedRpd
                }
              : m
          );
          return { ...prev, quota: { ...prev.quota, models } };
        });
      }

      const targetEntryId = lastAssistantEntryIdRef.current;
      if (targetEntryId) {
        const modelName: string | undefined = data.model;
        const snap = data.snapshot;
        const quotaModels = data.quota?.models as Array<{
          model: string;
          limitTpm: number;
          usedTpm: number;
          remainingTpm: number;
        }> | undefined;
        const matched = modelName && quotaModels ? quotaModels.find((m) => m.model === modelName) : undefined;
        const limitTpm = snap?.limitTpm ?? matched?.limitTpm;
        const remainingTpm = snap?.remainingTpm ?? matched?.remainingTpm;
        const usedTpm =
          snap?.usedTpm ??
          matched?.usedTpm ??
          (limitTpm !== undefined && remainingTpm !== undefined ? Math.max(0, limitTpm - remainingTpm) : undefined);

        if (limitTpm !== undefined && usedTpm !== undefined) {
          const tpmInfo = {
            model: modelName || matched?.model || 'groq',
            usedTpm,
            limitTpm,
            remainingTpm: remainingTpm ?? Math.max(0, limitTpm - usedTpm),
            tokensUsed: typeof snap?.lastRequestTokens === 'number' ? snap.lastRequestTokens : undefined
          };
          setTimeline((prev) =>
            prev.map((item) => (item.id === targetEntryId ? { ...item, tpmInfo } : item))
          );
        }
      }
      return;
    }

    if (event === 'desktop:setupProgress') {
      setSetupProgress(data as DesktopSetupProgress);
      return;
    }

    if (event === 'desktop:ollamaStatus') {
      setDesktopOllamaStatus(
        data as { ok: boolean; checking: boolean; phase?: string; message?: string }
      );
      return;
    }

    if (event === 'desktop:dependenciesUpdated' && data.dependencyStatus) {
      setDesktopState((prev) =>
        prev
          ? {
              ...prev,
              dependencyStatus: data.dependencyStatus
            }
          : prev
      );
      return;
    }

    if (event === 'desktop:projectChanged') {
      client.fetchDesktopState(false).then((st) => setDesktopState(st)).catch(() => {});
      return;
    }

    if (event === 'wizard:state') {
      setWizardState((data.state as ChapterWizardState | null) || null);
      return;
    }

    if (event === 'wizard:cooldown') {
      setWizardState((prev) => {
        if (!prev) return prev;
        if (!data.remaining || data.remaining <= 0) {
          return {
            ...prev,
            activeJob: prev.activeJob
              ? { ...prev.activeJob, status: 'running', cooldownRemaining: 0 }
              : null
          };
        }
        return {
          ...prev,
          activeJob: {
            label: data.label || prev.activeJob?.label || 'Waiting for rate limit',
            status: 'cooldown',
            cooldownRemaining: Number(data.remaining) || 0,
            cooldownTotal: Number(data.total) || Number(data.remaining) || 0,
            isPaid: Boolean(data.isPaid),
            reason: 'cooldown'
          }
        };
      });
      return;
    }

    if (event === 'ollama:status') {
      setBootstrap((prev) =>
        prev
          ? {
              ...prev,
              ollama: {
                ...prev.ollama,
                status: data as { ok: boolean; error?: string; dimensions?: number }
              }
            }
          : prev
      );
    }
  };

  const openFile = useCallback(
    async (relPath: string, jumpBeatNum?: number) => {
      const normalized = relPath.replace(/\\/g, '/');
      const existing = tabsRef.current.find((t) => !t.specialKind && t.path === normalized);
      if (existing) {
        setActiveTabId(existing.id);
        if (jumpBeatNum !== undefined) {
          setPendingJumpBeat({ path: normalized, beatNum: jumpBeatNum });
        }
        void syncOpenTabsWithDisk([normalized]);
        return;
      }

      try {
        const fileData = await client.readFile(normalized);
        const newTab: OpenTab = {
          id: `file:${fileData.path}`,
          path: fileData.path,
          name: fileData.name,
          content: fileData.content,
          savedContent: fileData.content,
          mtimeMs: fileData.mtimeMs,
          wordCount: fileData.wordCount,
          fileKind: fileData.fileKind,
          beats: fileData.beats,
          planHeader: fileData.planHeader,
          viewMode: isMarkdownFilePath(fileData.path) ? 'inline' : 'source',
          externalConflict: null
        };
        setTabs((prev) => [...prev, newTab]);
        setActiveTabId(newTab.id);
        if (jumpBeatNum !== undefined) {
          setPendingJumpBeat({ path: fileData.path, beatNum: jumpBeatNum });
        }
      } catch (err: any) {
        appendTimeline({
          kind: 'log',
          level: 'error',
          content: `Could not open \`${normalized}\`: ${err?.message || 'Read error'}`
        });
      }
    },
    [client, appendTimeline]
  );

  const knownTagKeys = useMemo(() => {
    const keys = new Set<string>();
    const addName = (name?: string) => {
      if (!name) return;
      const lower = name.toLowerCase().trim();
      if (!lower) return;
      keys.add(lower);
      const base = lower.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
      if (base) keys.add(base);
    };
    for (const c of tree?.characters?.entries || []) addName(c.name);
    for (const l of tree?.locations?.entries || []) addName(l.name);
    const walk = (nodes?: Array<{ type: string; path: string; children?: any[] }>) => {
      for (const n of nodes || []) {
        if (n.type === 'file') {
          const p = n.path.replace(/\\/g, '/').toLowerCase();
          keys.add(p);
          const slash = p.lastIndexOf('/');
          if (slash >= 0) keys.add(p.slice(slash + 1));
        } else if (n.children) {
          walk(n.children);
        }
      }
    };
    walk(tree?.storyBible);
    walk(tree?.condensed);
    return keys;
  }, [tree]);

  const openMemoryTab = useCallback(() => {
    const tabId = 'memory:graph';
    const existing = tabsRef.current.find((t) => t.id === tabId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const memoryTab: OpenTab = {
      id: tabId,
      path: '.condensed',
      name: 'Memory',
      content: '',
      savedContent: '',
      wordCount: 0,
      viewMode: 'preview',
      tabKind: 'memory'
    };
    setTabs((prev) => [...prev, memoryTab]);
    setActiveTabId(tabId);
  }, []);

  const openBibleGraphTab = useCallback(() => {
    const tabId = 'bible:graph';
    const existing = tabsRef.current.find((t) => t.id === tabId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const graphTab: OpenTab = {
      id: tabId,
      path: 'story-bible#graph',
      name: 'Story Bible Graph',
      content: '',
      savedContent: '',
      wordCount: 0,
      viewMode: 'preview',
      tabKind: 'bible-graph'
    };
    setTabs((prev) => [...prev, graphTab]);
    setActiveTabId(tabId);
  }, []);

  const openBibleDirectory = useCallback((kind: BibleEntityKind) => {
    const tabId = `bible-dir:${kind}`;
    const existing = tabsRef.current.find((t) => t.id === tabId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const dirTab: OpenTab = {
      id: tabId,
      path: kind === 'characters' ? 'story-bible/characters.md' : 'story-bible/locations.md',
      name: kind === 'characters' ? 'Characters' : 'Locations',
      content: '',
      savedContent: '',
      wordCount: 0,
      viewMode: 'preview',
      tabKind: 'bible-directory',
      bibleDirectoryKind: kind
    };
    setTabs((prev) => [...prev, dirTab]);
    setActiveTabId(tabId);
  }, []);

  const openBibleEntity = useCallback(
    async (kind: BibleEntityKind, name: string) => {
      const filePath = kind === 'characters' ? 'story-bible/characters.md' : 'story-bible/locations.md';
      const entityKey = `${filePath}#${name}`;
      const existing = tabsRef.current.find(
        (t) => t.bibleEntity && t.bibleEntity.kind === kind && t.bibleEntity.originalName.toLowerCase() === name.toLowerCase()
      );
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      try {
        const entity = await client.fetchBibleEntity(kind, name);
        const newTab: OpenTab = {
          id: `bible-entity:${kind}:${entity.name}`,
          path: entityKey,
          name: entity.name,
          content: entity.content,
          savedContent: entity.content,
          mtimeMs: entity.mtimeMs,
          wordCount: entity.wordCount,
          fileKind: 'story-bible',
          viewMode: 'inline',
          externalConflict: null,
          bibleEntity: {
            kind,
            originalName: entity.name,
            filePath: entity.filePath
          }
        };
        setTabs((prev) => [...prev, newTab]);
        setActiveTabId(newTab.id);
      } catch (err: any) {
        appendTimeline({
          kind: 'log',
          level: 'error',
          content: `Could not open ${kind === 'characters' ? 'character' : 'location'} "${name}": ${err?.message || 'Read error'}`
        });
      }
    },
    [client, appendTimeline]
  );

  const handleOpenTag = useCallback(
    async (rawTag: string, currentFilePath = '') => {
      try {
        const res = await client.resolveTag(rawTag, currentFilePath);
        if (!res.exists) {
          appendTimeline({
            kind: 'log',
            level: 'warn',
            content: `Tag \`${rawTag}\` did not match an existing Story Bible entry or file.`
          });
          return;
        }
        if (res.kind === 'bible_entry' && (res.targetKind === 'characters' || res.targetKind === 'locations') && res.name) {
          if (wizardState?.active && !wizardState.minimized) {
            client.navigateWizard({ minimized: true }).then((w) => setWizardState(w.state)).catch(() => {});
          }
          await openBibleEntity(res.targetKind, res.name);
          return;
        }
        if (res.filePath) {
          if (wizardState?.active && !wizardState.minimized) {
            client.navigateWizard({ minimized: true }).then((w) => setWizardState(w.state)).catch(() => {});
          }
          await openFile(res.filePath);
          if (res.line && res.line > 1) {
            setPendingJumpLine({ path: res.filePath, line: res.line });
          }
        }
      } catch (err: any) {
        appendTimeline({
          kind: 'log',
          level: 'error',
          content: `Could not open tag \`${rawTag}\`: ${err?.message || 'Resolve error'}`
        });
      }
    },
    [client, openBibleEntity, openFile, appendTimeline, wizardState?.active, wizardState?.minimized]
  );

  const tagNavValue = useMemo(
    () => ({ onOpenTag: handleOpenTag, knownTagKeys }),
    [handleOpenTag, knownTagKeys]
  );

  const handleDeleteBibleEntity = useCallback(
    async (kind: BibleEntityKind, name: string) => {
      const deleted = await client.deleteBibleEntity(kind, name);
      setTabs((prev) => {
        const next = prev.filter(
          (t) => !(t.bibleEntity && t.bibleEntity.kind === kind && t.bibleEntity.originalName.toLowerCase() === name.toLowerCase())
        );
        if (activeTabIdRef.current && !next.some((t) => t.id === activeTabIdRef.current)) {
          setActiveTabId(next[next.length - 1]?.id || null);
        }
        return next;
      });
      await refreshTreeAndStatus();
      setRippleSession({
        mode: 'delete',
        trigger: {
          kind: deleted.kind,
          name: deleted.deletedName,
          filePath: deleted.filePath,
          content: deleted.deletedContent || '',
          deletedId: deleted.deletedId || '',
          deletedAliases: deleted.deletedAliases || [],
          deletedLineRange: deleted.deletedLineRange || null
        },
        depth: 0,
        visitedKeys: []
      });
    },
    [client, refreshTreeAndStatus]
  );

  const loadActiveProjectIde = useCallback(
    async ({ suppressAutoOnboarding = false }: { suppressAutoOnboarding?: boolean } = {}) => {
      const [boot, initialTree, wizRes] = await Promise.all([
        client.fetchBootstrap(),
        client.fetchTree(),
        client.fetchWizardState().catch(() => ({ state: null }))
      ]);
      setBootstrap(boot);
      setTree(initialTree);
      setWizardState(wizRes?.state || null);
      if (boot.conversation) {
        setTimeline(sessionToTimeline(boot.conversation));
      } else {
        setTimeline([]);
      }
      if (!suppressAutoOnboarding && !onboardingCheckedRef.current) {
        onboardingCheckedRef.current = true;
        if (!boot.initialized || !boot.hasStoryBible) {
          setShowOnboarding(true);
        }
      }
      if (tabsRef.current.length === 0) {
        const chEntry = initialTree.chapters.find((c) => c.num === initialTree.activeChapter);
        const chapterFile = chEntry?.files.find((f) => f.name === 'chapter.md' || f.name === 'plan.md');
        const defaultPath =
          chapterFile?.path ||
          initialTree.storyBible[0]?.path ||
          initialTree.instructionsFile?.path ||
          null;
        if (defaultPath) {
          openFile(defaultPath);
        }
      }
    },
    [client, openFile]
  );

  const resetIdeWorkspaceState = useCallback(() => {
    setTabs([]);
    setActiveTabId(null);
    setSelection(null);
    setTimeline([]);
    setIsRunning(false);
    setRunningCommand(null);
    setSpinnerText(null);
    setPendingPrompt(null);
    setPendingReview(null);
    setEditedDraftOverride(undefined);
    setCooldown(null);
    setWaitingDocTitle(null);
    setShowOnboarding(false);
    setShowSettings(false);
    setShowExport(false);
    setShowQuickOpen(false);
    setWizardState(null);
    setCreateBibleEntityKind(null);
    setCreateBibleEntityPrefill(null);
    setRippleSession(null);
    onboardingCheckedRef.current = false;
  }, []);

  const openDesktopProject = useCallback(
    async (projectDir: string, preloadedSynopsis = '') => {
      resetIdeWorkspaceState();
      const openRes = preloadedSynopsis
        ? { pendingInitSynopsis: preloadedSynopsis }
        : await client.openLibraryProject(projectDir);
      const nextDesktop = await client.fetchDesktopState(false);
      setDesktopState(nextDesktop);
      await loadActiveProjectIde({ suppressAutoOnboarding: true });
      setDesktopScreen('ide');
      if (openRes?.pendingInitSynopsis) {
        setPendingInitSynopsis(openRes.pendingInitSynopsis);
      }
    },
    [client, loadActiveProjectIde, resetIdeWorkspaceState]
  );

  // Trigger pending /init synopsis once IDE bootstrap is loaded & WebSocket connects inside the newly created novel
  useEffect(() => {
    if (desktopScreen !== 'ide' || !client.wsConnected || !bootstrap || !pendingInitSynopsis) {
      return;
    }
    const synopsis = pendingInitSynopsis;
    setPendingInitSynopsis('');
    const cmd = `/init ${synopsis}`;
    setRightOpen(true);
    appendTimeline({ kind: 'user', content: cmd });
    client.sendWs('workflow:start', { command: cmd, editorContext: null });
  }, [desktopScreen, client, bootstrap, pendingInitSynopsis, appendTimeline]);

  // Initial bootstrap load (detects Desktop Shell vs standalone CLI `quillbot ui`)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        try {
          const dState = await client.fetchDesktopState(true);
          if (cancelled) return;
          if ((dState as any)?.standalone) {
            setDesktopScreen('ide');
            await loadActiveProjectIde({ suppressAutoOnboarding: false });
            return;
          }
          setDesktopState(dState);

          const needsSetup =
            !dState.setupCompleted &&
            !(
              dState.dependencyStatus?.runtime?.ok &&
              dState.dependencyStatus?.groq?.configured &&
              (dState.skippedOllama ||
                (dState.dependencyStatus?.ollama?.running &&
                  dState.dependencyStatus?.ollama?.embeddingModelReady))
            );

          if (needsSetup) {
            setDesktopScreen('setup');
            return;
          }

          if (dState.activeProjectDir) {
            setDesktopScreen('ide');
            await loadActiveProjectIde({ suppressAutoOnboarding: true });
            return;
          }

          setDesktopScreen('library');
          return;
        } catch {
          // 404 when running standalone CLI `quillbot ui` — load IDE directly
        }

        if (cancelled) return;
        setDesktopScreen('ide');
        await loadActiveProjectIde({ suppressAutoOnboarding: false });
      } catch (err: any) {
        if (!cancelled) {
          setLoadError(err?.message || 'Failed to connect to Quillbot server.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSaveTab = useCallback(
    async (tabId: string, reason: 'manual' | 'autosave' = 'manual') => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.specialKind) return;
      if (tab.bibleEntity) {
        const saved = await client.saveBibleEntity({
          kind: tab.bibleEntity.kind,
          originalName: tab.bibleEntity.originalName,
          content: tab.content
        });
        const nextEntityKey = `${saved.filePath}#${saved.name}`;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  path: nextEntityKey,
                  name: saved.name,
                  savedContent: tab.content,
                  mtimeMs: saved.mtimeMs,
                  wordCount: saved.wordCount,
                  externalConflict: null,
                  bibleEntity: {
                    ...tab.bibleEntity!,
                    originalName: saved.name
                  }
                }
              : t
          )
        );
        refreshTreeAndStatus();
        return;
      }
      const saved = await client.saveFile(tab.path, tab.content, true, reason);
      let nextBeats = tab.beats;
      if (tab.fileKind === 'chapter' || tab.fileKind === 'plan') {
        try {
          const fresh = await client.readFile(tab.path);
          if (fresh?.beats) nextBeats = fresh.beats;
        } catch {}
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                savedContent: tab.content,
                mtimeMs: saved.mtimeMs,
                wordCount: saved.wordCount,
                beats: nextBeats,
                externalConflict: null
              }
            : t
        )
      );
      refreshTreeAndStatus();
    },
    [client, refreshTreeAndStatus]
  );

  const handleCommitInlineAssist = useCallback(
    async (tabId: string, nextContent: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab || tab.specialKind) return;
      const saved = await client.saveFile(tab.path, nextContent, true, 'manual');
      let nextBeats = tab.beats;
      if (tab.fileKind === 'chapter' || tab.fileKind === 'plan') {
        try {
          const fresh = await client.readFile(tab.path);
          if (fresh?.beats) nextBeats = fresh.beats;
        } catch {}
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                content: nextContent,
                savedContent: nextContent,
                mtimeMs: saved.mtimeMs,
                wordCount: saved.wordCount,
                beats: nextBeats,
                externalConflict: null
              }
            : t
        )
      );
      refreshTreeAndStatus();
    },
    [client, refreshTreeAndStatus]
  );

  // Debounced autosave (2s after typing stops) when enabled
  const activeTabForAutosave = tabs.find((t) => t.id === activeTabId) || null;
  const activeTabDirty = Boolean(
    activeTabForAutosave &&
      !activeTabForAutosave.specialKind &&
      !activeTabForAutosave.externalConflict &&
      activeTabForAutosave.content !== activeTabForAutosave.savedContent
  );
  useEffect(() => {
    if (!autosaveEnabled || !activeTabForAutosave || !activeTabDirty) return;
    const targetId = activeTabForAutosave.id;
    const timer = setTimeout(() => {
      handleSaveTab(targetId, 'autosave').catch(() => {});
    }, 2000);
    return () => clearTimeout(timer);
  }, [autosaveEnabled, activeTabForAutosave?.id, activeTabForAutosave?.content, activeTabDirty, handleSaveTab]);

  // Global IDE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        setShowQuickOpen((v) => !v);
        return;
      }
      if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setLeftOpen((v) => !v);
        return;
      }
      if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setRightOpen((v) => !v);
        return;
      }
      if (mod && e.key.toLowerCase() === 's') {
        if (activeTabIdRef.current) {
          e.preventDefault();
          handleSaveTab(activeTabIdRef.current).catch(() => {});
        }
        return;
      }
      if (e.code === 'Space' && cooldown?.isPaid) {
        const target = e.target as HTMLElement | null;
        const isEditable =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable ||
            target.closest('.cm-editor'));
        if (!isEditable) {
          e.preventDefault();
          client.sendWs('cooldown:skip', { requestId: cooldown.requestId });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cooldown, client, handleSaveTab]);

  const handleCloseTab = (tabId: string) => {
    const target = tabs.find((t) => t.id === tabId);
    if (target?.specialKind === 'clarifications' && target.specialRequestId) {
      client.sendWs('prompt:respond', {
        requestId: target.specialRequestId,
        payload: { submitted: false, content: target.content }
      });
      setWaitingDocTitle(null);
    }
    const nextTabs = tabs.filter((t) => t.id !== tabId);
    setTabs(nextTabs);
    if (activeTabId === tabId) {
      setActiveTabId(nextTabs[nextTabs.length - 1]?.id || null);
    }
  };

  const handleChangeTabContent = (tabId: string, content: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, content, wordCount: countWords(content) } : t))
    );
  };

  const handleChangeTabViewMode = (tabId: string, viewMode: EditorViewMode) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, viewMode } : t)));
  };

  const handleResolveExternalConflict = (tabId: string, action: 'reload' | 'keep') => {
    setTabs((prev) =>
      prev.map((t) => {
        if (t.id !== tabId || !t.externalConflict) return t;
        if (action === 'reload') {
          const disk = t.externalConflict.diskContent;
          return {
            ...t,
            content: disk,
            savedContent: disk,
            wordCount: countWords(disk),
            mtimeMs: t.externalConflict.mtimeMs ?? t.mtimeMs,
            externalConflict: null,
            viewMode: t.viewMode === 'diff' ? 'source' : t.viewMode
          };
        }
        return {
          ...t,
          savedContent: t.externalConflict.diskContent,
          mtimeMs: t.externalConflict.mtimeMs ?? t.mtimeMs,
          externalConflict: null,
          viewMode: t.viewMode === 'diff' ? 'source' : t.viewMode
        };
      })
    );
  };

  const handleSubmitSpecialTab = (tab: OpenTab, submitted: boolean) => {
    if ((tab.specialKind === 'clarifications' || tab.specialKind === 'document-edit') && tab.specialRequestId) {
      client.sendWs('prompt:respond', {
        requestId: tab.specialRequestId,
        payload: { submitted, content: tab.content }
      });
      setWaitingDocTitle(null);
    } else if (tab.specialKind === 'review-edit') {
      if (submitted) {
        setEditedDraftOverride(tab.content);
      }
    }
    const remaining = tabs.filter((t) => t.id !== tab.id);
    setTabs(remaining);
    if (activeTabId === tab.id) {
      setActiveTabId(remaining[remaining.length - 1]?.id || null);
    }
  };

  const handleOpenCenterEdit = (review: ReviewRequestData) => {
    const tabId = `review-edit:${review.requestId}`;
    const existing = tabs.find((t) => t.id === tabId);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const currentText = editedDraftOverride ?? review.draftContent;
    const editTab: OpenTab = {
      id: tabId,
      path: review.targetPath || review.itemLabel,
      name: `Edit: ${review.itemLabel}`,
      content: currentText,
      savedContent: review.draftContent,
      previousContent: review.previousContent,
      wordCount: countWords(currentText),
      viewMode: 'inline',
      specialKind: 'review-edit',
      specialRequestId: review.requestId,
      specialTitle: `Editing Draft: ${review.itemLabel}`,
      specialHelpText: 'Edit prose/plan directly or toggle Compare Diff, then click Save & Return to Review.'
    };
    setTabs((prev) => [...prev, editTab]);
    setActiveTabId(tabId);
  };

  const triggerCommand = (rawCmd: string) => {
    const cmd = rawCmd.trim();
    if (!cmd) return;
    if (cmd.toLowerCase() === '/config') {
      setShowSettings(true);
      return;
    }
    if (!rightOpen) setRightOpen(true);
    appendTimeline({ kind: 'user', content: cmd });
    client.sendWs('workflow:start', { command: cmd, editorContext: null });
  };

  const handleSendMessage = (
    text: string,
    editorContext: {
      includeActiveFile: boolean;
      activeFile?: { path: string; content: string } | null;
      selection?: EditorContextSelection | null;
      mentionedFiles: string[];
    } | null
  ) => {
    if (text.trim().toLowerCase() === '/config') {
      setShowSettings(true);
      return;
    }
    const badges: string[] = [];
    if (editorContext?.activeFile) badges.push(`File: ${editorContext.activeFile.path}`);
    if (editorContext?.selection) {
      badges.push(`Sel: ${editorContext.selection.filePath} L${editorContext.selection.startLine}-${editorContext.selection.endLine}`);
    }
    for (const m of editorContext?.mentionedFiles || []) {
      badges.push(`@${m}`);
    }
    appendTimeline({
      kind: 'user',
      content: text,
      contextBadges: badges.length > 0 ? badges : undefined
    });
    client.sendWs('chat:send', { text, editorContext });
  };

  const handleRespondPrompt = (requestId: string, payload: Record<string, unknown>) => {
    const sent = client.sendWs('prompt:respond', {
      requestId,
      sessionId: activeSessionIdRef.current || undefined,
      payload
    });
    if (!sent) {
      appendTimeline({
        kind: 'log',
        level: 'error',
        content: 'WebSocket disconnected — response was not sent. Wait for reconnection and try again.'
      });
      return;
    }
    if (pendingPrompt?.requestId === requestId) setPendingPrompt(null);
    if (pendingReview?.requestId === requestId) {
      setPendingReview(null);
      setEditedDraftOverride(undefined);
      setTabs((prev) => {
        const next = prev.filter((t) => t.specialKind !== 'review-edit');
        if (activeTabId && !next.some((t) => t.id === activeTabId)) {
          setActiveTabId(next[next.length - 1]?.id || null);
        }
        return next;
      });
    }
  };

  const handleCreateFile = async (relPath: string) => {
    await client.createEntry(relPath, 'file', '');
    await refreshTreeAndStatus();
    await openFile(relPath);
  };

  const handleCreateChapter = async (chapterNum: number) => {
    const res = await client.createChapter(chapterNum);
    await refreshTreeAndStatus();
    appendTimeline({
      kind: 'log',
      level: 'info',
      content: `Created Chapter ${res.chapterNum} folder (\`${res.path}\`). Run \`/plan ${res.chapterNum}\` to draft beat plans.`
    });
  };

  const handleRenameEntry = async (oldPath: string, newPath: string) => {
    await client.renameEntry(oldPath, newPath);
    const oldPrefix = `${oldPath}/`;
    setTabs((prev) =>
      prev.map((t) => {
        if (t.path === oldPath) {
          return { ...t, id: `file:${newPath}`, path: newPath, name: newPath.split('/').pop() || newPath };
        }
        if (t.path.startsWith(oldPrefix)) {
          const updatedPath = `${newPath}/${t.path.slice(oldPrefix.length)}`;
          return { ...t, id: `file:${updatedPath}`, path: updatedPath, name: updatedPath.split('/').pop() || updatedPath };
        }
        return t;
      })
    );
    setActiveTabId((prevId) => {
      if (prevId === `file:${oldPath}`) return `file:${newPath}`;
      if (prevId?.startsWith(`file:${oldPrefix}`)) {
        return `file:${newPath}/${prevId.slice(`file:${oldPrefix}`.length)}`;
      }
      return prevId;
    });
    await refreshTreeAndStatus();
  };

  const handleDeleteEntry = async (relPath: string) => {
    await client.deleteEntry(relPath);
    const remaining = tabs.filter((t) => t.path !== relPath && !t.path.startsWith(`${relPath}/`));
    setTabs(remaining);
    if (activeTabId && !remaining.some((t) => t.id === activeTabId)) {
      setActiveTabId(remaining[remaining.length - 1]?.id || null);
    }
    await refreshTreeAndStatus();
  };

  const handleUploadReference = async (filename: string, content: string) => {
    const res = await client.uploadReference(filename, content);
    appendTimeline({
      kind: 'log',
      level: 'success',
      content: `Uploaded & indexed Tier 1 reference \`${res.path}\``
    });
    await refreshTreeAndStatus();
    await openFile(res.path);
  };

  const handleSaveConfig = async (payload: Record<string, unknown>) => {
    const updated = await client.saveConfig(payload);
    setBootstrap(updated);
    if (desktopState?.isDesktop) {
      client.saveGlobalDefaults({
        ...(payload.groqApiKey ? { groqApiKey: payload.groqApiKey } : {}),
        ...(payload.providerKeys ? { providerKeys: payload.providerKeys } : {}),
        ...(payload.tierSimulation ? { tierSimulation: payload.tierSimulation } : {}),
        apiTier: payload.apiTier,
        cooldownSeconds: payload.cooldownSeconds,
        models: payload.models,
        modelSlots: payload.modelSlots,
        providers: payload.providers,
        ollama: payload.ollama
      }).catch(() => {});
    }
    await refreshTreeAndStatus();
    return updated;
  };

  const handleBackToLibrary = async () => {
    try {
      await client.closeLibraryProject();
    } catch {}
    resetIdeWorkspaceState();
    setBootstrap(null);
    setTree(null);
    const next = await client.fetchDesktopState(false);
    setDesktopState(next);
    setDesktopScreen('library');
  };

  if (loadError && !bootstrap && desktopScreen !== 'setup' && desktopScreen !== 'library') {
    return (
      <div className="h-screen w-screen flex items-center justify-center p-6 text-sm" style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}>
        <div className="max-w-md rounded-xl border p-6 space-y-3" style={{ background: 'var(--bg-panel)', borderColor: 'var(--danger)' }}>
          <h1 className="font-semibold text-base">Unable to reach Quillbot Backend</h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>{loadError}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-md text-xs font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (desktopScreen === 'loading') {
    return (
      <div className="h-screen w-screen flex items-center justify-center text-xs" style={{ background: 'var(--bg-app)', color: 'var(--text-secondary)' }}>
        Starting Quillbot Studio…
      </div>
    );
  }

  if (desktopScreen === 'setup' && desktopState) {
    return (
      <ControlCenterModal
        mode={setupRevisit ? 'desktop' : 'first-run'}
        initialPage="system"
        theme={theme}
        desktopState={desktopState}
        setupProgress={setupProgress}
        ollamaBootStatus={desktopOllamaStatus}
        onRefreshDependencies={client.fetchDesktopDependencies}
        onRunSetup={client.runDesktopDependencySetup}
        onSaveGlobalDefaults={async (patch) => {
          const res = await client.saveGlobalDefaults(patch);
          const next = await client.fetchDesktopState(false);
          setDesktopState(next);
          return res;
        }}
        onFetchProviders={client.fetchDesktopProviders}
        onProbeProvider={client.probeDesktopProvider}
        onFetchProviderModels={client.fetchDesktopProviderModels}
        onRefreshPricing={client.refreshDesktopPricing}
        onFetchAllProjectsUsage={client.fetchDesktopUsage}
        onChangeTierSimulation={async (nextMode) => {
          await client.setDesktopTierSimulation(nextMode);
          const next = await client.fetchDesktopState(false);
          setDesktopState(next);
        }}
        onCompleteFirstRun={async (skippedOllama) => {
          const next = await client.completeDesktopSetup(skippedOllama);
          setDesktopState(next);
          setSetupRevisit(false);
          setDesktopScreen('library');
        }}
        onClose={() => {
          setSetupRevisit(false);
          setDesktopScreen('library');
        }}
      />
    );
  }

  if (desktopScreen === 'library' && desktopState) {
    return (
      <LibraryHubView
        desktopState={desktopState}
        ollamaBootStatus={desktopOllamaStatus}
        theme={theme}
        onChangeTheme={setTheme}
        onPickLibraryFolder={async () => {
          const res = await client.pickWorkspaceLibrary();
          if (!res.canceled) {
            const next = await client.fetchDesktopState(false);
            setDesktopState(next);
          }
        }}
        onSelectLibraryFolder={async (dir) => {
          await client.selectWorkspaceLibrary(dir);
          const next = await client.fetchDesktopState(false);
          setDesktopState(next);
        }}
        onCreateProject={async (payload) => {
          const res = await client.createLibraryProject({
            ...payload,
            openNow: true
          });
          await openDesktopProject(res.project.dir, res.pendingInitSynopsis);
        }}
        onImportProject={async (payload) => {
          const res = await client.importLibraryProject(payload);
          if (!res.canceled) {
            const next = await client.fetchDesktopState(false);
            setDesktopState(next);
          }
        }}
        onOpenProject={async (projectDir) => {
          await openDesktopProject(projectDir);
        }}
        onRenameProject={async (id, newTitle) => {
          await client.renameLibraryProject(id, newTitle);
          const next = await client.fetchDesktopState(false);
          setDesktopState(next);
        }}
        onDeleteProject={async (id, deleteFiles) => {
          await client.deleteLibraryProject(id, deleteFiles);
          const next = await client.fetchDesktopState(false);
          setDesktopState(next);
        }}
        onRevealPath={async (targetPath) => {
          await client.revealPathInExplorer(targetPath);
        }}
        onOpenDependencySetup={() => {
          setSetupRevisit(true);
          setDesktopScreen('setup');
        }}
      />
    );
  }

  const activeTab = tabs.find((t) => t.id === activeTabId) || null;
  const activeTierSim = bootstrap?.tierSimulation || bootstrap?.config?.tierSimulation || 'off';
  const isPaid = activeTierSim === 'free'
    ? false
    : true;

  return (
    <TagNavigationProvider value={tagNavValue}>
    <div
      className="h-screen w-screen flex flex-col overflow-hidden"
      style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
    >
      <TopBar
        projectTitle={bootstrap?.projectTitle || 'Quillbot Studio'}
        theme={theme}
        onChangeTheme={setTheme}
        leftOpen={leftOpen}
        rightOpen={rightOpen}
        onToggleLeft={() => setLeftOpen((v) => !v)}
        onToggleRight={() => setRightOpen((v) => !v)}
        onOpenQuickOpen={() => setShowQuickOpen(true)}
        onOpenExport={() => {
          setExportInitialChapter(null);
          setShowExport(true);
        }}
        onOpenSettings={() => setShowSettings(true)}
        onLogoClick={() => {
          setShowSettings(false);
          setShowExport(false);
          setShowQuickOpen(false);
        }}
        isDesktop={Boolean(desktopState?.isDesktop)}
        projects={desktopState?.projects || []}
        activeProjectDir={desktopState?.activeProjectDir || null}
        onBackToLibrary={desktopState?.isDesktop ? handleBackToLibrary : undefined}
        onSwitchProject={
          desktopState?.isDesktop
            ? (projectDir) => {
                openDesktopProject(projectDir).catch(() => {});
              }
            : undefined
        }
      />

      <main className="flex-1 min-h-0 overflow-hidden">
        <PanelGroup direction="horizontal" autoSaveId="quillbot-ide-layout-v1">
          {leftOpen && (
            <>
              <Panel id="left-explorer" order={1} defaultSize={22} minSize={15} maxSize={38}>
                <FileExplorer
                  tree={tree}
                  activeFilePath={activeTab && !activeTab.specialKind ? activeTab.path : null}
                  isPaid={isPaid}
                  onOpenFile={openFile}
                  onOpenMemory={openMemoryTab}
                  onOpenBibleGraph={openBibleGraphTab}
                  onOpenBibleEntity={openBibleEntity}
                  onOpenBibleDirectory={openBibleDirectory}
                  onCreateBibleEntity={(kind) => setCreateBibleEntityKind(kind)}
                  onDeleteBibleEntity={handleDeleteBibleEntity}
                  onCreateFile={handleCreateFile}
                  onCreateChapter={handleCreateChapter}
                  onOpenChapterWizard={(chapterNum, mode) => {
                    client
                      .startWizard(chapterNum, mode)
                      .then((res) => setWizardState(res.state))
                      .catch((err) => {
                        appendTimeline({
                          kind: 'log',
                          level: 'error',
                          content: `Could not open Chapter Wizard: ${err?.message || 'Error'}`
                        });
                      });
                  }}
                  onRenameChapter={async (chapterNum, newTitle) => {
                    const res = await client.renameChapter(chapterNum, newTitle);
                    await refreshTreeAndStatus();
                    await syncOpenTabsWithDisk(res.changedPaths || []);
                  }}
                  onRenameEntry={handleRenameEntry}
                  onDeleteEntry={handleDeleteEntry}
                  onUploadReference={handleUploadReference}
                  onExportChapter={(chNum) => {
                    setExportInitialChapter(chNum);
                    setShowExport(true);
                  }}
                  onTriggerCommand={triggerCommand}
                />
              </Panel>
              <PanelResizeHandle
                className="w-1 transition-colors hover:bg-[var(--accent)]"
                style={{ background: 'var(--border)' }}
              />
            </>
          )}

          <Panel id="center-editor" order={2} defaultSize={leftOpen && rightOpen ? 48 : 70} minSize={30}>
            <EditorPane
              tabs={tabs}
              activeTabId={activeTabId}
              activeBeat={bootstrap?.activeBeat ?? 1}
              theme={theme}
              focusMode={!leftOpen && !rightOpen}
              autosaveEnabled={autosaveEnabled}
              onToggleAutosave={() => setAutosaveEnabled((v) => !v)}
              onToggleFocusMode={() => {
                if (!leftOpen && !rightOpen) {
                  setLeftOpen(true);
                  setRightOpen(true);
                } else {
                  setLeftOpen(false);
                  setRightOpen(false);
                }
              }}
              onSelectTab={setActiveTabId}
              onCloseTab={handleCloseTab}
              onChangeTabContent={handleChangeTabContent}
              onChangeTabViewMode={handleChangeTabViewMode}
              onSaveTab={handleSaveTab}
              onResolveExternalConflict={handleResolveExternalConflict}
              onSubmitSpecialTab={handleSubmitSpecialTab}
              onSelectionChange={setSelection}
              onTriggerCommand={triggerCommand}
              onOpenFullFile={(relPath) => openFile(relPath)}
              onOpenBibleEntity={openBibleEntity}
              onOpenTag={handleOpenTag}
              knownTagKeys={knownTagKeys}
              onSuggestTags={client.fetchTagSuggestions}
              pendingJumpLine={pendingJumpLine}
              onClearJumpLine={() => setPendingJumpLine(null)}
              bibleDirectoryApi={{
                characters: tree?.characters?.entries || [],
                locations: tree?.locations?.entries || [],
                readFile: client.readFile,
                createEntity: (kind) => {
                  setCreateBibleEntityPrefill({ source: 'explorer' });
                  setCreateBibleEntityKind(kind);
                },
                deleteEntity: handleDeleteBibleEntity,
                fetchIgnored: client.fetchIgnoredEntities,
                restoreIgnored: client.removeIgnoredEntity
              }}
              bibleGraphApi={{
                fetchGraph: client.fetchBibleGraph,
                saveLayout: client.saveBibleGraphLayout,
                manageLink: async (payload) => {
                  const res = await client.manageBibleGraphLink(payload);
                  if (res.applied?.changed) {
                    await refreshTreeAndStatus();
                    if (res.applied.filePath) {
                      await syncOpenTabsWithDisk([res.applied.filePath]);
                    }
                  }
                  return res;
                },
                deleteEntity: handleDeleteBibleEntity,
                startOkfTagging: () => {
                  setRippleSession({
                    mode: 'at_tag',
                    trigger: {
                      kind: 'characters',
                      name: 'Convert to @tags',
                      filePath: 'story-bible/',
                      content: ''
                    },
                    depth: 0,
                    visitedKeys: []
                  });
                }
              }}
              memoryApi={{
                fetchMemory: client.fetchMemoryGraph,
                saveLayout: client.saveMemoryLayout,
                saveBeat: async (payload) => {
                  const res = await client.saveMemoryBeat(payload);
                  refreshTreeAndStatus();
                  return res;
                },
                saveStorySection: async (payload) => {
                  const res = await client.saveMemoryStorySection(payload);
                  refreshTreeAndStatus();
                  return res;
                },
                saveRaw: async (payload) => {
                  const res = await client.saveMemoryRawFile(payload);
                  refreshTreeAndStatus();
                  return res;
                }
              }}
              onInlineAssist={(payload, onProgress, signal) =>
                client.runInlineAssistStream(payload, onProgress || (() => {}), signal)
              }
              onCommitInlineAssist={async (tabId, nextContent, meta?: { originalText?: string; finalText?: string; instruction?: string; mode?: InlineAssistMode }) => {
                await handleCommitInlineAssist(tabId, nextContent);
                if (meta?.finalText && meta?.instruction && bootstrap?.config?.generation?.enableTasteLearning !== false) {
                  client.learnTaste({
                    path: activeTab?.path || '',
                    scope: 'writing',
                    changeKind: 'inline_assist_approve',
                    beforeContent: meta.originalText || '',
                    afterContent: meta.finalText,
                    feedbackText: meta.instruction,
                    contextLabel: `Inline ${meta.mode || 'assist'}`
                  }).catch(() => {});
                }
              }}
              onAuditCritic={client.runEditorCritic}
              onRunButterfly={({ chapterNum, beatNum, fileType, content }) => {
                setButterflyStatus(`Running Butterfly Check from Ch ${chapterNum} Beat ${beatNum}…`);
                client
                  .runButterflyCheckStream(
                    { chapterNum, beatNum, fileType, afterContent: content },
                    (evt) => {
                      if (evt.message) setButterflyStatus(evt.message);
                    }
                  )
                  .then((res) => {
                    setButterflyStatus(null);
                    setButterflyResult(res);
                    setButterflyDismissed(new Set());
                    setButterflyResolved(new Set());
                  })
                  .catch((err) => {
                    setButterflyStatus(null);
                    appendTimeline({ kind: 'log', level: 'error', content: `Butterfly Check failed: ${err?.message || 'Error'}` });
                  });
              }}
              pendingJumpBeat={pendingJumpBeat}
              onHandledJump={() => setPendingJumpBeat(null)}
            />
          </Panel>

          {rightOpen && (
            <>
              <PanelResizeHandle
                className="w-1 transition-colors hover:bg-[var(--accent)]"
                style={{ background: 'var(--border)' }}
              />
              <Panel id="right-chat" order={3} defaultSize={30} minSize={20} maxSize={45}>
                <ChatSidebar
                  timeline={timeline}
                  isRunning={isRunning}
                  runningCommand={runningCommand}
                  spinnerText={spinnerText}
                  pendingPrompt={pendingPrompt}
                  pendingReview={pendingReview}
                  editedDraftOverride={editedDraftOverride}
                  cooldown={cooldown}
                  waitingDocTitle={waitingDocTitle}
                  activeTab={activeTab}
                  selection={selection}
                  tree={tree}
                  activeSessionId={bootstrap?.activeSessionId || 'current'}
                  archivedSessions={bootstrap?.archivedSessions || []}
                  quota={bootstrap?.quota || null}
                  onSendMessage={handleSendMessage}
                  onRespondPrompt={handleRespondPrompt}
                  onSkipCooldown={(reqId) => client.sendWs('cooldown:skip', { requestId: reqId })}
                  onCancelWorkflow={() => client.sendWs('workflow:cancel', {})}
                  onOpenCenterEdit={handleOpenCenterEdit}
                  onOpenFileCitation={(relPath) => openFile(relPath)}
                  onNewSession={() => client.startNewSession()}
                  onArchiveSession={() => client.archiveSession()}
                  onLoadSession={(filename) => client.loadSession(filename)}
                  onOpenExport={() => {
                    setExportInitialChapter(null);
                    setShowExport(true);
                  }}
                />
              </Panel>
            </>
          )}
        </PanelGroup>
      </main>

      <StatusBar
        status={bootstrap}
        usage={bootstrap?.usage || null}
        wsConnected={client.wsConnected}
        wizardState={wizardState}
        onChangeTierSimulation={async (mode) => {
          const updated = await client.setTierSimulation(mode);
          setBootstrap(updated);
          await refreshTreeAndStatus();
        }}
        onOpenSettings={() => setShowSettings(true)}
        onRestoreWizard={() => {
          client
            .navigateWizard({ minimized: false })
            .then((res) => setWizardState(res.state))
            .catch(() => {});
        }}
        presentStatus={(() => {
          if (!tree) return '';
          if (!bootstrap?.hasStoryBible) return 'Setup · No Story Bible yet';
          const activeChNum = tree.activeChapter || 1;
          const activeCh = tree.chapters.find((c) => c.num === activeChNum) || tree.chapters[tree.chapters.length - 1] || null;
          if (!activeCh || activeCh.plannedBeats.length === 0) return `Ch ${activeChNum} · Needs plan`;
          const writtenSet = new Set(activeCh.writtenBeatNums || []);
          const nextUnwritten = activeCh.plannedBeats.find((b) => !writtenSet.has(b.num));
          if (nextUnwritten) return `Ch ${activeCh.num} · Beat ${nextUnwritten.num} planned · Ready to write`;
          return `Ch ${activeCh.num} · ${activeCh.writtenBeatNums.length} beat(s) written`;
        })()}
        onSync={() => client.triggerSync()}
        onRefreshStatus={refreshStatusOnly}
      />

      {/* Post-Edit Butterfly Prompt (never burns tokens automatically) */}
      {butterflySuggest && !butterflyResult && !butterflyStatus && (
        <div
          className="fixed bottom-12 left-5 z-40 max-w-sm rounded-lg border shadow-xl p-3 text-xs space-y-2"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
        >
          <div className="font-semibold">
            Run Butterfly Check after editing Ch {butterflySuggest.chapterNum} Beat {butterflySuggest.beatNum}?
          </div>
          <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
            Scans earlier and later beats via <code>.condensed/</code> for ripple conflicts.
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setButterflySuggest(null)}
              className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              Skip
            </button>
            <button
              type="button"
              onClick={() => {
                const target = butterflySuggest;
                setButterflySuggest(null);
                setButterflyStatus(`Scanning ripples from Ch ${target.chapterNum} Beat ${target.beatNum}…`);
                client
                  .runButterflyCheckStream(
                    target,
                    (evt) => {
                      if (evt.message) setButterflyStatus(evt.message);
                    }
                  )
                  .then((res) => {
                    setButterflyStatus(null);
                    setButterflyResult(res);
                    setButterflyDismissed(new Set());
                    setButterflyResolved(new Set());
                  })
                  .catch((err) => {
                    setButterflyStatus(null);
                    appendTimeline({ kind: 'log', level: 'error', content: `Butterfly Check failed: ${err?.message || 'Error'}` });
                  });
              }}
              className="px-2.5 py-1 rounded text-[11px] font-medium"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Run Butterfly Check
            </button>
          </div>
        </div>
      )}

      {butterflyStatus && (
        <div
          className="fixed bottom-12 left-5 z-40 max-w-sm rounded-lg border shadow-xl px-3 py-2 text-xs flex items-center gap-2"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
        >
          <span className="w-2 h-2 rounded-full animate-pulse" style={{ background: 'var(--accent)' }} />
          <span>{butterflyStatus}</span>
        </div>
      )}

      {butterflyResult && (
        <div className="fixed bottom-12 left-5 z-40 w-[min(460px,calc(100vw-40px))]">
          <ButterflyCard
            result={butterflyResult}
            dismissedIds={butterflyDismissed}
            resolvedIds={butterflyResolved}
            onIgnore={(id) => setButterflyDismissed((prev) => new Set(prev).add(id))}
            onJumpManual={(issue: ButterflyIssue) => {
              const padded = String(issue.chapterNum).padStart(2, '0');
              const relPath = `project/chapter-${padded}/${issue.fileType}.md`;
              openFile(relPath).then(() => {
                setPendingJumpBeat({ path: relPath, beatNum: issue.beatNum });
              });
            }}
            onFixWithAi={(issue: ButterflyIssue) => {
              const cmd = issue.fileType === 'plan'
                ? `/plan ${issue.chapterNum} ${issue.beatNum}${issue.fixPrompt ? ` ${issue.fixPrompt}` : ''}`
                : `/write ${issue.chapterNum} ${issue.beatNum}${issue.fixPrompt ? ` ${issue.fixPrompt}` : ''}`;
              setButterflyResolved((prev) => new Set(prev).add(issue.id));
              triggerCommand(cmd);
            }}
            onReviewLater={async (res) => {
              try {
                const saved = await client.saveButterflyReport(res);
                appendTimeline({
                  kind: 'assistant',
                  content: saved.markdown
                });
                appendTimeline({
                  kind: 'log',
                  level: 'success',
                  content: `Saved Butterfly Report to \`${saved.relativePath}\``
                });
                setButterflyResult(null);
              } catch (err: any) {
                appendTimeline({ kind: 'log', level: 'error', content: `Failed to save report: ${err?.message || 'Error'}` });
              }
            }}
            onClose={() => setButterflyResult(null)}
          />
        </div>
      )}

      <TasteToast
        suggestion={tasteSuggestion}
        lesson={tasteLesson}
        loading={tasteLoading}
        onAcceptSuggestion={async (s) => {
          setTasteLoading(true);
          try {
            await client.learnTaste({
              path: s.path,
              scope: s.scope,
              changeKind: 'manual_save',
              beforeContent: s.beforeContent,
              afterContent: s.afterContent,
              contextLabel: s.path
            });
            setTasteSuggestion(null);
          } finally {
            setTasteLoading(false);
          }
        }}
        onDismissSuggestion={() => setTasteSuggestion(null)}
        onDismissLesson={() => setTasteLesson(null)}
        onUndoLesson={async (lessonId) => {
          await client.undoTasteLesson(lessonId);
          setTasteLesson(null);
          refreshTreeAndStatus();
          syncOpenTabsWithDisk(['.quillbot/author-taste.md']);
        }}
        onSaveEditedLesson={async (payload) => {
          await client.updateTasteEntry(payload);
          setTasteLesson((prev) =>
            prev && prev.lessonId === payload.lessonId
              ? { ...prev, intent: payload.intent, tasteLesson: payload.tasteLesson }
              : prev
          );
          syncOpenTabsWithDisk(['.quillbot/author-taste.md']);
        }}
      />

      {showOnboarding && bootstrap && (
        <OnboardingModal
          bootstrap={bootstrap}
          onClose={() => setShowOnboarding(false)}
          onFetchApiKey={client.fetchApiKey}
          onProbeKey={client.probeGroqKey}
          onSaveConfig={handleSaveConfig}
          onLaunchInit={() => triggerCommand('/init')}
        />
      )}

      {showSettings && bootstrap && (
        <ControlCenterModal
          mode="project"
          theme={theme}
          bootstrap={bootstrap}
          desktopState={desktopState}
          setupProgress={setupProgress}
          ollamaBootStatus={desktopOllamaStatus}
          autosaveEnabled={autosaveEnabled}
          onToggleAutosave={() => setAutosaveEnabled((v) => !v)}
          onClose={() => setShowSettings(false)}
          onSaveProjectConfig={handleSaveConfig}
          onSaveGlobalDefaults={desktopState?.isDesktop ? client.saveGlobalDefaults : undefined}
          onRefreshDependencies={desktopState?.isDesktop ? client.fetchDesktopDependencies : undefined}
          onRunSetup={desktopState?.isDesktop ? client.runDesktopDependencySetup : undefined}
          onFetchProviders={client.fetchProviders}
          onProbeProvider={client.probeProvider}
          onFetchProviderModels={client.fetchProviderModels}
          onRefreshPricing={client.refreshPricingCatalog}
          onFetchProjectUsage={client.fetchUsageLedger}
          onFetchAllProjectsUsage={desktopState?.isDesktop ? client.fetchDesktopUsage : undefined}
          onResetSessionUsage={client.resetSessionUsage}
          onChangeTierSimulation={async (nextMode) => {
            const updated = await client.setTierSimulation(nextMode);
            setBootstrap(updated);
            if (desktopState?.isDesktop) {
              await client.setDesktopTierSimulation(nextMode).catch(() => {});
            }
            await refreshTreeAndStatus();
          }}
        />
      )}

      {showExport && (
        <ExportModal
          chapters={tree?.chapters || []}
          initialChapter={exportInitialChapter}
          onClose={() => {
            setShowExport(false);
            setExportInitialChapter(null);
          }}
          onExport={client.exportManuscript}
          onOpenFile={(relPath) => openFile(relPath)}
        />
      )}

      {showQuickOpen && (
        <QuickOpenModal
          tree={tree}
          onSelectFile={(relPath, opts) => {
            openFile(relPath).then(() => {
              if (opts?.line !== undefined || opts?.beatNum !== undefined) {
                setPendingJumpBeat({
                  path: relPath.replace(/\\/g, '/'),
                  line: opts.line,
                  beatNum: opts.beatNum
                });
              }
            });
          }}
          onSelectBibleEntity={(kind, name) => openBibleEntity(kind, name)}
          onSearch={(params) => client.searchWorkspace(params)}
          onClose={() => setShowQuickOpen(false)}
        />
      )}

      {createBibleEntityKind && (
        <BibleEntryCreateModal
          kind={createBibleEntityKind}
          initialValues={createBibleEntityPrefill || undefined}
          onClose={() => {
            setCreateBibleEntityKind(null);
            setCreateBibleEntityPrefill(null);
          }}
          onGenerate={(payload) => client.generateBibleEntity(payload)}
          onSave={async (payload) => {
            const saved = await client.saveBibleEntity(payload);
            const meta = createBibleEntityPrefill;
            await refreshTreeAndStatus();
            if (meta?.source === 'wizard') {
              try {
                const res = await client.resolveWizardMissingEntity({
                  kind: saved.kind,
                  name: saved.name,
                  resolution: 'added'
                });
                if (res.state) setWizardState(res.state);
              } catch {}
            } else if (meta?.source !== 'ripple') {
              await openBibleEntity(saved.kind, saved.name);
            }
            const nextDepth = meta?.depth ?? 0;
            const entityKey = `${saved.kind}:${saved.name.toLowerCase().replace(/\s+/g, ' ').trim()}`;
            const nextVisited = Array.from(new Set([...(meta?.visitedKeys || []), entityKey]));
            setRippleSession({
              mode: 'add',
              trigger: {
                kind: saved.kind,
                name: saved.name,
                filePath: saved.filePath,
                content: saved.content || payload.content
              },
              depth: nextDepth,
              visitedKeys: nextVisited,
              fromWizard: meta?.source === 'wizard'
            });
            setCreateBibleEntityPrefill(null);
            return saved;
          }}
        />
      )}

      {rippleSession && (
        <BibleRippleModal
          key={`${rippleSession.mode}:${rippleSession.trigger.kind}:${rippleSession.trigger.name}:${rippleSession.depth}`}
          mode={rippleSession.mode}
          trigger={rippleSession.trigger}
          depth={rippleSession.depth}
          maxDepth={3}
          visitedKeys={rippleSession.visitedKeys}
          theme={theme}
          onScan={(payload) => client.scanBibleRipple(payload)}
          onPropose={(payload, onProgress, signal) => client.proposeBibleRippleStream(payload, onProgress, signal)}
          onApply={async (payload) => {
            const res = await client.applyBibleRipple(payload);
            if (res.changed) {
              await refreshTreeAndStatus();
              await syncOpenTabsWithDisk([res.filePath]);
            }
            return res;
          }}
          onDismissEntity={async (kind, name) => {
            await client.addIgnoredEntity(kind, name);
            if (rippleSession.fromWizard) {
              try {
                const ws = await client.fetchWizardState();
                if (ws.state) setWizardState(ws.state);
              } catch {}
            }
          }}
          onQuickAddDiscovered={(ent, nextDepth, nextVisitedKeys) => {
            setRippleSession(null);
            setCreateBibleEntityPrefill({
              name: ent.name,
              description: ent.context,
              source: 'ripple',
              depth: nextDepth,
              visitedKeys: nextVisitedKeys
            });
            setCreateBibleEntityKind(ent.kind);
          }}
          onClose={() => {
            setRippleSession(null);
            void refreshTreeAndStatus();
          }}
        />
      )}

      {wizardState && wizardState.active && (
        <ChapterWizardModal
          state={wizardState}
          onSubmitFoundation={async (payload) => {
            const res = await client.submitWizardFoundation(payload);
            setWizardState(res.state);
          }}
          onSubmitBeat={async (payload) => {
            const res = await client.submitWizardBeat(payload);
            setWizardState(res.state);
          }}
          onFinishPlan={async (payload) => {
            const res = await client.finishWizardPlan(payload);
            setWizardState(res.state);
          }}
          onSubmitClarifications={async (payload) => {
            const res = await client.submitWizardClarifications(payload);
            setWizardState(res.state);
          }}
          onUpdateFoundationDraft={async (payload) => {
            const res = await client.updateWizardFoundationDraft(payload);
            setWizardState(res.state);
          }}
          onUpdateBeatPlanDraft={async (payload) => {
            const res = await client.updateWizardBeatPlanDraft(payload);
            setWizardState(res.state);
          }}
          onRetryBeatPlan={async (payload) => {
            const res = await client.retryWizardBeatPlan(payload);
            setWizardState(res.state);
          }}
          onQuickAddEntity={(ent) => {
            setCreateBibleEntityPrefill({
              name: ent.name,
              role: ent.suggestedRole || '',
              description: ent.context || '',
              source: 'wizard',
              depth: 0,
              visitedKeys: []
            });
            setCreateBibleEntityKind(ent.kind);
          }}
          onResolveMissingEntity={async (payload) => {
            const res = await client.resolveWizardMissingEntity(payload);
            if (res.state) setWizardState(res.state);
          }}
          onSavePlanOnly={async () => {
            const res = await client.saveWizardPlanOnly();
            setWizardState(res.state);
            await refreshTreeAndStatus();
          }}
          onApprovePlan={async () => {
            const res = await client.approveWizardPlan();
            setWizardState(res.state);
            await refreshTreeAndStatus();
          }}
          onApprovePlanForQuestions={async () => {
            const res = await client.approveWizardPlanForQuestions();
            setWizardState(res.state);
            await refreshTreeAndStatus();
          }}
          onUpdateBeatWriteDraft={async (payload) => {
            const res = await client.updateWizardBeatWriteDraft(payload);
            setWizardState(res.state);
          }}
          onAcceptAllBeats={async (drafts) => {
            const res = await client.acceptAllWizardBeats(drafts);
            setWizardState(res.state);
            await refreshTreeAndStatus();
          }}
          onRegenerateLaterBeats={async (fromBeatNum) => {
            const res = await client.regenerateLaterWizardBeats(fromBeatNum);
            setWizardState(res.state);
          }}
          onRetryBeatWrite={async (payload) => {
            const res = await client.retryWizardBeatWrite(payload);
            setWizardState(res.state);
          }}
          onRegenerateStale={async (beatNum) => {
            const res = await client.regenerateStaleWizardBeat(beatNum);
            setWizardState(res.state);
          }}
          onDismissStale={async (beatNum) => {
            const res = await client.dismissStaleWizardBeat(beatNum);
            setWizardState(res.state);
          }}
          onNavigate={async (payload) => {
            const res = await client.navigateWizard(payload);
            setWizardState(res.state);
          }}
          onSkipCooldown={async () => {
            const res = await client.skipWizardCooldown();
            setWizardState(res.state);
          }}
          onClose={async (cancelPending = false, deleteUnsavedDraftFolder = false) => {
            const res = await client.closeWizard(cancelPending, deleteUnsavedDraftFolder);
            setWizardState(cancelPending ? null : res.state);
            await refreshTreeAndStatus();
          }}
          onOpenFile={(relPath) => openFile(relPath)}
          onExportChapter={(chNum) => {
            setExportInitialChapter(chNum);
            setShowExport(true);
          }}
        />
      )}
    </div>
    </TagNavigationProvider>
  );
}
