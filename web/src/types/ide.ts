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

export type BibleEntityKind = 'characters' | 'locations';

export interface BibleEntitySummary {
  id: string;
  name: string;
  wordCount: number;
  headingLevel: number;
}

export interface BibleEntityGroup {
  kind: BibleEntityKind;
  filePath: string;
  exists: boolean;
  ragStatus?: RagStatus;
  entries: BibleEntitySummary[];
}

export interface MissingBibleEntity {
  kind: BibleEntityKind;
  name: string;
  source?: 'deterministic' | 'critic';
  context?: string;
  suggestedRole?: string;
}

export interface IgnoredEntityEntry {
  name: string;
  key: string;
  ignoredAt: string;
}

export interface IgnoredEntitiesState {
  version: number;
  characters: IgnoredEntityEntry[];
  locations: IgnoredEntityEntry[];
}

export type BiblePatchOp = 'replace_line' | 'append_bullet' | 'insert_after' | 'append_section' | 'remove_line';
export type BibleRippleMode = 'add' | 'delete' | 'at_tag' | 'okf_tag';

export interface TagSuggestion {
  kind: 'character' | 'location' | 'plot' | 'lore' | 'custom' | 'file' | 'line';
  label: string;
  insertText: string;
  detail: string;
  filePath: string;
  line: number;
}

export interface TagResolveResult {
  kind: 'bible_entry' | 'heading' | 'file' | 'line' | 'missing';
  raw: string;
  exists: boolean;
  targetKind?: BibleEntityKind | string;
  name?: string;
  heading?: string;
  filePath?: string;
  line?: number;
  endLine?: number;
}

export interface ChapterRefWarning {
  filePath: string;
  beatNums: number[];
  matchCount: number;
  snippet: string;
}

export type StoryBibleNodeKind = 'characters' | 'locations' | 'plot' | 'lore' | 'custom';

export interface StoryBibleGraphNode {
  id: string;
  okfId: string;
  kind: StoryBibleNodeKind;
  type: string;
  name: string;
  tag?: string;
  filePath: string;
  startLine?: number;
  endLine?: number;
  status: string;
  aliases: string[];
  tags: string[];
  hasTags?: boolean;
  hasLegacyBoilerplate?: boolean;
  hasOkfMeta: boolean;
  wordCount: number;
  summary: string;
  headingLevel: number;
}

export interface StoryBibleGraphEdge {
  id: string;
  source: string;
  target: string;
  relation: string;
  sourceKind: 'explicit' | 'inferred';
  rawLink: string;
}

export interface StoryBibleUnresolvedLink {
  sourceId: string;
  sourceName: string;
  filePath: string;
  rawTarget: string;
  relation: string;
}

export interface StoryBibleGraphData {
  nodes: StoryBibleGraphNode[];
  edges: StoryBibleGraphEdge[];
  unresolvedLinks: StoryBibleUnresolvedLink[];
  layout: { nodes: Record<string, { x: number; y: number }> };
  files: string[];
  stats: {
    nodeCount: number;
    edgeCount: number;
    explicitEdgeCount: number;
    inferredEdgeCount: number;
    unresolvedCount: number;
    untaggedCount: number;
    legacyCount?: number;
    untaggedFiles: string[];
  };
}

export interface BibleRippleCandidate {
  filePath: string;
  score: number;
  matchedSections: string[];
  reason: string;
  defaultSelected: boolean;
  sectionCount: number;
}

export interface BibleRipplePatch {
  id: string;
  targetHeading: string;
  operation: BiblePatchOp | string;
  before: string;
  after: string;
  rationale: string;
  valid: boolean;
  rejectReason?: string;
  previewBefore: string;
  previewAfter: string;
}

export interface BibleRippleProposal {
  targetFilePath: string;
  mtimeMs: number;
  excludedHeading: string;
  originalContent: string;
  patches: BibleRipplePatch[];
  validPatches: BibleRipplePatch[];
  rejectedPatches: BibleRipplePatch[];
  previewFullContent: string;
}

export interface BibleRippleDiscoveredEntity {
  kind: BibleEntityKind;
  name: string;
  key: string;
  context: string;
}

export interface BibleRippleApplyResult {
  changed: boolean;
  filePath: string;
  backupPath: string | null;
  applied: Array<{ id: string; targetHeading: string; operation: string; rationale?: string }>;
  rejected: Array<{ id: string; targetHeading: string; operation: string; reason: string }>;
  mtimeMs: number;
  newEntities: BibleRippleDiscoveredEntity[];
}

export interface WorkspaceTree {
  storyBible: WorkspaceFileNode[];
  characters?: BibleEntityGroup;
  locations?: BibleEntityGroup;
  chapters: ChapterEntry[];
  condensed: WorkspaceFileNode[];
  exports: WorkspaceFileNode[];
  instructionsFile: WorkspaceFileNode | null;
  authorTasteFile?: WorkspaceFileNode | null;
  rawTree: WorkspaceFileNode[];
  activeChapter: number;
  activeBeat: number;
}

export type TierSimulationMode = 'off' | 'free' | 'paid';

export type ProviderId =
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'deepseek'
  | 'mistral'
  | 'xai'
  | 'ollama'
  | 'lmstudio'
  | 'custom';

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  adapter: 'openai-compat' | 'anthropic-native';
  defaultBaseUrl: string;
  envKey: string;
  requiresApiKey: boolean;
  isLocal: boolean;
  keyPrefixHint: string;
  consoleUrl: string;
  supportsPromptCaching: boolean;
  supportsReasoningEffort: boolean;
  supportsJsonMode: boolean;
  defaultModels: { large: string; small: string };
  suggestedModels: string[];
}

export interface ProviderKeyStatus {
  configured: boolean;
  hasApiKey: boolean;
  maskedKey: string;
  source: 'vault' | 'project' | 'global' | 'env' | 'none';
  requiresApiKey: boolean;
  isLocal: boolean;
  baseUrl: string;
}

export interface ModelSlotRef {
  provider: ProviderId;
  model: string;
}

export interface ModelCatalogEntry {
  provider: ProviderId;
  id: string;
  name: string;
  contextWindow: number | null;
  inputPer1M: number | null;
  outputPer1M: number | null;
  cachedInputPer1M?: number | null;
  cacheWritePer1M?: number | null;
  pricingSource: string;
  unknownPricing: boolean;
  reasoning?: boolean;
}

export interface UsageBucket {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
  unknownCostRequests: number;
}

export interface UsageEntry {
  timestamp: string;
  provider: string;
  model: string;
  workflow: string;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number | null;
  costSource: string;
  usedFallback?: boolean;
  projectName?: string;
}

export interface UsageLedgerSummary {
  sessionStartedAt: string;
  session: UsageBucket;
  todayKey: string;
  today: UsageBucket;
  totals: UsageBucket;
  byProvider: Record<string, UsageBucket>;
  byModel: Record<string, UsageBucket>;
  byWorkflow: Record<string, UsageBucket>;
  recent: UsageEntry[];
  budgetWarning: { scope: 'session' | 'daily' | 'project'; spentUsd: number; thresholdUsd: number } | null;
  projectsIncluded?: number;
}

export interface ProvidersApiResponse {
  providers: ProviderPreset[];
  statuses: Record<string, ProviderKeyStatus>;
  modelSlots: { large?: ModelSlotRef; small?: ModelSlotRef };
  fallbackModel: { enabled: boolean; provider: string; model: string };
  customPricing: Record<string, { input?: number; output?: number; cachedInput?: number }>;
  budget: { warningThresholdUsd: number | null; warningScope: 'session' | 'daily' | 'project' };
  tierSimulation: TierSimulationMode;
  catalog: {
    liveCount: number;
    bundledCount: number;
    fetchedAt: number | null;
    sources: string[];
    isFresh: boolean;
  };
}

export interface MaskedConfig {
  projectTitle: string;
  writingStyle: string;
  enhancedWritingStyle: string;
  hasGroqApiKey: boolean;
  groqApiKeyMasked: string;
  hasAnyProviderKey?: boolean;
  providerStatuses?: Record<string, ProviderKeyStatus>;
  tierSimulation?: TierSimulationMode;
  apiTier: 'free' | 'paid' | 'developer';
  cooldownSeconds: number;
  models: { small: string; large: string };
  modelSlots?: { large?: ModelSlotRef; small?: ModelSlotRef };
  fallbackModel?: { enabled: boolean; provider: string; model: string };
  providers?: Record<string, { baseUrl?: string; label?: string }>;
  customPricing?: Record<string, { input?: number; output?: number; cachedInput?: number }>;
  budget?: { warningThresholdUsd: number | null; warningScope: 'session' | 'daily' | 'project' };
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
    defaultProseVoice?: 'literal' | 'natural' | 'literary';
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
  tierSimulation?: TierSimulationMode;
  effectiveMode?: TierSimulationMode;
  isSimulated?: boolean;
  isRestricted?: boolean;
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
  tierSimulation?: TierSimulationMode;
  isRestricted?: boolean;
  activeChapter: number;
  activeBeat: number;
  activeSessionId: string;
  trackedFilesCount: number;
  lanceDbChunks: number;
  isSyncing: boolean;
  models: { small: string; large: string };
  modelSlots?: { large?: ModelSlotRef; small?: ModelSlotRef };
  ollama: {
    baseUrl?: string;
    embeddingModel?: string;
    status: { ok: boolean; error?: string; dimensions?: number };
  };
  quota: QuotaDashboard | null;
  usage?: UsageLedgerSummary | null;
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
  // Focused Story Bible single-entry editor metadata
  bibleEntity?: {
    kind: BibleEntityKind;
    originalName: string;
    filePath: string;
  };
  // Special center-pane interactive tab kind (visual Memory mindmap, Bible directory, or Bible graph)
  tabKind?: 'memory' | 'bible-directory' | 'bible-graph';
  bibleDirectoryKind?: BibleEntityKind;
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

export interface ClarificationOption {
  label: string;
  recommended?: boolean;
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
  scope?: 'beat' | 'init';
  badgeLabel?: string;
  options?: ClarificationOption[];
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
  allowStopRemaining?: boolean;
  patchHunks?: BibleRipplePatch[];
  fileIndex?: number;
  totalFiles?: number;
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
  tierSimulation?: TierSimulationMode;
  ollama: {
    baseUrl: string;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  models: {
    small: string;
    large: string;
  };
  modelSlots?: { large?: ModelSlotRef; small?: ModelSlotRef };
  fallbackModel?: { enabled: boolean; provider: string; model: string };
  providers?: Record<string, { baseUrl?: string; label?: string }>;
  customPricing?: Record<string, { input?: number; output?: number; cachedInput?: number }>;
  budget?: { warningThresholdUsd: number | null; warningScope: 'session' | 'daily' | 'project' };
  dependencyStatus: DependencyCheckStatus;
}

export interface DesktopSetupProgress {
  step: string;
  status: 'running' | 'done' | 'error';
  percent?: number;
  message: string;
}

export type WizardJobStatus = 'idle' | 'queued' | 'generating' | 'ready' | 'accepted' | 'error';

export interface WizardClarificationItem {
  id: string;
  beatNum: number;
  beatTitle: string;
  qLabel: string;
  question: string;
  options?: ClarificationOption[];
  answer: string;
}

export interface WizardBeatState {
  num: number;
  title: string;
  events: string;
  notes: string;
  planStatus: 'idle' | 'queued' | 'generating' | 'ready' | 'error';
  planDraft: string;
  planCritic: {
    passed: boolean;
    severity: string;
    checklist?: Record<string, boolean> | null;
    issues: CriticIssue[];
    missingEntities?: MissingBibleEntity[];
  } | null;
  planError?: string;
  writeStatus: WizardJobStatus;
  writeDraft: string;
  writeCritic: {
    passed: boolean;
    severity: string;
    checklist?: CriticChecklist | null;
    issues: CriticIssue[];
  } | null;
  writeError?: string;
  staleContinuity?: boolean;
  staleReason?: string;
}

export interface ChapterWizardState {
  active: boolean;
  minimized: boolean;
  chapterNum: number;
  chapterTitle: string;
  isNewChapter?: boolean;
  hadSavedFilesOnStart?: boolean;
  staleLaterFromBeat?: number | null;
  phase: 'input' | 'finishing_plan' | 'clarifications' | 'plan_review' | 'writing' | 'completed';
  inputPage: number;
  foundation: {
    title: string;
    events: string;
    notes: string;
    status: 'idle' | 'queued' | 'generating' | 'ready' | 'error';
    draft: string;
    error?: string;
  };
  beats: WizardBeatState[];
  clarifications: {
    status: 'idle' | 'generating' | 'ready' | 'done' | 'skipped';
    header: string;
    items: WizardClarificationItem[];
  };
  activeWriteBeatNum: number;
  activeJob: {
    label: string;
    status: 'running' | 'cooldown';
    cooldownRemaining: number;
    cooldownTotal: number;
    isPaid: boolean;
    reason?: string;
  } | null;
  summaryStatus: 'idle' | 'generating' | 'ready' | 'error';
  summaryPath: string;
}

export interface SearchContentHit {
  path: string;
  name: string;
  line: number;
  column: number;
  snippet: string;
  beatNum: number | null;
  entityKind: BibleEntityKind | null;
  entityName: string | null;
}

export interface SearchRagHit {
  sourcePath: string;
  name: string;
  sectionTitle: string;
  sourceType: string;
  authorityTier: number | null;
  score: number | null;
  snippet: string;
  beatNum: number | null;
  entityKind: BibleEntityKind | null;
  entityName: string | null;
}

export interface MemoryStorySection {
  id: string;
  title: string;
  chapterNum: number | null;
  facts: string;
  endState: string;
  rawBlock: string;
}

export interface MemoryBeatNode {
  id: string;
  chapterNum: number;
  num: number;
  title: string;
  facts: string;
  dialogue: string;
  sensory: string;
  endState: string;
  rawBlock: string;
  wordCount: number;
  characters: string[];
  locations?: string[];
}

export interface MemoryChapterNode {
  chapterNum: number;
  dirName: string;
  title: string;
  path: string;
  raw: string;
  wordCount: number;
  beats: MemoryBeatNode[];
}

export interface MemoryCharacterNode {
  id: string;
  name: string;
  linkedBeatIds: string[];
  linkedChapterNums: number[];
}

export interface MemoryLocationNode {
  id: string;
  name: string;
  linkedBeatIds: string[];
  linkedChapterNums: number[];
}

export interface MemoryLayout {
  nodes: Record<string, { x: number; y: number }>;
}

export interface MemoryGraphData {
  storySoFar: {
    path: string;
    raw: string;
    wordCount: number;
    sections: MemoryStorySection[];
  };
  chapters: MemoryChapterNode[];
  characters: MemoryCharacterNode[];
  locations?: MemoryLocationNode[];
  layout: MemoryLayout;
  stats: {
    chapterCount: number;
    beatCount: number;
    characterCount: number;
    locationCount?: number;
    totalWords: number;
  };
}

export interface WorkspaceSearchResponse {
  query: string;
  rewrittenQuery: string | null;
  contentHits: SearchContentHit[];
  ragHits: SearchRagHit[];
  ragAvailable: boolean;
  ragError: string | null;
}
