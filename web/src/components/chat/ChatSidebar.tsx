import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useTagMarkdownComponents } from '../common/TagText';
import {
  Activity,
  Archive,
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  FileCode2,
  FolderOpen,
  History,
  ListChecks,
  Loader2,
  MessageCircleQuestion,
  MessageSquarePlus,
  PenTool,
  Send,
  Slash,
  Sparkles,
  Square,
  UserPlus,
  Wrench,
  X
} from 'lucide-react';
import type {
  ArchivedSessionSummary,
  ChatTimelineEntry,
  CooldownState,
  EditorContextSelection,
  OpenTab,
  PromptRequestData,
  QuotaDashboard,
  ReviewRequestData,
  WorkspaceFileNode,
  WorkspaceTree
} from '../../types/ide';
import { AgentPlanCard } from './AgentPlanCard';
import { PromptCard } from './PromptCard';
import { ReviewCard } from './ReviewCard';

const IMMEDIATE_SLASH_COMMANDS = new Set(['/sync', '/status', '/help', '/new', '/archive', '/load', '/config']);

const SLASH_COMMANDS = [
  { cmd: '/write', desc: 'Write or edit chapter beats sequentially or targeted' },
  { cmd: '/butterfly', desc: 'Audit cross-chapter continuity ripples from a chapter & beat' },
  { cmd: '/plan', desc: 'Plan chapter beats, edit single beat, or add beat' },
  { cmd: '/bible', desc: 'Query, create, edit, list, or save Story Bible lore' },
  { cmd: '/init', desc: 'Seed Story Bible files from synopsis' },
  { cmd: '/export', desc: 'Compile clean manuscript (.md or .txt)' },
  { cmd: '/sync', desc: 'Sync workspace files to LanceDB Hybrid RAG' },
  { cmd: '/status', desc: 'Show project stats, active beat & quota summary' },
  { cmd: '/config', desc: 'Open Settings & API configuration' },
  { cmd: '/new', desc: 'Archive current chat and start fresh session' },
  { cmd: '/load', desc: 'Restore an archived conversation session' },
  { cmd: '/archive', desc: 'Archive active conversation to disk' },
  { cmd: '/help', desc: 'Display command guide' }
];

function flattenFilePaths(nodes: WorkspaceFileNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    if (n.type === 'file') out.push(n.path);
    else if (n.children) out.push(...flattenFilePaths(n.children));
  }
  return out;
}

interface ChatSidebarProps {
  timeline: ChatTimelineEntry[];
  isRunning: boolean;
  runningCommand: string | null;
  spinnerText: string | null;
  pendingPrompt: PromptRequestData | null;
  pendingReview: ReviewRequestData | null;
  editedDraftOverride?: string;
  cooldown: CooldownState | null;
  waitingDocTitle: string | null;
  activeTab: OpenTab | null;
  selection: EditorContextSelection | null;
  tree: WorkspaceTree | null;
  activeSessionId: string;
  archivedSessions: ArchivedSessionSummary[];
  quota: QuotaDashboard | null;
  onSendMessage: (
    text: string,
    editorContext: {
      includeActiveFile: boolean;
      activeFile?: { path: string; content: string } | null;
      selection?: EditorContextSelection | null;
      mentionedFiles: string[];
    } | null
  ) => void;
  onRespondPrompt: (requestId: string, payload: Record<string, unknown>) => void;
  onSkipCooldown: (requestId: string) => void;
  onCancelWorkflow: () => void;
  onOpenCenterEdit: (review: ReviewRequestData) => void;
  onOpenFileCitation: (relPath: string) => void;
  onNewSession: () => void;
  onArchiveSession: () => void;
  onLoadSession: (filename: string) => void;
  onOpenExport?: () => void;
}

interface QuickActionDef {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  icon: typeof Sparkles;
  mode: 'prefill' | 'command' | 'export';
  value: string;
}

const QUICK_ACTIONS: QuickActionDef[] = [
  {
    id: 'plan-write',
    label: 'Plan & Write Chapter',
    shortLabel: 'Plan & Write',
    description: 'Describe a chapter premise; Quillbot plans, clarifies & drafts beat-by-beat',
    icon: Sparkles,
    mode: 'prefill',
    value: 'I want to have a chapter where '
  },
  {
    id: 'plan-chapter',
    label: 'Plan a Chapter',
    shortLabel: 'Plan',
    description: 'Draft or edit beat blueprints for a chapter',
    icon: ListChecks,
    mode: 'command',
    value: '/plan'
  },
  {
    id: 'write-chapter',
    label: 'Write a Chapter',
    shortLabel: 'Write',
    description: 'Draft or revise chapter prose beat-by-beat',
    icon: PenTool,
    mode: 'command',
    value: '/write'
  },
  {
    id: 'add-character',
    label: 'Add Character / Lore',
    shortLabel: '+ Character',
    description: 'Add a new character or lore entry to Story Bible',
    icon: UserPlus,
    mode: 'prefill',
    value: 'Add a new character to story-bible/characters.md: '
  },
  {
    id: 'edit-bible',
    label: 'Edit Story Bible',
    shortLabel: 'Edit Bible',
    description: 'Safely update characters, locations, or world lore',
    icon: Wrench,
    mode: 'prefill',
    value: 'Edit story-bible/characters.md to '
  },
  {
    id: 'ask-story',
    label: 'Ask About Story',
    shortLabel: 'Ask Story',
    description: 'Query canon, continuity, or manuscript progress',
    icon: MessageCircleQuestion,
    mode: 'prefill',
    value: 'In our story so far, '
  },
  {
    id: 'export-ms',
    label: 'Export Manuscript',
    shortLabel: 'Export',
    description: 'Compile clean .md or .txt chapters for reading',
    icon: Download,
    mode: 'export',
    value: '/export'
  }
];

export function ChatSidebar({
  timeline,
  isRunning,
  runningCommand,
  spinnerText,
  pendingPrompt,
  pendingReview,
  editedDraftOverride,
  cooldown,
  waitingDocTitle,
  activeTab,
  selection,
  tree,
  activeSessionId,
  archivedSessions,
  quota,
  onSendMessage,
  onRespondPrompt,
  onSkipCooldown,
  onCancelWorkflow,
  onOpenCenterEdit,
  onOpenFileCitation,
  onNewSession,
  onArchiveSession,
  onLoadSession,
  onOpenExport
}: ChatSidebarProps) {
  const tagMarkdownComponents = useTagMarkdownComponents(undefined, true);
  const [inputText, setInputText] = useState('');
  const [includeActiveFile, setIncludeActiveFile] = useState(false);
  const [includeSelection, setIncludeSelection] = useState(true);
  const [mentionedFiles, setMentionedFiles] = useState<string[]>([]);
  const [showSessionMenu, setShowSessionMenu] = useState(false);
  const [showQuickBar, setShowQuickBar] = useState(false);
  const [slashIdx, setSlashIdx] = useState(0);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIdx, setMentionIdx] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!showSessionMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (sessionMenuRef.current && !sessionMenuRef.current.contains(e.target as Node)) {
        setShowSessionMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowSessionMenu(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showSessionMenu]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [timeline.length, pendingPrompt?.requestId, pendingReview?.requestId, spinnerText, cooldown?.remaining]);

  const attachableFiles = useMemo(() => {
    if (!tree) return [];
    return flattenFilePaths(tree.rawTree).filter((p) =>
      /^project\/chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(p.replace(/\\/g, '/'))
    );
  }, [tree]);

  const showSlashMenu = inputText.startsWith('/') && !inputText.includes(' ');
  const slashMatches = useMemo(() => {
    if (!showSlashMenu) return [];
    const q = inputText.toLowerCase();
    const filtered = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
    return filtered.length > 0 ? filtered : SLASH_COMMANDS;
  }, [showSlashMenu, inputText]);

  const mentionMatches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return attachableFiles.filter((p) => p.toLowerCase().includes(q)).slice(0, 8);
  }, [mentionQuery, attachableFiles]);

  const handleInputChange = (val: string) => {
    setInputText(val);
    setSlashIdx(0);
    setMentionIdx(0);
    const atMatch = val.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      setMentionQuery(atMatch[1]);
    } else {
      setMentionQuery(null);
    }
  };

  const applySlashCommand = (cmd: string) => {
    if (IMMEDIATE_SLASH_COMMANDS.has(cmd) && !isRunning) {
      setInputText('');
      setMentionQuery(null);
      onSendMessage(cmd, null);
      return;
    }
    setInputText(`${cmd} `);
  };

  const applyMention = (filePath: string) => {
    setMentionedFiles((prev) => (prev.includes(filePath) ? prev : [...prev, filePath]));
    setInputText((prev) => prev.replace(/(?:^|\s)@[^\s]*$/, ' ').trimStart());
    setMentionQuery(null);
  };

  const handleSend = () => {
    const trimmed = inputText.trim();
    if (!trimmed || isRunning) return;

    const mergedMentions = [...mentionedFiles];
    const inlineAtMatches = trimmed.matchAll(/(?:^|\s)@([^\s,;:!?]+)/g);
    for (const m of inlineAtMatches) {
      let cand = m[1].replace(/\\/g, '/').replace(/^\/+/, '');
      if (/^chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(cand)) {
        cand = `project/${cand}`;
      }
      if (attachableFiles.includes(cand) && !mergedMentions.includes(cand)) {
        mergedMentions.push(cand);
      }
    }

    const hasContext =
      (includeActiveFile && activeTab && !activeTab.specialKind) ||
      (includeSelection && selection && selection.text.trim()) ||
      mergedMentions.length > 0;

    onSendMessage(
      trimmed,
      hasContext
        ? {
            includeActiveFile: Boolean(includeActiveFile && activeTab && !activeTab.specialKind),
            activeFile:
              includeActiveFile && activeTab && !activeTab.specialKind
                ? { path: activeTab.path, content: activeTab.content }
                : null,
            selection: includeSelection ? selection : null,
            mentionedFiles: mergedMentions
          }
        : null
    );
    setInputText('');
    setMentionQuery(null);
    setMentionedFiles([]);
  };

  const handleQuickAction = (qa: QuickActionDef) => {
    if (isRunning) return;
    if (qa.mode === 'export') {
      if (onOpenExport) {
        onOpenExport();
      } else {
        onSendMessage('/export', null);
      }
      return;
    }
    if (qa.mode === 'command') {
      onSendMessage(qa.value, null);
      return;
    }
    setInputText(qa.value);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      const el = composerInputRef.current;
      if (el) {
        el.focus();
        const len = qa.value.length;
        el.setSelectionRange(len, len);
      }
    });
  };

  return (
    <aside
      className="h-full flex flex-col border-l min-w-0"
      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
    >
      {/* Header with Session Switcher */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0 relative"
        style={{ borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
            Quillbot Agent
          </span>

          <div ref={sessionMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setShowSessionMenu((v) => !v)}
              className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
              title="Switch, archive, or create conversation sessions"
            >
              <History className="w-3 h-3" />
              <span className="truncate max-w-[110px]">{activeSessionId || 'session'}</span>
              <ChevronDown className="w-3 h-3" />
            </button>

            {showSessionMenu && (
              <div
                className="absolute left-0 top-7 w-72 rounded-lg border shadow-2xl p-2 z-50 text-xs space-y-1.5"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
              >
                <div className="flex items-center gap-1 pb-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
                  <button
                    type="button"
                    onClick={() => {
                      onNewSession();
                      setShowSessionMenu(false);
                    }}
                    className="flex-1 flex items-center justify-center gap-1 px-2 py-1 rounded font-medium"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    <MessageSquarePlus className="w-3 h-3" />
                    New Session
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      onArchiveSession();
                      setShowSessionMenu(false);
                    }}
                    className="flex items-center gap-1 px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border)' }}
                  >
                    <Archive className="w-3 h-3" />
                    Archive
                  </button>
                </div>

                <div className="text-[10px] uppercase tracking-wider px-1" style={{ color: 'var(--text-muted)' }}>
                  Archived Sessions ({archivedSessions.length})
                </div>
                <div className="max-h-48 overflow-y-auto space-y-1">
                  {archivedSessions.map((s) => (
                    <button
                      key={s.filename}
                      type="button"
                      onClick={() => {
                        onLoadSession(s.filename);
                        setShowSessionMenu(false);
                      }}
                      className="w-full text-left px-2 py-1.5 rounded border hover:bg-[var(--bg-hover)]"
                      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
                    >
                      <div className="font-medium truncate flex items-center justify-between">
                        <span>{s.id}</span>
                        <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {s.turnCount} turns
                        </span>
                      </div>
                      <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
                        {s.preview || 'Empty session'}
                      </div>
                    </button>
                  ))}
                  {archivedSessions.length === 0 && (
                    <div className="px-2 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      No archived sessions yet.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          {isRunning && (
            <button
              type="button"
              onClick={onCancelWorkflow}
              title="Stop active workflow"
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] border"
              style={{
                background: 'var(--danger-bg)',
                borderColor: 'var(--danger-border)',
                color: 'var(--danger-text)'
              }}
            >
              <Square className="w-3 h-3 fill-current" />
              Stop
            </button>
          )}
        </div>
      </div>

      {/* Chat & Workflow Stream */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-3 space-y-3">
        {timeline.length === 0 && !isRunning && !pendingPrompt && !pendingReview && (
          <div className="space-y-3 py-2">
            <div className="space-y-1 px-0.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>
                <BookOpen className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />
                <span>Autonomous Story Agent</span>
              </div>
              <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                Ask anything in plain English or pick a quick action below — Quillbot plans, confirms with you, and executes beat-by-beat.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {QUICK_ACTIONS.map((qa) => {
                const Icon = qa.icon;
                return (
                  <button
                    key={qa.id}
                    type="button"
                    disabled={isRunning}
                    onClick={() => handleQuickAction(qa)}
                    className={`text-left rounded-lg border p-2.5 space-y-1 transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45 ${
                      qa.id === 'plan-write' ? 'col-span-2' : ''
                    }`}
                    style={{
                      background: qa.id === 'plan-write' ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                      borderColor: qa.id === 'plan-write' ? 'var(--accent)' : 'var(--border)'
                    }}
                  >
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: 'var(--text-primary)' }}>
                      <Icon className="w-3.5 h-3.5 shrink-0" style={{ color: qa.id === 'plan-write' ? 'var(--accent-hover)' : 'var(--cyan)' }} />
                      <span className="truncate">{qa.label}</span>
                    </div>
                    <div className="text-[10px] leading-snug line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                      {qa.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {timeline.map((item) => {
          if (item.kind === 'agent-plan' && item.agentPlan) {
            return <AgentPlanCard key={item.id} plan={item.agentPlan} />;
          }

          if (item.kind === 'user') {
            return (
              <div key={item.id} className="flex flex-col items-end gap-1">
                {item.contextBadges && item.contextBadges.length > 0 && (
                  <div className="flex flex-wrap justify-end gap-1">
                    {item.contextBadges.map((b, i) => (
                      <span
                        key={i}
                        className="text-[10px] px-1.5 py-0.5 rounded border"
                        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)', color: 'var(--cyan)' }}
                      >
                        {b}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  className="max-w-[90%] rounded-lg px-3 py-2 text-xs whitespace-pre-wrap"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  {item.content}
                </div>
              </div>
            );
          }

          if (item.kind === 'log') {
            const logStyle =
              item.level === 'error'
                ? { background: 'var(--danger-bg)', borderColor: 'var(--danger-border)', color: 'var(--danger-text)' }
                : item.level === 'warn'
                  ? { background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }
                  : item.level === 'success'
                    ? { background: 'var(--success-bg)', borderColor: 'var(--success-border)', color: 'var(--success-text)' }
                    : { background: 'var(--bg-elevated)', borderColor: 'var(--border)', color: 'var(--text-secondary)' };
            return (
              <div key={item.id} className="rounded-md border px-2.5 py-1.5 text-[11px] quill-markdown" style={logStyle}>
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={tagMarkdownComponents}>{item.content}</ReactMarkdown>
              </div>
            );
          }

          return (
            <div
              key={item.id}
              className="rounded-lg border p-3 text-xs space-y-2"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
            >
              {item.streamLabel && (
                <div className="text-[11px] font-semibold flex items-center gap-1.5" style={{ color: 'var(--cyan)' }}>
                  {item.isStreaming && <Loader2 className="w-3 h-3 animate-spin" />}
                  <span>{item.streamLabel}</span>
                </div>
              )}

              {item.improvisedQuery && (
                <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                  RAG query: “{item.improvisedQuery}”
                </div>
              )}

              <div className="quill-markdown">
                <ReactMarkdown remarkPlugins={[remarkGfm]} components={tagMarkdownComponents}>{item.content || ' '}</ReactMarkdown>
              </div>

              {item.citations && item.citations.length > 0 && (
                <div className="pt-1.5 border-t flex flex-wrap gap-1" style={{ borderColor: 'var(--border)' }}>
                  {item.citations.map((src) => (
                    <button
                      key={src}
                      type="button"
                      onClick={() => onOpenFileCitation(src)}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border hover:bg-[var(--bg-hover)]"
                      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)', color: 'var(--cyan)' }}
                    >
                      <FolderOpen className="w-2.5 h-2.5" />
                      {src}
                    </button>
                  ))}
                </div>
              )}

              {!item.isStreaming && item.tpmInfo && (
                <div
                  className="pt-1.5 border-t flex items-center justify-between gap-2 text-[10px] tabular-nums"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                >
                  <span>
                    TPM used:{' '}
                    <strong style={{ color: 'var(--text-secondary)' }}>
                      {item.tpmInfo.usedTpm.toLocaleString()}
                    </strong>{' '}
                    / {item.tpmInfo.limitTpm.toLocaleString()}
                    {item.tpmInfo.tokensUsed ? ` (+${item.tpmInfo.tokensUsed.toLocaleString()} tokens)` : ''}
                  </span>
                  <span className="truncate max-w-[120px]" title={item.tpmInfo.model}>
                    {item.tpmInfo.model.split('/').pop()}
                  </span>
                </div>
              )}
            </div>
          );
        })}

        {/* Active Spinner */}
        {spinnerText && (
          <div
            className="flex items-center gap-2 px-2.5 py-1.5 rounded border text-[11px]"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: 'var(--accent-hover)' }} />
            <span>{spinnerText}</span>
          </div>
        )}

        {/* Active Generation / 429 Cooldown */}
        {cooldown && (
          <div
            className="px-3 py-2 rounded-lg border text-xs space-y-1.5"
            style={{
              background: 'var(--warn-bg)',
              borderColor: 'var(--warn-border)',
              color: 'var(--warn-text)'
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium">
                <Clock className="w-3.5 h-3.5 animate-pulse" style={{ color: 'var(--warn)' }} />
                {cooldown.reason === 'rate_limit_429' ? 'Groq 429 Rate Limit' : 'Rate Limit Cooldown'}: {cooldown.remaining}s
              </span>
              {cooldown.isPaid && (
                <button
                  type="button"
                  onClick={() => onSkipCooldown(cooldown.requestId)}
                  className="px-2 py-0.5 rounded border text-[10px] font-medium"
                  style={{
                    background: 'var(--success-bg)',
                    borderColor: 'var(--success-border)',
                    color: 'var(--success-text)'
                  }}
                >
                  Skip [Space]
                </button>
              )}
            </div>
            <div className="w-full h-1.5 rounded-full overflow-hidden bg-black/20">
              <div
                className="h-full transition-all duration-500"
                style={{
                  background: 'var(--warn-bar)',
                  width: `${Math.max(5, Math.min(100, ((cooldown.total - cooldown.remaining) / Math.max(1, cooldown.total)) * 100))}%`
                }}
              />
            </div>
          </div>
        )}

        {/* Waiting on Center-Pane Clarifications */}
        {waitingDocTitle && (
          <div
            className="rounded-lg border p-3 text-xs flex items-center gap-2"
            style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}
          >
            <FileCode2 className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
            <div>
              <div className="font-semibold">Editing in Center Pane</div>
              <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                Complete <strong>{waitingDocTitle}</strong> in the center editor and click Submit (or Skip).
              </div>
            </div>
          </div>
        )}

        {/* Active Interactive Prompt or Review Card */}
        {pendingPrompt && <PromptCard prompt={pendingPrompt} onRespond={onRespondPrompt} />}
        {pendingReview && (
          <ReviewCard
            review={pendingReview}
            editedDraftOverride={editedDraftOverride}
            onRespond={onRespondPrompt}
            onOpenCenterEdit={onOpenCenterEdit}
          />
        )}
      </div>

      {/* Composer */}
      <div className="p-2.5 border-t space-y-2 shrink-0 relative" style={{ borderColor: 'var(--border)' }}>
        {/* Expanded Quick Actions tray (renders above the single chip row) */}
        {timeline.length > 0 && showQuickBar && (
          <div className="flex flex-wrap gap-1">
            {QUICK_ACTIONS.map((qa) => {
              const Icon = qa.icon;
              return (
                <button
                  key={qa.id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => {
                    handleQuickAction(qa);
                    setShowQuickBar(false);
                  }}
                  title={qa.description}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)] disabled:opacity-40"
                  style={{
                    background: 'var(--bg-elevated)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)'
                  }}
                >
                  <Icon className="w-2.5 h-2.5" style={{ color: 'var(--cyan)' }} />
                  <span>{qa.shortLabel}</span>
                </button>
              );
            })}
          </div>
        )}
        {/* Slash Autocomplete Menu */}
        {showSlashMenu && slashMatches.length > 0 && (
          <div
            className="absolute left-2.5 right-2.5 bottom-full mb-1 rounded-lg border shadow-2xl max-h-60 overflow-y-auto z-40 p-1"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            {slashMatches.map((item, idx) => (
              <button
                key={item.cmd}
                type="button"
                onClick={() => applySlashCommand(item.cmd)}
                className="w-full text-left px-2.5 py-1.5 rounded text-xs flex items-center justify-between gap-2"
                style={{
                  background: idx === slashIdx ? 'var(--accent-soft)' : 'transparent',
                  color: 'var(--text-primary)'
                }}
              >
                <span className="font-semibold text-[var(--cyan)]">{item.cmd}</span>
                <span className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                  {item.desc}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* @File Mention Autocomplete (Chapters & Plans only) */}
        {mentionQuery !== null && (
          <div
            className="absolute left-2.5 right-2.5 bottom-full mb-1 rounded-lg border shadow-2xl max-h-48 overflow-y-auto z-40 p-1"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
          >
            {mentionMatches.length > 0 ? (
              mentionMatches.map((filePath, idx) => (
                <button
                  key={filePath}
                  type="button"
                  onClick={() => applyMention(filePath)}
                  className="w-full text-left px-2.5 py-1 rounded text-xs flex items-center gap-2 hover:bg-[var(--bg-hover)]"
                  style={{
                    background: idx === mentionIdx ? 'var(--accent-soft)' : 'transparent'
                  }}
                >
                  <AtSign className="w-3 h-3 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                  <span className="truncate">{filePath}</span>
                </button>
              ))
            ) : (
              <div className="px-2.5 py-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                No matching chapter or plan files (only chapter &amp; plan files can be attached with @).
              </div>
            )}
          </div>
        )}

        {/* Context Chips + Inline Quick Actions Toggle */}
        <div className="flex flex-wrap items-center gap-1">
          {timeline.length > 0 && (
            <button
              type="button"
              onClick={() => setShowQuickBar((v) => !v)}
              className="inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border hover:bg-[var(--bg-hover)] shrink-0"
              style={{
                background: showQuickBar ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                borderColor: showQuickBar ? 'var(--accent)' : 'var(--border)',
                color: showQuickBar ? 'var(--accent-hover)' : 'var(--text-secondary)'
              }}
            >
              <Sparkles className="w-2.5 h-2.5" style={{ color: 'var(--accent-hover)' }} />
              <span>Quick Actions</span>
              {showQuickBar ? <ChevronDown className="w-2.5 h-2.5" /> : <ChevronUp className="w-2.5 h-2.5" />}
            </button>
          )}
          {activeTab && !activeTab.specialKind && (
            <button
              type="button"
              onClick={() => setIncludeActiveFile((v) => !v)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border transition-colors"
              style={{
                background: includeActiveFile ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                borderColor: includeActiveFile ? 'var(--accent)' : 'var(--border)',
                color: includeActiveFile ? 'var(--accent-hover)' : 'var(--text-muted)'
              }}
              title="Toggle attaching active Center Editor file to RAG query"
            >
              {includeActiveFile ? <Check className="w-2.5 h-2.5" /> : <FileCode2 className="w-2.5 h-2.5" />}
              <span>Active: {activeTab.name}</span>
            </button>
          )}

          {selection && selection.text.trim() && (
            <button
              type="button"
              onClick={() => setIncludeSelection((v) => !v)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border"
              style={{
                background: includeSelection ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                borderColor: includeSelection ? 'var(--accent)' : 'var(--border)',
                color: includeSelection ? 'var(--cyan)' : 'var(--text-muted)'
              }}
              title="Toggle attaching selected lines from Center Editor"
            >
              <span>
                Sel L{selection.startLine}–{selection.endLine}
              </span>
            </button>
          )}

          {mentionedFiles.map((fp) => (
            <span
              key={fp}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border"
              style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
            >
              <span>@{fp.split('/').pop()}</span>
              <button
                type="button"
                onClick={() => setMentionedFiles((prev) => prev.filter((p) => p !== fp))}
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </span>
          ))}
        </div>

        {/* Input Box */}
        <div
          className="rounded-lg border p-2 flex flex-col gap-1.5"
          style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)' }}
        >
          <textarea
            ref={composerInputRef}
            rows={2}
            value={inputText}
            disabled={isRunning}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (showSlashMenu && slashMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSlashIdx((i) => (i + 1) % slashMatches.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSlashIdx((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  applySlashCommand(slashMatches[slashIdx].cmd);
                  return;
                }
              }
              if (mentionQuery !== null && mentionMatches.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMentionIdx((i) => (i + 1) % mentionMatches.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMentionIdx((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
                  return;
                }
                if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
                  e.preventDefault();
                  applyMention(mentionMatches[mentionIdx % mentionMatches.length]);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setMentionQuery(null);
                  return;
                }
              }
              if (e.key === 'Escape' && inputText) {
                e.preventDefault();
                setInputText('');
                setMentionQuery(null);
                return;
              }
              if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={
              isRunning
                ? `Running ${runningCommand || 'workflow'}…`
                : 'Ask about your story, @file, or type / for commands…'
            }
            className="w-full bg-transparent text-xs outline-none resize-none disabled:opacity-50"
            style={{ color: 'var(--text-primary)' }}
          />
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>
              <button
                type="button"
                onClick={() => handleInputChange('/')}
                className="flex items-center gap-0.5 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)]"
              >
                <Slash className="w-3 h-3" />
                Commands
              </button>
              <button
                type="button"
                onClick={() => handleInputChange(`${inputText}${inputText && !inputText.endsWith(' ') ? ' ' : ''}@`)}
                className="flex items-center gap-0.5 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover)]"
                title="Attach a chapter or plan file (@)"
              >
                <AtSign className="w-3 h-3 shrink-0" />
                <span className="whitespace-nowrap">Attach</span>
              </button>
            </div>
            <button
              type="button"
              disabled={!inputText.trim() || isRunning}
              onClick={handleSend}
              className="flex items-center gap-1 px-2.5 py-1 rounded text-xs font-medium disabled:opacity-40"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Send className="w-3 h-3" />
              Send
            </button>
          </div>
        </div>

        {/* Single Daily Usage Left Bar (0% to 100%) */}
        {quota && (
          <div className="pt-1">
            {(() => {
              const pct = Number.isFinite(quota.dailyRemainingPct)
                ? Math.max(0, Math.min(100, Math.round(quota.dailyRemainingPct)))
                : 100;
              const isUncapped = Boolean(quota.isUncapped || quota.isPaid);
              const barColor =
                isUncapped || pct > 50
                  ? 'var(--success)'
                  : pct > 20
                    ? 'var(--warn)'
                    : '#ef4444';
              const tooltip = isUncapped
                ? 'Pay-As-You-Go / Uncapped daily usage'
                : quota.bottleneckModel && quota.bottleneckMetric
                  ? `Daily usage left (${pct}% — lowest remaining: ${quota.bottleneckMetric} on ${quota.bottleneckModel.split('/').pop()})`
                  : `Daily usage left: ${pct}%`;
              return (
                <div className="space-y-1" title={tooltip}>
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="inline-flex items-center gap-1 font-medium" style={{ color: 'var(--text-secondary)' }}>
                      <Activity className="w-3 h-3" style={{ color: 'var(--cyan)' }} />
                      Daily Usage Left
                    </span>
                    <span className="font-semibold tabular-nums" style={{ color: barColor }}>
                      {isUncapped ? '100% · Uncapped' : `${pct}%`}
                    </span>
                  </div>
                  <div
                    className="w-full h-1.5 rounded-full overflow-hidden"
                    style={{ background: 'var(--bg-elevated)' }}
                    role="progressbar"
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Daily usage left"
                  >
                    <div
                      className="h-full rounded-full transition-all duration-300"
                      style={{
                        width: `${pct}%`,
                        background: barColor
                      }}
                    />
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </aside>
  );
}
