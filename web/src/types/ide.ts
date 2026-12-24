export type ThemeMode = 'quillbot-dark' | 'quillbot-light';

export interface ThemeMeta {
  id: ThemeMode;
  label: string;
  group: 'dark' | 'light';
  swatches: [string, string, string];
}

export const THEME_OPTIONS: ThemeMeta[] = [
  { id: 'quillbot-dark', label: 'Quillbot Dark', group: 'dark', swatches: ['#101010', '#F5B461', '#99FFE4'] },
  { id: 'quillbot-light', label: 'Quillbot Light', group: 'light', swatches: ['#FCFCFB', '#B86A14', '#115E59'] }
];

export function isDarkTheme(theme: ThemeMode): boolean {
  return theme === 'quillbot-dark';
}

export function normalizeThemeMode(raw: string | null): ThemeMode {
  if (raw === 'quillbot-light' || raw === 'light' || raw === 'paper' || raw === 'github-light' || raw === 'notion-light') {
    return 'quillbot-light';
  }
  return 'quillbot-dark';
}

export type RagStatus = 'indexed' | 'stale' | 'omitted-free-tier' | 'untracked';
export type EditorViewMode = 'source' | 'inline' | 'preview' | 'diff';

export type InlineAssistMode = 'quick_write' | 'rewrite' | 'expand';

export interface InlineAssistRequest {
  mode: InlineAssistMode;
  path: string;
  content: string;
  selectionStart: number;
  selectionEnd: number;
  selectedText?: string;
  instruction: string;
  currentDraft?: string;
  round?: number;
}

export interface InlineAssistResponse {
  mode: InlineAssistMode;
  proposal: string;
  citedFiles: string[];
  beatNum: number;
  round: number;
}

export interface InlineAssistProgressEvent {
  type: 'status' | 'waiting' | 'result' | 'error' | 'cancelled';
  message?: string;
  remaining?: number;
  total?: number;
  reason?: string;
  data?: InlineAssistResponse;
  error?: string;
}

export interface ButterflyIssue {
  id: string;
  chapterNum: number;
  beatNum: number;
  direction: 'upstream' | 'downstream' | 'same_chapter';
  fileType: 'chapter' | 'plan';
  severity: 'minor' | 'major';
  conflict: string;
  evidence?: string;
  suggestedFix?: string;
  fixPrompt?: string;
  status?: 'open' | 'ignored' | 'fixed';
}

export interface ButterflyResult {
  editedChapter: number;
  editedBeat: number;
  fileType: 'chapter' | 'plan';
  wavesScanned: number;
  skippedChapters: number[];
  issues: ButterflyIssue[];
}

export interface CriticAuditResponse {
  chapterNum: number;
  beatNum: number;
  beatTitle?: string;
  kind?: 'prose' | 'plan';
  passed: boolean;
  severity: string;
  skipped?: boolean;
  skipReason?: string;
  checklist?: Record<string, boolean>;
  issues: CriticIssue[];
}

export interface TasteSuggestion {
  path: string;
  scope: 'writing' | 'planning';
  changedWords: number;
  diffPreview?: string;
  beforeContent: string;
  afterContent: string;
}

export interface TasteLessonNotice {
  lessonId: string;
  scope: 'writing' | 'planning';
  sourcePath?: string;
  intent: string;
  tasteLesson: string;
  exactChanges?: Array<{ category: string; before: string; after: string }>;
  autonomous?: boolean;
}

export interface SelectionAnchorCoords {
  top: number;
  bottom: number;
  left: number;
  from: number;
  to: number;
  text: string;
}

export interface WorkspaceFileNode {
  type: 'file' | 'dir';
  name: string;
  path: string;
  size?: number;
  mtimeMs?: number;
  wordCount?: number;
  ragStatus?: RagStatus;
  authorityTier?: number | null;
  children?: WorkspaceFileNode[];
}

export interface ChapterBeatSummary {
  num: number;
  title?: string;
  characters?: string;
  setting?: string;
  wordCount?: number;
  preview?: string;
  planningCreativity?: string;
}

export interface ChapterEntry {
  num: number;
  dirName: string;
  path: string;
  title: string;
  proseWords: number;
  plannedBeats: ChapterBeatSummary[];
  writtenBeatNums: number[];
  files: WorkspaceFileNode[];
}

export interface WorkspaceTree {
  storyBible: WorkspaceFileNode[];
  chapters: ChapterEntry[];
  condensed: WorkspaceFileNode[];
  exports: WorkspaceFileNode[];
  instructionsFile: WorkspaceFileNode | null;
  authorTasteFile?: WorkspaceFileNode | null;
  rawTree: WorkspaceFileNode[];
  activeChapter: number;
  activeBeat: number;
}

export interface MaskedConfig {
  projectTitle: string;
  writingStyle: string;
  enhancedWritingStyle: string;
  hasGroqApiKey: boolean;
  groqApiKeyMasked: string;
  apiTier: 'free' | 'paid' | 'developer';
  cooldownSeconds: number;
  models: { small: string; large: string };
  ollama: { baseUrl: string; embeddingModel: string; embeddingDimensions: number };
  rag: {
    chunkSizeTokens: number;
    chunkOverlapTokens: number;
    vectorTopK: number;
    bm25TopK: number;
    rerankTopK: number;
    rerankerModel: string;
    rrfK: number;
  };
  generation: {
    defaultReasoningEffort: 'low' | 'medium' | 'high';
    defaultPlanningCreativity: string;
    planningCreativity: string;
    temperaturePlan: number;
    temperatureWrite: number;
    temperatureSummaries: number;
    continuityTailWords: number;
    slidingChatWindowTurns: number;
    enableContinuityCritic: boolean;
    enablePlanCritic?: boolean;
    defaultWriteGranularity?: 'full_beat' | 'step_by_step' | 'skeleton_first';
    enableTasteLearning?: boolean;
  };
  defaultPlanningCreativity: string;
  editor: string;
}

export interface QuotaModelInfo {
  model: string;
  label: string;
  limitTpm: number;
  usedTpm: number;
  remainingTpm: number;
  resetTokens?: string;
  limitTpd: number | null;
  usedTpd: number;
  remainingTpd: number | null;
  limitRpm: number;
  usedRpm: number;
  remainingRpm: number;
  limitRpd: number | null;
  usedRpd: number;
  remainingRpd: number | null;
  resetRequests?: string;
}

export interface QuotaDashboard {
  tier: string;
  isPaid: boolean;
  isUncapped?: boolean;
  dailyRemainingPct: number;
  bottleneckModel?: string | null;
  bottleneckMetric?: string | null;
  models: QuotaModelInfo[];
}

export interface ConversationTurn {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp?: string;
}

export interface ConversationSession {
  id: string;
  createdAt?: string;
  updatedAt?: string;
  rollingSummary: string;
  turns: ConversationTurn[];
  timeline?: ChatTimelineEntry[];
}

export interface ArchivedSessionSummary {
  filename: string;
  id: string;
  createdAt: string | null;
  updatedAt: string | null;
  turnCount: number;
  hasSummary: boolean;
  preview: string;
}

export interface BootstrapState {
  initialized: boolean;
  hasStoryBible: boolean;
  cwd: string;
  projectTitle: string;
  writingStyle: string;
  enhancedWritingStyle: string;
  reasoningEffort: string;
  planningCreativity: string;
  activeChapter: number;
  activeBeat: number;
  activeSessionId: string;
  trackedFilesCount: number;
  lanceDbChunks: number;
  isSyncing: boolean;
  models: { small: string; large: string };
  ollama: {
    baseUrl?: string;
    embeddingModel?: string;
    status: { ok: boolean; error?: string; dimensions?: number };
  };
  quota: QuotaDashboard | null;
  config: MaskedConfig;
  conversation: ConversationSession | null;
  archivedSessions: ArchivedSessionSummary[];
}

export interface OpenTab {
  id: string;
  path: string;
  name: string;
  content: string;
  savedContent: string;
  mtimeMs?: number;
  wordCount: number;
  fileKind?: 'plan' | 'chapter' | 'story-bible' | 'condensed' | 'markdown';
  beats?: ChapterBeatSummary[];
  planHeader?: {
    title: string;
    chapterSummary: string;
    chapterInstructions: string;
    planningCreativity: string;
  };
  viewMode: EditorViewMode;
  externalConflict?: { diskContent: string; mtimeMs?: number } | null;
  // Special ephemeral workflow tabs (Clarifications, Direct Document Edit, or Inline Review Edit)
  specialKind?: 'review-edit' | 'clarifications' | 'document-edit';
  specialRequestId?: string;
  specialTitle?: string;
  specialHelpText?: string;
  previousContent?: string;
  targetPath?: string;
}

export interface CriticChecklist {
  planFollowed: boolean;
  authorVisionMet: boolean;
  instructionsFollowed: boolean;
  grammarCorrect: boolean;
}

export interface CriticIssue {
  type?: string;
  category?: string;
  description: string;
  quote?: string;
  fixSuggestion?: string;
}

export interface PromptRequestData {
  sessionId: string;
  requestId: string;
  kind: 'text' | 'select' | 'references' | 'clarification_step' | 'preflight';
  message: string;
  title?: string;
  intent?: string;
  targetLabel?: string;
  contextFiles?: string[];
  defaultValue?: string;
  allowBack?: boolean;
  multiline?: boolean;
  placeholder?: string;
  mask?: boolean;
  showBackHint?: boolean;
  index?: number;
  total?: number;
  beatNum?: number;
  beatTitle?: string;
  qLabel?: string;
  question?: string;
  choices?: Array<{
    name: string;
    value: unknown;
    disabled?: boolean;
    disabledReason?: string;
    description?: string;
  }>;
}

export interface ReviewRequestData {
  sessionId: string;
  requestId: string;
  draftContent: string;
  previousContent?: string;
  targetPath?: string;
  itemLabel: string;
  allowPause?: boolean;
  allowCreativityChange?: boolean;
  criticIssues: CriticIssue[];
  criticChecklist?: CriticChecklist | null;
  cooldownSeconds: number;
  isPaid: boolean;
  quotaSnapshot?: unknown;
  model?: string;
}

export interface DocumentEditRequestData {
  sessionId: string;
  requestId: string;
  kind: string;
  title: string;
  content: string;
  targetPath?: string;
  helpText?: string;
}

export interface CooldownState {
  sessionId: string;
  requestId: string;
  remaining: number;
  total: number;
  isPaid: boolean;
  model?: string;
  reason?: string;
}

export interface EditorContextSelection {
  filePath: string;
  text: string;
  startLine: number;
  endLine: number;
}

export interface AgentPlanStep {
  id: string;
  label: string;
  status: 'pending' | 'in_progress' | 'waiting_approval' | 'done' | 'skipped' | 'failed';
  detail?: string;
}

export interface AgentPlanState {
  planId: string;
  title: string;
  intent: string;
  summary?: string;
  steps: AgentPlanStep[];
}

export interface ChatTimelineEntry {
  id: string;
  kind: 'user' | 'assistant' | 'log' | 'critic' | 'stream' | 'agent-plan';
  content: string;
  level?: string;
  citations?: string[];
  improvisedQuery?: string;
  contextBadges?: string[];
  agentPlan?: AgentPlanState;
  criticReport?: {
    chapterNum: number;
    beatNum: number;
    passed: boolean;
    severity: string;
    skipped?: boolean;
    skipReason?: string;
    missingCanon?: boolean;
    checklist?: CriticChecklist;
    issues: CriticIssue[];
  };
  streamLabel?: string;
  isStreaming?: boolean;
  tpmInfo?: {
    model: string;
    usedTpm: number;
    limitTpm: number;
    remainingTpm: number;
    tokensUsed?: number;
  };
  timestamp: string;
}

export interface DependencyCheckStatus {
  checkedAt: string;
  platform: string;
  runtime: {
    ok: boolean;
    nodeVersion: string;
    error?: string;
  };
  ollama: {
    isLocal: boolean;
    baseUrl: string;
    installed: boolean;
    binaryPath: string | null;
    running: boolean;
    embeddingModel: string;
    embeddingModelReady: boolean;
    availableModels: string[];
  };
  reranker: {
    modelId: string;
    cached: boolean;
  };
  groq: {
    configured: boolean;
    probe?: {
      valid: boolean;
      tier?: string;
      limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
      error?: string;
    } | null;
  };
  ragReady: boolean;
  allReady: boolean;
}

export interface LibraryProjectSummary {
  id: string;
  slug: string;
  dir: string;
  title: string;
  writingStyle: string;
  apiTier: string;
  chaptersCount: number;
  wordCount: number;
  activeChapter: number;
  activeBeat: number;
  hasStoryBible: boolean;
  configured: boolean;
  isExternal: boolean;
  pendingInitSynopsis?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DesktopState {
  isDesktop: boolean;
  hasElectronBridge: boolean;
  activeLibraryDir: string;
  recentLibraries: string[];
  activeProjectDir: string | null;
  projects: LibraryProjectSummary[];
  setupCompleted: boolean;
  skippedOllama: boolean;
  hasGroqApiKey: boolean;
  groqApiKeyMasked: string;
  apiTier: string;
  ollama: {
    baseUrl: string;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  models: {
    small: string;
    large: string;
  };
  dependencyStatus: DependencyCheckStatus;
}

export interface DesktopSetupProgress {
  step: string;
  status: 'running' | 'done' | 'error';
  percent?: number;
  message: string;
}
