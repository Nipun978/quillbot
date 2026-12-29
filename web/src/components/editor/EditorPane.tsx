import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Database,
  Expand,
  Eye,
  FileText,
  GitCompare,
  Loader2,
  MapPin,
  PencilLine,
  Save,
  Sparkles,
  User,
  Wand2,
  X
} from 'lucide-react';
import type {
  BibleEntityKind,
  BibleEntitySummary,
  BibleRipplePatch,
  CriticAuditResponse,
  EditorContextSelection,
  EditorViewMode,
  IgnoredEntitiesState,
  InlineAssistMode,
  StoryBibleGraphData,
  InlineAssistProgressEvent,
  InlineAssistRequest,
  InlineAssistResponse,
  MemoryGraphData,
  MemoryLayout,
  OpenTab,
  SelectionAnchorCoords,
  TagSuggestion,
  ThemeMode
} from '../../types/ide';
import { isManuscriptChapterPath, isTagKnown, matchInlineTagsInLine } from './tagUtils';
import { BeatBar } from './BeatBar';
import { CodeMirrorEditor, type CodeMirrorEditorHandle } from './CodeMirrorEditor';
import { DiffMergeView } from './DiffMergeView';
import { InlineAssistPopover } from './InlineAssistPopover';
import { MarkdownToolbar } from './MarkdownToolbar';
import { MemoryTab } from '../memory/MemoryTab';
import { BibleDirectoryTab } from '../bible/BibleDirectoryTab';
import { BibleGraphTab } from '../bible/BibleGraphTab';

export function isMarkdownFilePath(filePath = ''): boolean {
  const withoutHash = String(filePath || '').trim().split('#')[0];
  return /\.(md|markdown)$/i.test(withoutHash);
}

function isSafeMarkdownHref(href?: string): boolean {
  if (!href) return false;
  const raw = href.trim();
  if (!raw) return false;
  if (raw.startsWith('#') || raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
    return true;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  }
}

function renderTextWithTagPills(
  text: string,
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>
): ReactNode {
  if (!onOpenTag || !text) return text;
  const tags = matchInlineTagsInLine(text);
  if (tags.length === 0) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  tags.forEach((tag, idx) => {
    if (tag.start > cursor) {
      nodes.push(text.slice(cursor, tag.start));
    }
    const known = isTagKnown(tag, knownTagKeys);
    const modifier = !known
      ? ' cm-live-tag-pill--missing'
      : (tag.kind !== 'entity' ? ` cm-live-tag-pill--${tag.kind}` : '');
    nodes.push(
      <button
        key={`${tag.raw}-${tag.start}-${idx}`}
        type="button"
        onClick={() => onOpenTag(tag.raw)}
        title={known ? `Open ${tag.raw}` : `Unresolved tag (${tag.raw}) — not found in Story Bible`}
        className={`cm-live-tag-pill${modifier}`}
      >
        {tag.kind === 'entity' ? `@${tag.displayLabel}` : tag.displayLabel}
      </button>
    );
    cursor = tag.end;
  });
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

function decorateChildrenWithTagPills(
  children: ReactNode,
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>
): ReactNode {
  if (!onOpenTag) return children;
  if (typeof children === 'string') return renderTextWithTagPills(children, onOpenTag, knownTagKeys);
  if (Array.isArray(children)) {
    return children.map((child, i) =>
      typeof child === 'string'
        ? <Fragment key={i}>{renderTextWithTagPills(child, onOpenTag, knownTagKeys)}</Fragment>
        : child
    );
  }
  return children;
}

function buildMarkdownComponents(
  onOpenTag?: (rawTag: string) => void,
  knownTagKeys?: ReadonlySet<string>
) {
  return {
    a: ({ href, children, ...rest }: any) => {
      if (!isSafeMarkdownHref(href)) {
        return <span>{children}</span>;
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
          {children}
        </a>
      );
    },
    p: ({ children, ...rest }: any) => <p {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</p>,
    li: ({ children, ...rest }: any) => <li {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</li>,
    td: ({ children, ...rest }: any) => <td {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</td>,
    h2: ({ children, ...rest }: any) => <h2 {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</h2>,
    h3: ({ children, ...rest }: any) => <h3 {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</h3>,
    blockquote: ({ children, ...rest }: any) => <blockquote {...rest}>{decorateChildrenWithTagPills(children, onOpenTag, knownTagKeys)}</blockquote>
  };
}

interface EditorPaneProps {
  tabs: OpenTab[];
  activeTabId: string | null;
  activeBeat: number;
  theme: ThemeMode;
  focusMode?: boolean;
  autosaveEnabled?: boolean;
  onToggleAutosave?: () => void;
  onToggleFocusMode?: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onChangeTabContent: (tabId: string, content: string) => void;
  onChangeTabViewMode: (tabId: string, viewMode: EditorViewMode) => void;
  onSaveTab: (tabId: string) => Promise<void>;
  onResolveExternalConflict: (tabId: string, action: 'reload' | 'keep') => void;
  onSubmitSpecialTab: (tab: OpenTab, submitted: boolean) => void;
  onSelectionChange: (selection: EditorContextSelection | null) => void;
  onTriggerCommand: (cmd: string) => void;
  onOpenFullFile?: (relPath: string) => void;
  onOpenBibleEntity?: (kind: BibleEntityKind, name: string) => void;
  onOpenTag?: (rawTag: string, currentFilePath?: string) => void;
  knownTagKeys?: ReadonlySet<string>;
  onSuggestTags?: (params: { q: string; mode: 'at' | 'hash'; file?: string; targetFile?: string }) => Promise<{ items: TagSuggestion[] }>;
  pendingJumpLine?: { path: string; line: number } | null;
  onClearJumpLine?: () => void;
  bibleDirectoryApi?: {
    characters: BibleEntitySummary[];
    locations: BibleEntitySummary[];
    readFile: (relPath: string) => Promise<{ content: string }>;
    createEntity: (kind: BibleEntityKind) => void;
    deleteEntity: (kind: BibleEntityKind, name: string) => Promise<void>;
    fetchIgnored?: () => Promise<{ ignored: IgnoredEntitiesState }>;
    restoreIgnored?: (kind: BibleEntityKind, name: string) => Promise<{ ignored: IgnoredEntitiesState }>;
  };
  bibleGraphApi?: {
    fetchGraph: () => Promise<StoryBibleGraphData>;
    saveLayout: (layout: { nodes: Record<string, { x: number; y: number }> }) => Promise<unknown>;
    manageLink: (payload: {
      sourceFilePath: string;
      sourceHeading: string;
      targetName: string;
      relation: string;
      previousRelation?: string;
      mode: 'add' | 'remove' | 'update';
      apply: boolean;
    }) => Promise<{ filePath?: string; patch?: BibleRipplePatch; graph?: StoryBibleGraphData }>;
    deleteEntity: (kind: BibleEntityKind, name: string) => Promise<void>;
    startOkfTagging: () => void;
  };
  memoryApi?: {
    fetchMemory: () => Promise<MemoryGraphData>;
    saveLayout: (layout: MemoryLayout) => Promise<{ layout: MemoryLayout }>;
    saveBeat: (payload: {
      chapterNum: number;
      beatNum: number;
      title?: string;
      facts?: string;
      dialogue?: string;
      sensory?: string;
      endState?: string;
    }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
    saveStorySection: (payload: {
      sectionId?: string;
      title?: string;
      facts?: string;
      endState?: string;
    }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
    saveRaw: (payload: {
      target: 'story-so-far' | 'chapter';
      chapterNum?: number | null;
      content: string;
    }) => Promise<{ saved: { path: string }; data: MemoryGraphData }>;
  };
  onInlineAssist?: (
    payload: InlineAssistRequest,
    onProgress?: (evt: InlineAssistProgressEvent) => void,
    signal?: AbortSignal
  ) => Promise<InlineAssistResponse>;
  onCommitInlineAssist?: (
    tabId: string,
    nextContent: string,
    meta?: { originalText?: string; finalText?: string; instruction?: string; mode?: InlineAssistMode }
  ) => Promise<void>;
  onAuditCritic?: (payload: { path: string; beatNum: number; content: string }) => Promise<CriticAuditResponse>;
  onRunButterfly?: (payload: { chapterNum: number; beatNum: number; fileType: 'chapter' | 'plan'; content: string }) => void;
  pendingJumpBeat?: { path: string; beatNum?: number; line?: number } | null;
  onHandledJump?: () => void;
}

export function EditorPane({
  tabs,
  activeTabId,
  activeBeat,
  theme,
  focusMode = false,
  autosaveEnabled = false,
  onToggleAutosave,
  onToggleFocusMode,
  onSelectTab,
  onCloseTab,
  onChangeTabContent,
  onChangeTabViewMode,
  onSaveTab,
  onResolveExternalConflict,
  onSubmitSpecialTab,
  onSelectionChange,
  onTriggerCommand,
  onOpenFullFile,
  onOpenBibleEntity,
  onOpenTag,
  knownTagKeys,
  onSuggestTags,
  pendingJumpLine,
  onClearJumpLine,
  bibleDirectoryApi,
  bibleGraphApi,
  memoryApi,
  onInlineAssist,
  onCommitInlineAssist,
  onAuditCritic,
  onRunButterfly,
  pendingJumpBeat,
  onHandledJump
}: EditorPaneProps) {
  const cmRef = useRef<CodeMirrorEditorHandle | null>(null);
  const editorBodyRef = useRef<HTMLDivElement | null>(null);
  const queuedBeatRef = useRef<number | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [showReviewDiff, setShowReviewDiff] = useState(false);
  const [selCoords, setSelCoords] = useState<SelectionAnchorCoords | null>(null);
  const [criticLoading, setCriticLoading] = useState(false);
  const [criticReport, setCriticReport] = useState<CriticAuditResponse | null>(null);
  const [criticError, setCriticError] = useState<string | null>(null);
  const [selectedBeatByTab, setSelectedBeatByTab] = useState<Record<string, number>>({});
  const [activeAssist, setActiveAssist] = useState<{
    mode: InlineAssistMode;
    tabId: string;
    filePath: string;
    baseContent: string;
    from: number;
    to: number;
    originalText: string;
    anchor: { top: number; bottom: number; left: number };
  } | null>(null);

  const activeTab = tabs.find((t) => t.id === activeTabId) || null;
  const activeTabPath = activeTab?.path || '';
  const previewMarkdownComponents = useMemo(
    () =>
      buildMarkdownComponents(
        onOpenTag && activeTabPath && !isManuscriptChapterPath(activeTabPath)
          ? (rawTag: string) => onOpenTag(rawTag, activeTabPath)
          : undefined,
        knownTagKeys
      ),
    [onOpenTag, activeTabPath, knownTagKeys]
  );

  useEffect(() => {
    if (!activeTab || !pendingJumpLine) return;
    if (activeTab.path !== pendingJumpLine.path) return;
    if (activeTab.viewMode === 'preview') {
      onChangeTabViewMode(activeTab.id, 'inline');
      return;
    }
    const timer = setTimeout(() => {
      cmRef.current?.scrollToLine(pendingJumpLine.line);
      onClearJumpLine?.();
    }, 60);
    return () => clearTimeout(timer);
  }, [activeTab?.id, activeTab?.path, activeTab?.viewMode, pendingJumpLine, onClearJumpLine, onChangeTabViewMode]);

  useEffect(() => {
    setSelCoords(null);
    setActiveAssist(null);
    setCriticReport(null);
    setCriticError(null);
  }, [activeTab?.id, activeTab?.viewMode]);

  useEffect(() => {
    if (!activeTab || !pendingJumpBeat) return;
    if (activeTab.path !== pendingJumpBeat.path) return;
    if (pendingJumpBeat.beatNum !== undefined) {
      setSelectedBeatByTab((prev) => ({ ...prev, [activeTab.id]: pendingJumpBeat.beatNum! }));
    }
    if (activeTab.viewMode === 'preview') {
      if (pendingJumpBeat.beatNum !== undefined) {
        queuedBeatRef.current = pendingJumpBeat.beatNum;
      }
      onChangeTabViewMode(activeTab.id, 'inline');
      if (pendingJumpBeat.line === undefined) {
        onHandledJump?.();
        return;
      }
    }
    const timer = setTimeout(() => {
      if (pendingJumpBeat.line !== undefined) {
        cmRef.current?.scrollToLine(pendingJumpBeat.line);
      } else if (pendingJumpBeat.beatNum !== undefined) {
        const regex = activeTab.fileKind === 'plan'
          ? new RegExp(`^###\\s+Beat\\s+${pendingJumpBeat.beatNum}\\b`, 'm')
          : new RegExp(`<!--\\s*BEAT\\s+${pendingJumpBeat.beatNum}\\s*-->`, 'm');
        cmRef.current?.scrollToPattern(regex);
      }
      onHandledJump?.();
    }, 60);
    return () => clearTimeout(timer);
  }, [activeTab?.id, activeTab?.path, activeTab?.fileKind, activeTab?.viewMode, pendingJumpBeat, onHandledJump, onChangeTabViewMode]);

  useEffect(() => {
    if (!activeTab || activeTab.viewMode === 'preview' || queuedBeatRef.current === null) return;
    const targetNum = queuedBeatRef.current;
    queuedBeatRef.current = null;
    const regex = activeTab.fileKind === 'plan'
      ? new RegExp(`^###\\s+Beat\\s+${targetNum}\\b`, 'm')
      : new RegExp(`<!--\\s*BEAT\\s+${targetNum}\\s*-->`, 'm');
    const timer = setTimeout(() => {
      cmRef.current?.scrollToPattern(regex);
    }, 60);
    return () => clearTimeout(timer);
  }, [activeTab?.id, activeTab?.viewMode, activeTab?.fileKind]);

  const handleSave = async (tab: OpenTab) => {
    if (tab.specialKind) return;
    setSavingId(tab.id);
    try {
      await onSaveTab(tab.id);
    } finally {
      setSavingId(null);
    }
  };

  const handleJumpBeat = (beatNum: number) => {
    if (!activeTab) return;
    setSelectedBeatByTab((prev) => ({ ...prev, [activeTab.id]: beatNum }));
    if (activeTab.viewMode === 'preview') {
      queuedBeatRef.current = beatNum;
      onChangeTabViewMode(activeTab.id, 'inline');
      return;
    }
    const regex = activeTab.fileKind === 'plan'
      ? new RegExp(`^###\\s+Beat\\s+${beatNum}\\b`, 'm')
      : new RegExp(`<!--\\s*BEAT\\s+${beatNum}\\s*-->`, 'm');
    cmRef.current?.scrollToPattern(regex);
  };

  if (tabs.length === 0 || !activeTab) {
    return (
      <main
        className="h-full flex flex-col items-center justify-center p-8 text-center"
        style={{ background: 'var(--bg-app)' }}
      >
        <div
          className="max-w-md p-6 rounded-xl border space-y-3"
          style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
        >
          <div
            className="w-11 h-11 rounded-xl mx-auto flex items-center justify-center"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Sparkles className="w-5 h-5" />
          </div>
          <h2 className="text-lg font-semibold">Welcome to Quillbot IDE</h2>
          <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
            Select any Story Bible canon file, chapter plan, or manuscript from the left explorer,
            or type a command like <code className="px-1 py-0.5 rounded bg-[var(--bg-elevated)]">/plan 1</code> or{' '}
            <code className="px-1 py-0.5 rounded bg-[var(--bg-elevated)]">/write 1</code> in the right assistant.
          </p>
          <div className="flex flex-wrap justify-center gap-2 pt-2">
            <button
              type="button"
              onClick={() => onTriggerCommand('/init')}
              className="px-3 py-1.5 rounded-md text-xs font-medium"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Initialize Story Bible (/init)
            </button>
            <button
              type="button"
              onClick={() => onTriggerCommand('/plan 1')}
              className="px-3 py-1.5 rounded-md text-xs font-medium border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            >
              Plan Chapter 1
            </button>
          </div>
          <div className="text-[11px] pt-2" style={{ color: 'var(--text-muted)' }}>
            Shortcuts: <code>Ctrl+I</code> Quick Write · <code>Ctrl+P</code> Quick Open · <code>Ctrl+S</code> Save · <code>Ctrl+B</code> Files · <code>Ctrl+J</code> Chat
          </div>
        </div>
      </main>
    );
  }

  const isMemoryTab = activeTab.tabKind === 'memory';
  const isBibleDirTab = activeTab.tabKind === 'bible-directory' && Boolean(activeTab.bibleDirectoryKind);
  const isBibleGraphTab = activeTab.tabKind === 'bible-graph';
  const isCustomPaneTab = isMemoryTab || isBibleDirTab || isBibleGraphTab;
  const isDirty = !isCustomPaneTab && !activeTab.specialKind && activeTab.content !== activeTab.savedContent;
  const isMarkdownTab = Boolean(!isCustomPaneTab && (activeTab.bibleEntity || activeTab.specialKind || isMarkdownFilePath(activeTab.path)));
  const isChapterTab = Boolean(!isCustomPaneTab && !activeTab.specialKind && activeTab.fileKind === 'chapter');
  const effectiveViewMode: EditorViewMode = isMarkdownTab
    ? (activeTab.viewMode === 'preview' || activeTab.viewMode === 'diff'
      ? activeTab.viewMode
      : 'inline')
    : (activeTab.viewMode === 'diff' ? 'diff' : 'source');

  const readOnlyMarkdown = effectiveViewMode === 'preview'
    ? activeTab.content.replace(/<!--\s*BEAT\s+\d+\s*-->\s*/gi, '')
    : activeTab.content;

  const openInlineAssist = (mode: InlineAssistMode, coords: SelectionAnchorCoords) => {
    if (!isChapterTab || effectiveViewMode !== 'inline' || !onInlineAssist) return;
    setActiveAssist({
      mode,
      tabId: activeTab.id,
      filePath: activeTab.path,
      baseContent: activeTab.content,
      from: mode === 'quick_write' ? coords.to : coords.from,
      to: coords.to,
      originalText: mode === 'quick_write' ? '' : coords.text,
      anchor: { top: coords.top, bottom: coords.bottom, left: coords.left }
    });
  };

  const bodyRect = editorBodyRef.current?.getBoundingClientRect() || null;

  let selectionPillStyle: { top: number; left: number } | null = null;
  if (isChapterTab && effectiveViewMode === 'inline' && selCoords && !activeAssist && bodyRect && onInlineAssist) {
    const pillH = 30;
    const pillW = 166;
    const relTop = selCoords.top - bodyRect.top;
    const relBottom = selCoords.bottom - bodyRect.top;
    const relLeft = selCoords.left - bodyRect.left;
    const spaceBelow = bodyRect.height - relBottom - 10;
    // Prefer below selection so wrapped first lines or preceding lines aren't covered; flip above only when near bottom
    const top = spaceBelow >= pillH + 6
      ? relBottom + 8
      : Math.max(8, relTop - pillH - 8);
    const left = Math.max(8, Math.min(relLeft, Math.max(8, bodyRect.width - pillW - 8)));
    selectionPillStyle = { top, left };
  }

  return (
    <main className="h-full flex flex-col min-w-0" style={{ background: 'var(--bg-panel)' }}>
      {/* Multi-Tab Bar (tabs only, never overlapped by toolbar) */}
      <div
        className="h-9 shrink-0 flex items-center border-b overflow-x-auto"
        style={{ background: 'var(--bg-app)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center h-full min-w-0 flex-1">
          {tabs.map((tab) => {
            const selected = tab.id === activeTab.id;
            const dirty = !tab.specialKind && tab.content !== tab.savedContent;
            return (
              <div
                key={tab.id}
                onClick={() => onSelectTab(tab.id)}
                className="group h-full flex items-center gap-2 px-3 border-r cursor-pointer text-xs whitespace-nowrap shrink-0 transition-colors"
                style={{
                  borderColor: 'var(--border)',
                  background: selected ? 'var(--bg-panel)' : 'transparent',
                  color: selected ? 'var(--text-primary)' : 'var(--text-muted)',
                  borderTop: selected ? '2px solid var(--accent)' : '2px solid transparent'
                }}
              >
                {tab.tabKind === 'memory' ? (
                  <Database className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
                ) : tab.tabKind === 'bible-directory' ? (
                  tab.bibleDirectoryKind === 'locations' ? (
                    <MapPin className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
                  ) : (
                    <User className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                  )
                ) : (
                  <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: tab.specialKind ? 'var(--cyan)' : undefined }} />
                )}
                <span>{tab.specialTitle || tab.name}</span>
                {tab.tabKind !== 'memory' && tab.tabKind !== 'bible-directory' && dirty && (
                  <span className="w-2 h-2 rounded-full bg-amber-400" title="Unsaved changes" />
                )}
                {!tab.specialKind && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                    className="p-0.5 rounded opacity-60 hover:opacity-100 hover:bg-[var(--bg-hover)]"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Special Workflow Banner (Clarifying Questions or Inline Draft Edit) */}
      {activeTab.specialKind && (
        <div
          className="px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 shrink-0"
          style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}
        >
          <div className="min-w-0">
            <div className="text-xs font-semibold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
              <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />
              {activeTab.specialTitle}
            </div>
            {activeTab.specialHelpText && (
              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                {activeTab.specialHelpText}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {activeTab.previousContent !== undefined && (
              <button
                type="button"
                onClick={() => setShowReviewDiff((v) => !v)}
                className="flex items-center gap-1 px-2.5 py-1 rounded text-xs border"
                style={{
                  background: showReviewDiff ? 'var(--bg-elevated)' : 'var(--bg-panel)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)'
                }}
              >
                <GitCompare className="w-3.5 h-3.5" />
                {showReviewDiff ? 'Single Editor' : 'Compare Diff'}
              </button>
            )}
            <button
              type="button"
              onClick={() => onSubmitSpecialTab(activeTab, false)}
              className="px-2.5 py-1 rounded text-xs border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              {activeTab.specialKind === 'clarifications'
                ? 'Skip'
                : activeTab.specialKind === 'document-edit'
                  ? 'Cancel Edit'
                  : 'Discard'}
            </button>
            <button
              type="button"
              onClick={() => onSubmitSpecialTab(activeTab, true)}
              className="flex items-center gap-1 px-3 py-1 rounded text-xs font-medium"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Check className="w-3.5 h-3.5" />
              {activeTab.specialKind === 'clarifications'
                ? 'Submit & Continue'
                : activeTab.specialKind === 'document-edit'
                  ? 'Save & Submit Edit'
                  : 'Save & Return to Review'}
            </button>
          </div>
        </div>
      )}

      {/* External Disk Change Conflict Banner */}
      {activeTab.externalConflict && (
        <div
          className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-xs shrink-0"
          style={{
            background: 'var(--warn-bg)',
            borderColor: 'var(--warn-border)',
            color: 'var(--warn-text)'
          }}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: 'var(--warn)' }} />
            <span>This file changed on disk while you have unsaved edits.</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onChangeTabViewMode(activeTab.id, effectiveViewMode === 'diff' ? (isMarkdownTab ? 'inline' : 'source') : 'diff')}
              className="px-2 py-0.5 rounded border"
              style={{ borderColor: 'var(--warn-border)' }}
            >
              {effectiveViewMode === 'diff' ? 'Back to Editor' : 'Inspect Diff'}
            </button>
            <button
              type="button"
              onClick={() => onResolveExternalConflict(activeTab.id, 'reload')}
              className="px-2 py-0.5 rounded bg-amber-500 text-slate-950 font-medium"
            >
              Reload from Disk
            </button>
            <button
              type="button"
              onClick={() => onResolveExternalConflict(activeTab.id, 'keep')}
              className="px-2 py-0.5 rounded border"
              style={{ borderColor: 'var(--warn-border)' }}
            >
              Keep Mine
            </button>
          </div>
        </div>
      )}

      {/* Sub-header Line: File Path on Left + Inline Edit / Read Only / Autosave / Save on Right */}
      {!activeTab.specialKind && !isCustomPaneTab && (
        <div
          className="px-3 py-1.5 border-b flex items-center justify-between gap-2 flex-nowrap shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="min-w-0 flex-1 overflow-hidden">
            <span className="text-[11px] truncate block" style={{ color: 'var(--text-muted)' }}>
              {activeTab.path}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
            {activeTab.bibleEntity && onOpenFullFile && (
              <button
                type="button"
                onClick={() => onOpenFullFile(activeTab.bibleEntity!.filePath)}
                title={`Open full ${activeTab.bibleEntity.filePath}`}
                className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)] whitespace-nowrap"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                <FileText className="w-3 h-3" />
                <span className="hidden sm:inline">Open full file</span>
              </button>
            )}

            {isMarkdownTab && (
              <div
                className="flex items-center rounded border p-0.5 shrink-0"
                style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}
              >
                {(
                  [
                    ['inline', PencilLine, 'Inline Edit'],
                    ['preview', Eye, 'Read Only']
                  ] as const
                ).map(([mode, Icon, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onChangeTabViewMode(activeTab.id, mode)}
                    title={label}
                    className="px-1.5 py-0.5 rounded text-[11px] flex items-center gap-1 whitespace-nowrap"
                    style={{
                      background: effectiveViewMode === mode ? 'var(--accent-soft)' : 'transparent',
                      color: effectiveViewMode === mode ? 'var(--accent-hover)' : 'var(--text-muted)'
                    }}
                  >
                    <Icon className="w-3 h-3" />
                    <span className="hidden sm:inline">{label}</span>
                  </button>
                ))}
              </div>
            )}

            {onToggleAutosave && (
              <button
                type="button"
                onClick={onToggleAutosave}
                title={autosaveEnabled ? 'Autosave is ON (saves 2s after typing stops)' : 'Autosave is OFF (manual save only)'}
                className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] transition-colors"
                style={{
                  background: autosaveEnabled ? 'var(--success-bg)' : 'var(--bg-panel)',
                  borderColor: autosaveEnabled ? 'var(--success-border)' : 'var(--border)',
                  color: autosaveEnabled ? 'var(--success-text)' : 'var(--text-muted)'
                }}
              >
                <span
                  className="w-1.5 h-1.5 rounded-full"
                  style={{ background: autosaveEnabled ? 'var(--success)' : 'var(--text-muted)' }}
                />
                <span>Autosave: {autosaveEnabled ? 'On' : 'Off'}</span>
              </button>
            )}

            <button
              type="button"
              disabled={!isDirty || savingId === activeTab.id}
              onClick={() => handleSave(activeTab)}
              title="Save File with Backup (Ctrl+S)"
              className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium transition-colors disabled:opacity-40"
              style={{
                background: isDirty ? 'var(--accent)' : 'var(--bg-panel)',
                borderColor: 'var(--border)',
                color: isDirty ? 'var(--accent-fg)' : 'var(--text-secondary)'
              }}
            >
              <Save className="w-3 h-3" />
              <span>{savingId === activeTab.id ? 'Saving…' : 'Save'}</span>
            </button>
          </div>
        </div>
      )}

      {/* On-Demand Critic Results Drawer */}
      {!activeTab.specialKind && !isCustomPaneTab && (criticLoading || criticReport || criticError) && (
        <div
          className="px-3 py-2 border-b text-xs space-y-1.5 max-h-48 overflow-y-auto shrink-0"
          style={{
            background: criticError ? 'rgba(239,68,68,0.08)' : criticReport?.passed ? 'var(--success-bg)' : 'var(--bg-elevated)',
            borderColor: criticError ? 'var(--danger)' : criticReport?.passed ? 'var(--success-border)' : 'var(--warn)'
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-semibold text-[11px]">
              {criticLoading ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--cyan)' }} />
                  <span>Running {activeTab.fileKind === 'plan' ? 'Plan' : 'Continuity'} Critic audit…</span>
                </>
              ) : criticError ? (
                <>
                  <AlertTriangle className="w-3.5 h-3.5" style={{ color: 'var(--danger)' }} />
                  <span style={{ color: 'var(--danger)' }}>{criticError}</span>
                </>
              ) : criticReport?.passed ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                  <span style={{ color: 'var(--success-text)' }}>
                    {criticReport.kind === 'plan' ? 'Plan' : 'Continuity'} Critic · Ch {criticReport.chapterNum} Beat {criticReport.beatNum}: PASSED
                  </span>
                </>
              ) : (
                <>
                  <AlertTriangle className="w-3.5 h-3.5" style={{ color: 'var(--warn)' }} />
                  <span>
                    {criticReport?.kind === 'plan' ? 'Plan' : 'Continuity'} Critic · Ch {criticReport?.chapterNum} Beat {criticReport?.beatNum}: {criticReport?.issues?.length || 0} issue(s) ({criticReport?.severity})
                  </span>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setCriticReport(null);
                setCriticError(null);
              }}
              className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Close critic results"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {criticReport?.checklist && (
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(criticReport.checklist).map(([k, ok]) => (
                <span
                  key={k}
                  className="text-[10px] px-1.5 py-0.5 rounded border"
                  style={{
                    borderColor: ok ? 'var(--success-border)' : 'var(--danger)',
                    color: ok ? 'var(--success-text)' : 'var(--danger)',
                    background: 'var(--bg-panel)'
                  }}
                >
                  {ok ? '✓' : '✗'} {k}
                </span>
              ))}
            </div>
          )}
          {criticReport?.issues && criticReport.issues.length > 0 && (
            <ul className="space-y-1 pl-1">
              {criticReport.issues.map((iss, idx) => (
                <li key={idx} className="text-[11px] leading-snug">
                  <span className="font-semibold">[{iss.category || iss.type || 'issue'}]</span> {iss.description}
                  {iss.fixSuggestion && (
                    <span className="ml-1" style={{ color: 'var(--cyan)' }}>→ {iss.fixSuggestion}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Obsidian-style Markdown Formatting Toolbar for Inline Mode */}
      {!activeTab.specialKind && isMarkdownTab && effectiveViewMode === 'inline' && (
        <MarkdownToolbar
          editorRef={cmRef}
          focusMode={focusMode}
          onToggleFocusMode={onToggleFocusMode}
        />
      )}

      {/* Beat Jump Buttons Row (placed below toolbar so beats wrap cleanly with no overflowing scrollbar) */}
      {!activeTab.specialKind && !isCustomPaneTab && (activeTab.fileKind === 'plan' || activeTab.fileKind === 'chapter') && (
        <div
          className="px-3 py-1.5 border-b shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <BeatBar
            filePath={activeTab.path}
            fileKind={activeTab.fileKind}
            beats={activeTab.beats || []}
            activeBeat={
              selectedBeatByTab[activeTab.id] ??
              ((activeTab.beats || []).some((b) => b.num === activeBeat)
                ? activeBeat
                : ((activeTab.beats || [])[0]?.num ?? activeBeat))
            }
            onJumpToBeat={handleJumpBeat}
          />
        </div>
      )}

      {/* Editor Body */}
      {isMemoryTab && memoryApi ? (
        <div className="flex-1 min-h-0 overflow-hidden flex">
          <MemoryTab
            theme={theme}
            onFetchMemory={memoryApi.fetchMemory}
            onSaveLayout={memoryApi.saveLayout}
            onSaveBeat={memoryApi.saveBeat}
            onSaveStorySection={memoryApi.saveStorySection}
            onSaveRaw={memoryApi.saveRaw}
            onOpenBibleEntity={onOpenBibleEntity}
            onOpenFile={onOpenFullFile}
          />
        </div>
      ) : isBibleDirTab && bibleDirectoryApi && activeTab.bibleDirectoryKind ? (
        <div className="flex-1 min-h-0 overflow-hidden flex">
          <BibleDirectoryTab
            kind={activeTab.bibleDirectoryKind}
            entries={activeTab.bibleDirectoryKind === 'characters' ? bibleDirectoryApi.characters : bibleDirectoryApi.locations}
            onReadFile={bibleDirectoryApi.readFile}
            onOpenEntity={(k, name) => onOpenBibleEntity?.(k, name)}
            onCreateEntity={bibleDirectoryApi.createEntity}
            onDeleteEntity={bibleDirectoryApi.deleteEntity}
            onOpenFullFile={(relPath) => onOpenFullFile?.(relPath)}
            onFetchIgnored={bibleDirectoryApi.fetchIgnored}
            onRestoreIgnored={bibleDirectoryApi.restoreIgnored}
          />
        </div>
      ) : isBibleGraphTab && bibleGraphApi ? (
        <div className="flex-1 min-h-0 overflow-hidden flex">
          <BibleGraphTab
            theme={theme}
            onFetchGraph={bibleGraphApi.fetchGraph}
            onSaveLayout={bibleGraphApi.saveLayout}
            onManageLink={bibleGraphApi.manageLink}
            onOpenBibleEntity={(k, name) => onOpenBibleEntity?.(k, name)}
            onOpenFile={(relPath) => onOpenFullFile?.(relPath)}
            onDeleteEntity={bibleGraphApi.deleteEntity}
            onStartOkfTagging={bibleGraphApi.startOkfTagging}
          />
        </div>
      ) : (
      <div ref={editorBodyRef} className="relative flex-1 min-h-0 overflow-hidden flex">
        {activeTab.specialKind && showReviewDiff && activeTab.previousContent !== undefined ? (
          <DiffMergeView
            key={`review-diff:${activeTab.id}`}
            original={activeTab.previousContent}
            modified={activeTab.content}
            theme={theme}
            editableModified={true}
            onChangeModified={(next) => onChangeTabContent(activeTab.id, next)}
          />
        ) : effectiveViewMode === 'diff' && activeTab.externalConflict ? (
          <DiffMergeView
            key={`conflict-diff:${activeTab.id}`}
            original={activeTab.externalConflict.diskContent}
            modified={activeTab.content}
            theme={theme}
            editableModified={true}
            onChangeModified={(next) => onChangeTabContent(activeTab.id, next)}
          />
        ) : isMarkdownTab && effectiveViewMode === 'preview' ? (
          <div className="flex-1 overflow-y-auto px-8 py-6 max-w-3xl mx-auto quill-markdown">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={previewMarkdownComponents}
            >
              {readOnlyMarkdown}
            </ReactMarkdown>
          </div>
        ) : (
          <div className="flex-1 h-full overflow-hidden">
            <CodeMirrorEditor
              key={activeTab.id}
              ref={cmRef}
              value={activeTab.content}
              filePath={activeTab.path}
              theme={theme}
              inlineMode={isMarkdownTab && effectiveViewMode === 'inline'}
              showQuickWriteHint={isChapterTab && effectiveViewMode === 'inline' && !activeAssist && Boolean(onInlineAssist)}
              onChange={(next) => onChangeTabContent(activeTab.id, next)}
              onSelectionChange={onSelectionChange}
              onSelectionCoords={isChapterTab ? setSelCoords : undefined}
              onQuickWrite={isChapterTab ? (coords) => openInlineAssist('quick_write', coords) : undefined}
              onSave={() => handleSave(activeTab)}
              onOpenTag={onOpenTag && !isChapterTab ? (rawTag) => onOpenTag(rawTag, activeTab.path) : undefined}
              knownTagKeys={knownTagKeys}
              onSuggestTags={onSuggestTags && !isChapterTab ? onSuggestTags : undefined}
              onBeatCritic={
                !activeTab.specialKind && (activeTab.fileKind === 'chapter' || activeTab.fileKind === 'plan') && onAuditCritic
                  ? async (beatNum) => {
                      setCriticLoading(true);
                      setCriticError(null);
                      try {
                        const res = await onAuditCritic({
                          path: activeTab.path,
                          beatNum,
                          content: activeTab.content
                        });
                        setCriticReport(res);
                      } catch (err: any) {
                        setCriticError(err?.message || 'Critic audit failed.');
                      } finally {
                        setCriticLoading(false);
                      }
                    }
                  : undefined
              }
              onBeatButterfly={
                !activeTab.specialKind && (activeTab.fileKind === 'chapter' || activeTab.fileKind === 'plan') && onRunButterfly
                  ? (beatNum) => {
                      const m = activeTab.path.match(/chapter-(\d+)/i);
                      const ch = m ? parseInt(m[1], 10) : 1;
                      onRunButterfly({
                        chapterNum: ch,
                        beatNum,
                        fileType: activeTab.fileKind === 'plan' ? 'plan' : 'chapter',
                        content: activeTab.content
                      });
                    }
                  : undefined
              }
            />
          </div>
        )}

        {/* Floating Selection Pill (Rewrite / Expand) positioned outside selected lines */}
        {selectionPillStyle && selCoords && (
          <div
            className="absolute z-30 flex items-center gap-0.5 p-0.5 rounded-lg border shadow-lg"
            style={{
              top: `${selectionPillStyle.top}px`,
              left: `${selectionPillStyle.left}px`,
              background: 'var(--bg-elevated)',
              borderColor: 'var(--accent)'
            }}
          >
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openInlineAssist('rewrite', selCoords)}
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Wand2 className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span>Rewrite</span>
            </button>
            <span className="w-px h-4" style={{ background: 'var(--border)' }} />
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => openInlineAssist('expand', selCoords)}
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-primary)' }}
            >
              <Expand className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span>Expand</span>
            </button>
          </div>
        )}

        {/* Floating Quick Write / Rewrite / Expand Popover */}
        {activeAssist && onInlineAssist && (
          <InlineAssistPopover
            mode={activeAssist.mode}
            originalText={activeAssist.originalText}
            anchor={activeAssist.anchor}
            containerRect={bodyRect}
            onGenerate={async (instruction, currentDraft, round, onProgress, signal) => {
              const res = await onInlineAssist(
                {
                  mode: activeAssist.mode,
                  path: activeAssist.filePath,
                  content: activeAssist.baseContent,
                  selectionStart: activeAssist.from,
                  selectionEnd: activeAssist.to,
                  selectedText: activeAssist.originalText,
                  instruction,
                  currentDraft,
                  round
                },
                onProgress,
                signal
              );
              return { proposal: res.proposal, citedFiles: res.citedFiles || [] };
            }}
            onApprove={async (finalText, instruction) => {
              const base = activeAssist.baseContent;
              const prefix = base.slice(0, activeAssist.from);
              const suffix = base.slice(activeAssist.to);
              let insertText = finalText;
              if (activeAssist.mode === 'quick_write') {
                const needLead = prefix.length > 0 && !/\n\n$/.test(prefix);
                const lead = needLead ? (prefix.endsWith('\n') ? '\n' : '\n\n') : '';
                const trail = suffix.length > 0 && !/^\n/.test(suffix) ? '\n\n' : '';
                insertText = `${lead}${finalText}${trail}`;
              }
              const nextContent = `${prefix}${insertText}${suffix}`;
              cmRef.current?.replaceRange(activeAssist.from, activeAssist.to, insertText);
              onChangeTabContent(activeAssist.tabId, nextContent);
              if (onCommitInlineAssist) {
                await onCommitInlineAssist(activeAssist.tabId, nextContent, {
                  originalText: activeAssist.originalText,
                  finalText,
                  instruction,
                  mode: activeAssist.mode
                });
              }
              setActiveAssist(null);
              setSelCoords(null);
            }}
            onDiscard={() => {
              setActiveAssist(null);
              cmRef.current?.focus();
            }}
          />
        )}
      </div>
      )}

      {/* Subtle Editor Footer */}
      {!isCustomPaneTab && (
      <div
        className="h-6 px-3 border-t flex items-center justify-between text-[10px] shrink-0"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
      >
        <span className="truncate">{activeTab.targetPath || activeTab.path}</span>
        <div className="flex items-center gap-2.5 shrink-0">
          {isChapterTab && effectiveViewMode === 'inline' && onInlineAssist && (
            <button
              type="button"
              onClick={() => cmRef.current?.triggerQuickWriteAtCursor()}
              title="Open Quick Write at cursor (Ctrl+I)"
              className="flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] hover:bg-[var(--bg-hover)] transition-colors"
              style={{
                borderColor: 'var(--border)',
                background: 'var(--accent-soft)',
                color: 'var(--accent)'
              }}
            >
              <Sparkles className="w-2.5 h-2.5" />
              <span className="font-mono">Ctrl+I</span>
              <span>AI</span>
            </button>
          )}
          <span className="tabular-nums">
            {activeTab.content.trim() ? activeTab.content.trim().split(/\s+/).filter(Boolean).length.toLocaleString() : 0} words
          </span>
        </div>
      </div>
      )}
    </main>
  );
}
