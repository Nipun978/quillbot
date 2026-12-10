export type ThemeMode =
  | 'vesper'
  | 'github-dark'
  | 'obsidian'
  | 'nord'
  | 'light'
  | 'paper'
  | 'github-light'
  | 'notion-light';

export interface ThemeMeta {
  id: ThemeMode;
  label: string;
  group: 'dark' | 'light';
  swatches: [string, string, string];
}

export const THEME_OPTIONS: ThemeMeta[] = [
  { id: 'vesper', label: 'Vesper Dark', group: 'dark', swatches: ['#101010', '#ffc799', '#99ffe4'] },
  { id: 'github-dark', label: 'GitHub Dark', group: 'dark', swatches: ['#0d1117', '#58a6ff', '#ffa657'] },
  { id: 'obsidian', label: 'Obsidian Dark', group: 'dark', swatches: ['#1b1b1f', '#c084fc', '#60a5fa'] },
  { id: 'nord', label: 'Nord Night', group: 'dark', swatches: ['#242933', '#88c0d0', '#ebcb8b'] },
  { id: 'light', label: 'Daylight', group: 'light', swatches: ['#ffffff', '#6d28d9', '#0891b2'] },
  { id: 'paper', label: 'Warm Paper', group: 'light', swatches: ['#faf6ee', '#7c2d12', '#0e7490'] },
  { id: 'github-light', label: 'GitHub Light', group: 'light', swatches: ['#f6f8fa', '#0969da', '#8250df'] },
  { id: 'notion-light', label: 'Notion Light', group: 'light', swatches: ['#fbfbfa', '#e16259', '#0b6e99'] }
];

export function isDarkTheme(theme: ThemeMode): boolean {
  return theme === 'vesper' || theme === 'github-dark' || theme === 'obsidian' || theme === 'nord';
}

export function normalizeThemeMode(raw: string | null): ThemeMode {
  if (raw === 'dark') return 'vesper';
  if (THEME_OPTIONS.some((t) => t.id === raw)) return raw as ThemeMode;
  return 'vesper';
}

export type RagStatus = 'indexed' | 'stale' | 'omitted-free-tier' | 'untracked';
export type EditorViewMode = 'source' | 'inline' | 'preview' | 'split' | 'diff';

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
  kind: 'text' | 'select' | 'references';
  message: string;
  defaultValue?: string;
  allowBack?: boolean;
  multiline?: boolean;
  placeholder?: string;
  mask?: boolean;
  showBackHint?: boolean;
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

export interface ChatTimelineEntry {
  id: string;
  kind: 'user' | 'assistant' | 'log' | 'critic' | 'stream';
  content: string;
  level?: string;
  citations?: string[];
  improvisedQuery?: string;
  contextBadges?: string[];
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
