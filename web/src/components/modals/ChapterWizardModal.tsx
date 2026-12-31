import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FileText,
  Loader2,
  MapPin,
  Minimize2,
  PencilLine,
  RefreshCw,
  Save,
  Sparkles,
  UserPlus,
  Wand2,
  X
} from 'lucide-react';
import type { BibleEntityKind, ChapterWizardState, MissingBibleEntity, WizardBeatState } from '../../types/ide';
import { TagText, useTagMarkdownComponents } from '../common/TagText';

interface ChapterWizardModalProps {
  state: ChapterWizardState;
  onSubmitFoundation: (payload: { title: string; events: string; notes: string; advance?: boolean }) => Promise<void>;
  onSubmitBeat: (payload: { beatNum: number; events: string; notes: string; advance?: boolean }) => Promise<void>;
  onFinishPlan: (payload: { currentBeatNum?: number | null; events?: string; notes?: string }) => Promise<void>;
  onSubmitClarifications: (payload: { items?: Array<{ id: string; answer: string }>; skipAll?: boolean }) => Promise<void>;
  onUpdateFoundationDraft: (payload: { title?: string; content?: string }) => Promise<void>;
  onUpdateBeatPlanDraft: (payload: { beatNum: number; content: string }) => Promise<void>;
  onRetryBeatPlan: (payload: { beatNum: number; feedback?: string; fixCriticIndices?: number[] }) => Promise<void>;
  onQuickAddEntity?: (entity: MissingBibleEntity) => void;
  onResolveMissingEntity?: (payload: { kind: BibleEntityKind; name: string; resolution: 'added' | 'dismissed' }) => Promise<void>;
  onSavePlanOnly: () => Promise<void>;
  onApprovePlan: () => Promise<void>;
  onApprovePlanForQuestions: () => Promise<void>;
  onUpdateBeatWriteDraft: (payload: { beatNum: number; content: string }) => Promise<void>;
  onAcceptAllBeats: (drafts: Record<number, string>) => Promise<void>;
  onRegenerateLaterBeats: (fromBeatNum?: number) => Promise<void>;
  onRetryBeatWrite: (payload: { beatNum: number; feedback?: string; fixCriticIndices?: number[] }) => Promise<void>;
  onRegenerateStale: (beatNum: number) => Promise<void>;
  onDismissStale: (beatNum: number) => Promise<void>;
  onNavigate: (payload: { inputPage?: number; activeWriteBeatNum?: number; minimized?: boolean }) => Promise<void>;
  onSkipCooldown: () => Promise<void>;
  onClose: (cancelPending?: boolean, deleteUnsavedDraftFolder?: boolean) => Promise<void>;
  onOpenFile: (relPath: string) => void;
  onExportChapter: (chapterNum: number) => void;
}

function statusDotColor(status: string): string {
  if (status === 'ready' || status === 'accepted' || status === 'done') return 'var(--success)';
  if (status === 'generating' || status === 'queued') return 'var(--cyan)';
  if (status === 'error') return 'var(--danger)';
  return 'var(--text-muted)';
}

function StatusDotLabel(status: string): string {
  return status;
}
void StatusDotLabel;

export function ChapterWizardModal({
  state,
  onSubmitFoundation,
  onSubmitBeat,
  onFinishPlan,
  onSubmitClarifications,
  onUpdateFoundationDraft,
  onUpdateBeatPlanDraft,
  onRetryBeatPlan,
  onQuickAddEntity,
  onResolveMissingEntity,
  onSavePlanOnly,
  onApprovePlan: _onApprovePlan,
  onApprovePlanForQuestions,
  onUpdateBeatWriteDraft,
  onAcceptAllBeats,
  onRegenerateLaterBeats,
  onRetryBeatWrite,
  onRegenerateStale,
  onDismissStale,
  onNavigate,
  onSkipCooldown,
  onClose,
  onOpenFile,
  onExportChapter
}: ChapterWizardModalProps) {
  // Local form buffers for responsive typing
  const [titleInput, setTitleInput] = useState(state.foundation.title || '');
  const [chEventsInput, setChEventsInput] = useState(state.foundation.events || '');
  const [chNotesInput, setChNotesInput] = useState(state.foundation.notes || '');

  const currentBeatForInput = state.inputPage >= 1
    ? state.beats.find((b) => b.num === state.inputPage) || null
    : null;
  const [beatEventsInput, setBeatEventsInput] = useState('');
  const [beatNotesInput, setBeatNotesInput] = useState('');

  const [clarifyAnswers, setClarifyAnswers] = useState<Record<string, string>>({});
  const [editingPlanBeats, setEditingPlanBeats] = useState<Record<number, boolean>>({});
  const [editingFoundation, setEditingFoundation] = useState(false);
  const [foundationDraftBuffer, setFoundationDraftBuffer] = useState(state.foundation.draft || '');
  const [beatPlanDraftBuffers, setBeatPlanDraftBuffers] = useState<Record<number, string>>({});
  const foundationSaveTimerRef = useRef<number | null>(null);
  const beatPlanSaveTimersRef = useRef<Record<number, number>>({});
  const planFilePath = `project/chapter-${String(state.chapterNum).padStart(2, '0')}/plan.md`;
  const tagMarkdownComponents = useTagMarkdownComponents(planFilePath, true);
  const [planFeedbackMap, setPlanFeedbackMap] = useState<Record<number, string>>({});

  const [writeDraftBuffers, setWriteDraftBuffers] = useState<Record<number, string>>({});
  const [editedFromBeat, setEditedFromBeat] = useState<number | null>(null);
  const [writeViewMode, setWriteViewMode] = useState<'edit' | 'preview'>('edit');
  const [showRetryBox, setShowRetryBox] = useState(false);
  const [writeRetryFeedback, setWriteRetryFeedback] = useState('');
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [deleteUnsavedDraftFolder, setDeleteUnsavedDraftFolder] = useState(false);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Sync local buffers when switching input pages or chapters
  useEffect(() => {
    setTitleInput(state.foundation.title || '');
    setChEventsInput(state.foundation.events || '');
    setChNotesInput(state.foundation.notes || '');
  }, [state.chapterNum, state.inputPage === 0]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (state.inputPage >= 1) {
      setBeatEventsInput(currentBeatForInput?.events || '');
      setBeatNotesInput(currentBeatForInput?.notes || '');
    }
  }, [state.chapterNum, state.inputPage]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (state.phase === 'clarifications') {
      const init: Record<string, string> = {};
      for (const q of state.clarifications.items || []) {
        init[q.id] = q.answer || '';
      }
      setClarifyAnswers(init);
    }
  }, [state.phase, state.clarifications.items.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeWriteBeat: WizardBeatState | null = useMemo(() => {
    return state.beats.find((b) => b.num === state.activeWriteBeatNum) || state.beats[0] || null;
  }, [state.beats, state.activeWriteBeatNum]);

  useEffect(() => {
    if (!editingFoundation) {
      setFoundationDraftBuffer(state.foundation.draft || '');
    }
  }, [state.foundation.draft, editingFoundation]);

  useEffect(() => {
    setBeatPlanDraftBuffers((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const b of state.beats) {
        if (!editingPlanBeats[b.num] && next[b.num] !== (b.planDraft || '')) {
          next[b.num] = b.planDraft || '';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [state.beats, editingPlanBeats]);

  useEffect(() => {
    return () => {
      if (foundationSaveTimerRef.current) window.clearTimeout(foundationSaveTimerRef.current);
      for (const t of Object.values(beatPlanSaveTimersRef.current) as number[]) {
        window.clearTimeout(t);
      }
    };
  }, []);

  const queueFoundationDraftSave = (content: string) => {
    setFoundationDraftBuffer(content);
    if (foundationSaveTimerRef.current) window.clearTimeout(foundationSaveTimerRef.current);
    foundationSaveTimerRef.current = window.setTimeout(() => {
      onUpdateFoundationDraft({ content });
      foundationSaveTimerRef.current = null;
    }, 450);
  };

  const queueBeatPlanDraftSave = (beatNum: number, content: string) => {
    setBeatPlanDraftBuffers((prev) => ({ ...prev, [beatNum]: content }));
    if (beatPlanSaveTimersRef.current[beatNum]) window.clearTimeout(beatPlanSaveTimersRef.current[beatNum]);
    beatPlanSaveTimersRef.current[beatNum] = window.setTimeout(() => {
      onUpdateBeatPlanDraft({ beatNum, content });
      delete beatPlanSaveTimersRef.current[beatNum];
    }, 450);
  };

  // Seed/refresh per-beat local buffers whenever backend drafts arrive or reset (e.g. after Retry/Regenerate)
  useEffect(() => {
    setWriteDraftBuffers((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const b of state.beats) {
        if (b.writeStatus === 'queued' || b.writeStatus === 'generating') {
          if (next[b.num] !== b.writeDraft) {
            next[b.num] = b.writeDraft || '';
            changed = true;
          }
        } else if (next[b.num] === undefined || (!next[b.num] && b.writeDraft)) {
          next[b.num] = b.writeDraft || '';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [state.beats]);

  useEffect(() => {
    setShowRetryBox(false);
    setWriteRetryFeedback('');
  }, [activeWriteBeat?.num]);

  const sortedBeats = useMemo(
    () => [...state.beats].sort((a, b) => a.num - b.num),
    [state.beats]
  );

  const writeDraftBuffer = activeWriteBeat ? (writeDraftBuffers[activeWriteBeat.num] ?? activeWriteBeat.writeDraft ?? '') : '';

  const stillPlanning = useMemo(() => {
    return (
      state.foundation.status === 'queued' ||
      state.foundation.status === 'generating' ||
      sortedBeats.some((b) => b.planStatus === 'queued' || b.planStatus === 'generating')
    );
  }, [state.foundation.status, sortedBeats]);

  const stillWriting = useMemo(() => {
    return sortedBeats.some(
      (b) => b.writeStatus === 'queued' || b.writeStatus === 'generating' || b.writeStatus === 'idle'
    );
  }, [sortedBeats]);

  const allWriteDraftsPresent = useMemo(() => {
    if (sortedBeats.length === 0) return false;
    return sortedBeats.every((b) => {
      const val = writeDraftBuffers[b.num] ?? b.writeDraft ?? '';
      return Boolean(val.trim());
    });
  }, [sortedBeats, writeDraftBuffers]);

  const staleLaterFrom = editedFromBeat ?? state.staleLaterFromBeat ?? null;

  const groupedClarifications = useMemo(() => {
    const groups = new Map<number, { beatNum: number; beatTitle: string; items: typeof state.clarifications.items }>();
    for (const q of state.clarifications.items || []) {
      if (!groups.has(q.beatNum)) {
        groups.set(q.beatNum, { beatNum: q.beatNum, beatTitle: q.beatTitle, items: [] });
      }
      groups.get(q.beatNum)!.items.push(q);
    }
    return Array.from(groups.values()).sort((a, b) => a.beatNum - b.beatNum);
  }, [state.clarifications.items]);

  const paddedCh = String(state.chapterNum).padStart(2, '0');

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (err: any) {
      setError(err?.message || 'Action failed.');
    } finally {
      setBusy(null);
    }
  };

  // Minimized status is rendered in the bottom StatusBar
  if (state.minimized) {
    return null;
  }

  const stepperItems: Array<{ id: string; label: string; active: boolean; done: boolean }> = [
    {
      id: 'outline',
      label: 'Outline',
      active: state.phase === 'input',
      done: ['finishing_plan', 'plan_review', 'clarifications', 'writing', 'completed'].includes(state.phase)
    },
    {
      id: 'review',
      label: 'Review Plan',
      active: state.phase === 'plan_review' || state.phase === 'finishing_plan',
      done: ['clarifications', 'writing', 'completed'].includes(state.phase)
    },
    {
      id: 'questions',
      label: 'Questions',
      active: state.phase === 'clarifications',
      done: ['writing', 'completed'].includes(state.phase)
    },
    {
      id: 'write',
      label: 'Write Beats',
      active: state.phase === 'writing',
      done: state.phase === 'completed'
    },
    {
      id: 'done',
      label: 'Done',
      active: state.phase === 'completed',
      done: false
    }
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-sm p-3 sm:p-5">
      <div
        className="relative w-full max-w-4xl h-[min(86vh,760px)] rounded-2xl border shadow-2xl flex flex-col overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
      >
        {/* Header */}
        <div
          className="px-5 py-3 border-b flex items-center justify-between gap-3 shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <Wand2 className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold truncate">
                Chapter {state.chapterNum}{state.chapterTitle ? `: ${state.chapterTitle}` : ''}
              </div>
              <div className="flex items-center gap-1.5 text-[10px] mt-0.5 flex-wrap">
                {stepperItems.map((item, idx) => (
                  <span
                    key={item.id}
                    className="inline-flex items-center gap-1"
                    style={{
                      color: item.active
                        ? 'var(--accent-hover)'
                        : item.done
                          ? 'var(--success)'
                          : 'var(--text-muted)',
                      fontWeight: item.active ? 600 : 400
                    }}
                  >
                    {item.done && <Check className="w-2.5 h-2.5" />}
                    <span>{item.label}</span>
                    {idx < stepperItems.length - 1 && <span className="opacity-40">›</span>}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {state.activeJob && (
              <div
                className="hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px]"
                style={{
                  background: state.activeJob.status === 'cooldown' ? 'var(--warn-bg)' : 'var(--accent-soft)',
                  borderColor: state.activeJob.status === 'cooldown' ? 'var(--warn-border)' : 'var(--accent)',
                  color: state.activeJob.status === 'cooldown' ? 'var(--warn-text)' : 'var(--accent-hover)'
                }}
              >
                {state.activeJob.status === 'cooldown' ? (
                  <Clock className="w-3 h-3 shrink-0" />
                ) : (
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                )}
                <span className="truncate max-w-[180px]">
                  {state.activeJob.status === 'cooldown'
                    ? `Cooldown ${state.activeJob.cooldownRemaining}s`
                    : state.activeJob.label}
                </span>
                {state.activeJob.status === 'cooldown' && state.activeJob.isPaid && (
                  <button
                    type="button"
                    onClick={() => onSkipCooldown()}
                    className="underline ml-1"
                  >
                    Skip
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => onNavigate({ minimized: true })}
              title="Minimize to status bar"
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <Minimize2 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (state.phase === 'completed') {
                  onClose(true, false);
                } else {
                  setDeleteUnsavedDraftFolder(false);
                  setShowCancelConfirm(true);
                }
              }}
              title={state.phase === 'completed' ? 'Close' : 'Cancel chapter wizard'}
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)] hover:text-red-400"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Error banner */}
        {error && (
          <div
            className="mx-5 mt-3 rounded-lg border px-3 py-2 text-xs flex items-center justify-between gap-2 shrink-0"
            style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.08)' }}
          >
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="opacity-70 hover:opacity-100">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Main Content Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 text-xs">
          {/* PHASE 1: INPUT PAGES (FOUNDATION & BEATS) */}
          {state.phase === 'input' && state.inputPage === 0 && (
            <div className="max-w-2xl mx-auto space-y-4">
              <div>
                <h4 className="text-sm font-semibold">Chapter {state.chapterNum} Overview</h4>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Describe what happens in this chapter. Clicking <strong>Plan Next Beat</strong> immediately starts generating the chapter foundation in the background while you write Beat 1.
                </p>
              </div>

              <label className="block space-y-1">
                <span className="font-medium">Chapter Name (Optional)</span>
                <input
                  type="text"
                  autoFocus
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  placeholder="e.g. The Sounding Line"
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)]"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium">What happens in this chapter?</span>
                <textarea
                  rows={5}
                  value={chEventsInput}
                  onChange={(e) => setChEventsInput(e.target.value)}
                  placeholder="Describe the core plot events, turning points, and end state of this chapter…"
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium">Author Notes & Constraints (Optional)</span>
                <textarea
                  rows={3}
                  value={chNotesInput}
                  onChange={(e) => setChNotesInput(e.target.value)}
                  placeholder="Exact lines to keep, things NOT to reveal yet, pacing or tone constraints…"
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>
            </div>
          )}

          {state.phase === 'input' && state.inputPage >= 1 && (
            <div className="max-w-2xl mx-auto space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Beat {state.inputPage}</h4>
                  <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    Outline this beat in your own words. Earlier beats keep generating quietly in the background respecting rate limits & cooldowns.
                  </p>
                </div>
                {currentBeatForInput && (
                  <span
                    className="inline-flex items-center gap-1.5 text-[10px] px-2 py-0.5 rounded-full border shrink-0"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusDotColor(currentBeatForInput.planStatus) }} />
                    Plan: {currentBeatForInput.planStatus}
                  </span>
                )}
              </div>

              <label className="block space-y-1">
                <span className="font-medium">What happens in Beat {state.inputPage}?</span>
                <textarea
                  rows={6}
                  autoFocus
                  value={beatEventsInput}
                  onChange={(e) => setBeatEventsInput(e.target.value)}
                  placeholder="Chronological scene events, movements, and key dialogue lines…"
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>

              <label className="block space-y-1">
                <span className="font-medium">Beat Author Notes / Dialogue / Tone (Optional)</span>
                <textarea
                  rows={3}
                  value={beatNotesInput}
                  onChange={(e) => setBeatNotesInput(e.target.value)}
                  placeholder='Verbatim lines (e.g. Maren to Vance: "Slack water won&apos;t hold."), emotional subtext, silences…'
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>
            </div>
          )}

          {/* PHASE 2: PROGRESSIVE PLAN REVIEW (READY BEATS EDITABLE, GENERATING BEATS INLINE) */}
          {(state.phase === 'plan_review' || state.phase === 'finishing_plan') && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <h4 className="text-sm font-semibold">Review Chapter {state.chapterNum} Plan</h4>
                  <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    {stillPlanning
                      ? 'Edit ready sections now while remaining beats finish generating below.'
                      : 'Edit any beat, resolve Plan Critic notes, then approve to answer clarifying questions.'}
                  </p>
                </div>
                {stillPlanning && (
                  <span
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px]"
                    style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
                  >
                    <Loader2 className="w-3 h-3 animate-spin" />
                    <span>Generating remaining sections…</span>
                  </span>
                )}
              </div>

              {/* Foundation Card */}
              <div
                className="rounded-xl border p-3.5 space-y-2"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-xs">Chapter Foundation</span>
                    <span
                      className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border"
                      style={{ borderColor: 'var(--border)', color: statusDotColor(state.foundation.status) }}
                    >
                      {(state.foundation.status === 'generating' || state.foundation.status === 'queued') && (
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                      )}
                      {state.foundation.status}
                    </span>
                  </div>
                  {state.foundation.status !== 'generating' && state.foundation.status !== 'queued' && (
                    <button
                      type="button"
                      onClick={() => setEditingFoundation((v) => !v)}
                      className="text-[11px] inline-flex items-center gap-1 px-2 py-0.5 rounded border hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      {editingFoundation ? <Eye className="w-3 h-3" /> : <PencilLine className="w-3 h-3" />}
                      <span>{editingFoundation ? 'Preview' : 'Edit'}</span>
                    </button>
                  )}
                </div>
                {state.foundation.status === 'generating' || state.foundation.status === 'queued' ? (
                  <div className="py-6 flex flex-col items-center justify-center gap-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--cyan)' }} />
                    <span>
                      {state.foundation.status === 'queued'
                        ? 'Queued to generate Chapter Foundation…'
                        : 'Generating Chapter Foundation…'}
                    </span>
                  </div>
                ) : editingFoundation ? (
                  <textarea
                    rows={6}
                    value={foundationDraftBuffer}
                    onChange={(e) => queueFoundationDraftSave(e.target.value)}
                    onBlur={() => {
                      if (foundationSaveTimerRef.current) {
                        window.clearTimeout(foundationSaveTimerRef.current);
                        foundationSaveTimerRef.current = null;
                        onUpdateFoundationDraft({ content: foundationDraftBuffer });
                      }
                    }}
                    className="w-full px-2.5 py-2 rounded-lg border font-mono text-xs outline-none resize-y"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                ) : (
                  <div className="prose-preview text-xs max-w-none">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={tagMarkdownComponents}>
                      {state.foundation.draft || `# Chapter ${state.chapterNum}: ${state.chapterTitle || 'Untitled'}`}
                    </ReactMarkdown>
                  </div>
                )}
              </div>

              {/* Beat Plan Cards */}
              {sortedBeats.map((b) => {
                const isPending = b.planStatus === 'queued' || b.planStatus === 'generating';
                const isEditing = Boolean(editingPlanBeats[b.num]);
                const critic = b.planCritic;
                const hasIssues = Boolean(!isPending && critic && !critic.passed && critic.issues?.length);
                return (
                  <div
                    key={b.num}
                    className="rounded-xl border p-3.5 space-y-2.5"
                    style={{
                      background: 'var(--bg-elevated)',
                      borderColor: hasIssues ? 'var(--warn-border)' : isPending ? 'var(--accent)' : 'var(--border)'
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-xs">
                          Beat {b.num}{b.title && b.title !== `Beat ${b.num}` ? `: ${b.title}` : ''}
                        </span>
                        {isPending && (
                          <span
                            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border"
                            style={{ borderColor: 'var(--border)', color: 'var(--cyan)' }}
                          >
                            <Loader2 className="w-2.5 h-2.5 animate-spin" />
                            {b.planStatus}
                          </span>
                        )}
                        {!isPending && critic && (
                          <span
                            className="text-[10px] px-1.5 py-0.5 rounded-full border"
                            style={{
                              borderColor: critic.passed ? 'var(--success-border)' : 'var(--warn-border)',
                              background: critic.passed ? 'var(--success-bg)' : 'var(--warn-bg)',
                              color: critic.passed ? 'var(--success-text)' : 'var(--warn-text)'
                            }}
                          >
                            {critic.passed ? 'Critic Passed' : `${critic.issues.length} issue(s)`}
                          </span>
                        )}
                      </div>
                      {!isPending && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditingPlanBeats((prev) => ({ ...prev, [b.num]: !prev[b.num] }))}
                            className="text-[11px] inline-flex items-center gap-1 px-2 py-0.5 rounded border hover:bg-[var(--bg-hover)]"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            {isEditing ? <Eye className="w-3 h-3" /> : <PencilLine className="w-3 h-3" />}
                            <span>{isEditing ? 'Preview' : 'Edit'}</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {isPending ? (
                      <div className="py-6 flex flex-col items-center justify-center gap-2 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                        <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--cyan)' }} />
                        <span>
                          {b.planStatus === 'queued'
                            ? `Queued to generate Beat ${b.num} plan…`
                            : `Generating Beat ${b.num} plan…`}
                        </span>
                        {b.events && (
                          <div className="text-[10px] opacity-70 max-w-md text-center truncate">
                            Outline: {b.events}
                          </div>
                        )}
                      </div>
                    ) : (
                      <>
                        {b.planError && (
                          <div className="text-[11px] px-2.5 py-1.5 rounded border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                            {b.planError}
                          </div>
                        )}
                        {isEditing ? (
                          <textarea
                            rows={8}
                            value={beatPlanDraftBuffers[b.num] ?? b.planDraft}
                            onChange={(e) => queueBeatPlanDraftSave(b.num, e.target.value)}
                            onBlur={() => {
                              if (beatPlanSaveTimersRef.current[b.num]) {
                                window.clearTimeout(beatPlanSaveTimersRef.current[b.num]);
                                delete beatPlanSaveTimersRef.current[b.num];
                                onUpdateBeatPlanDraft({ beatNum: b.num, content: beatPlanDraftBuffers[b.num] ?? b.planDraft });
                              }
                            }}
                            className="w-full px-2.5 py-2 rounded-lg border font-mono text-xs outline-none resize-y"
                            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                        ) : (
                          <div className="prose-preview text-xs max-w-none">
                            <ReactMarkdown remarkPlugins={[remarkGfm]} components={tagMarkdownComponents}>
                              {b.planDraft}
                            </ReactMarkdown>
                          </div>
                        )}

                        {hasIssues && (
                          <div
                            className="rounded-lg border p-2.5 space-y-1 text-[11px]"
                            style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                          >
                            {critic!.issues.map((iss, idx) => (
                              <div key={idx}>• <TagText text={iss.description} currentFilePath={planFilePath} /></div>
                            ))}
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() =>
                                runAction(`fix-plan-${b.num}`, () =>
                                  onRetryBeatPlan({
                                    beatNum: b.num,
                                    fixCriticIndices: critic!.issues.map((_, i) => i)
                                  })
                                )
                              }
                              className="mt-1 inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-semibold hover:brightness-110"
                              style={{ borderColor: 'var(--warn-border)' }}
                            >
                              <Sparkles className="w-3 h-3" />
                              <span>Fix Critic Issues</span>
                            </button>
                          </div>
                        )}

                        {Array.isArray(critic?.missingEntities) && critic!.missingEntities!.length > 0 && (
                          <div
                            className="rounded-lg border p-2.5 space-y-1.5 text-[11px]"
                            style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
                          >
                            <div className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--accent-hover)' }}>
                              <UserPlus className="w-3.5 h-3.5" />
                              <span>New in Story Bible ({critic!.missingEntities!.length})</span>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {critic!.missingEntities!.map((ent) => (
                                <div
                                  key={`${ent.kind}:${ent.name}`}
                                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border"
                                  style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
                                  title={ent.context || `Not yet in story-bible/${ent.kind}.md`}
                                >
                                  {ent.kind === 'locations' ? (
                                    <MapPin className="w-3 h-3 shrink-0" style={{ color: 'var(--cyan)' }} />
                                  ) : (
                                    <UserPlus className="w-3 h-3 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                                  )}
                                  <span className="font-medium">{ent.name}</span>
                                  {onQuickAddEntity && (
                                    <button
                                      type="button"
                                      onClick={() => onQuickAddEntity(ent)}
                                      className="px-1.5 py-0.5 rounded text-[10px] font-semibold"
                                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                                    >
                                      Quick Add
                                    </button>
                                  )}
                                  {onResolveMissingEntity && (
                                    <button
                                      type="button"
                                      disabled={busy !== null}
                                      onClick={() =>
                                        runAction(`dismiss-ent-${b.num}-${ent.name}`, () =>
                                          onResolveMissingEntity({ kind: ent.kind, name: ent.name, resolution: 'dismissed' })
                                        )
                                      }
                                      className="px-1.5 py-0.5 rounded border text-[10px] hover:bg-[var(--bg-hover)]"
                                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                                    >
                                      Dismiss
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="flex items-center gap-2 pt-1">
                          <input
                            type="text"
                            value={planFeedbackMap[b.num] || ''}
                            onChange={(e) => setPlanFeedbackMap((prev) => ({ ...prev, [b.num]: e.target.value }))}
                            placeholder={`Optional feedback to regenerate Beat ${b.num}…`}
                            className="flex-1 px-2.5 py-1 rounded-md border text-[11px] outline-none"
                            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() =>
                              runAction(`retry-plan-${b.num}`, async () => {
                                await onRetryBeatPlan({ beatNum: b.num, feedback: planFeedbackMap[b.num] || '' });
                                setPlanFeedbackMap((prev) => ({ ...prev, [b.num]: '' }));
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            style={{ borderColor: 'var(--border-strong)' }}
                          >
                            <RefreshCw className="w-3 h-3" />
                            <span>Regenerate</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* PHASE 3: CLARIFYING QUESTIONS FOR APPROVED PLAN */}
          {state.phase === 'clarifications' && (
            <div className="max-w-2xl mx-auto space-y-4">
              <div>
                <h4 className="text-sm font-semibold">Clarifying Questions for Your Approved Plan</h4>
                <p className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Your answers go straight into <strong>Write Beats</strong> (without regenerating the plan) and are appended to <code>plan.md</code>.
                </p>
              </div>
              {state.clarifications.status === 'generating' ? (
                <div className="py-14 text-center space-y-3">
                  <Loader2 className="w-7 h-7 animate-spin mx-auto" style={{ color: 'var(--accent-hover)' }} />
                  <div className="text-xs font-medium">Generating clarifying questions from your approved plan…</div>
                </div>
              ) : (
                groupedClarifications.map((group) => (
                  <div
                    key={group.beatNum}
                    className="rounded-xl border p-3.5 space-y-3"
                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                  >
                    <div className="font-semibold text-xs" style={{ color: 'var(--accent-hover)' }}>
                      Beat {group.beatNum}: {group.beatTitle}
                    </div>
                    {group.items.map((q) => {
                      const currentAns = clarifyAnswers[q.id] ?? '';
                      const hasOptions = Array.isArray(q.options) && q.options.length > 0;
                      return (
                        <div key={q.id} className="space-y-1.5">
                          <div className="text-xs font-medium">
                            {q.qLabel}: {q.question}
                          </div>
                          {hasOptions && (
                            <div className="space-y-1.5 pt-0.5" role="group" aria-label={`Suggested answers for ${q.qLabel}`}>
                              {q.options!.map((opt, idx) => {
                                const isSelected = currentAns.trim() === opt.label.trim();
                                return (
                                  <button
                                    key={`${idx}-${opt.label}`}
                                    type="button"
                                    aria-pressed={isSelected}
                                    onClick={() => setClarifyAnswers((prev) => ({ ...prev, [q.id]: opt.label }))}
                                    className="w-full text-left px-2.5 py-2 rounded-lg border transition-colors flex items-start justify-between gap-2 hover:bg-[var(--bg-hover)]"
                                    style={{
                                      background: isSelected ? 'var(--accent-soft)' : 'var(--bg-panel)',
                                      borderColor: isSelected ? 'var(--accent)' : 'var(--border)',
                                      color: 'var(--text-primary)'
                                    }}
                                  >
                                    <span className="flex items-start gap-2 min-w-0">
                                      <span
                                        className="mt-0.5 w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0"
                                        style={{
                                          borderColor: isSelected ? 'var(--accent)' : 'var(--border-strong)',
                                          background: isSelected ? 'var(--accent)' : 'transparent',
                                          color: 'var(--accent-fg)'
                                        }}
                                      >
                                        {isSelected && <Check className="w-2.5 h-2.5" />}
                                      </span>
                                      <span className="leading-snug">{opt.label}</span>
                                    </span>
                                    {opt.recommended && (
                                      <span
                                        className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full border shrink-0 whitespace-nowrap"
                                        style={{
                                          background: 'var(--accent-soft)',
                                          borderColor: 'var(--accent)',
                                          color: 'var(--accent-hover)'
                                        }}
                                      >
                                        (Recommended)
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          <textarea
                            rows={2}
                            value={currentAns}
                            onChange={(e) => setClarifyAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                            placeholder={
                              hasOptions
                                ? 'Or write/edit your own answer (leave blank to skip)…'
                                : 'Optional answer (leave blank to skip)…'
                            }
                            className="w-full px-2.5 py-1.5 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                          />
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          )}

          {/* PHASE 5: BEAT-BY-BEAT WRITING WITH 1-BEAT PREFETCH */}
          {state.phase === 'writing' && activeWriteBeat && (
            <div className="space-y-3.5">
              {/* Beat Pills */}
              <div className="flex items-center gap-1.5 flex-wrap">
                {sortedBeats.map((b) => {
                  const isActive = b.num === activeWriteBeat.num;
                  return (
                    <button
                      key={b.num}
                      type="button"
                      onClick={() => onNavigate({ activeWriteBeatNum: b.num })}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] transition-colors"
                      style={{
                        background: isActive ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                        borderColor: isActive ? 'var(--accent)' : b.staleContinuity ? 'var(--warn-border)' : 'var(--border)',
                        color: isActive ? 'var(--accent-hover)' : 'var(--text-secondary)'
                      }}
                    >
                      <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusDotColor(b.writeStatus) }} />
                      <span>Beat {b.num}</span>
                      {b.writeStatus === 'accepted' && <Check className="w-3 h-3" style={{ color: 'var(--success)' }} />}
                      {b.staleContinuity && <AlertTriangle className="w-3 h-3" style={{ color: 'var(--warn-text)' }} />}
                    </button>
                  );
                })}
              </div>

              {/* 1-click Regenerate later beats pill after editing an earlier beat */}
              {staleLaterFrom !== null && sortedBeats.some((b) => b.num >= staleLaterFrom) && (
                <div
                  className="rounded-xl border px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                  style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      Earlier beat edited — later beats (Beat {staleLaterFrom}+) may be out of sync.
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        runAction('regen-later', async () => {
                          // Flush current buffer edits to backend first so regenerated later beats see them
                          if (activeWriteBeat) {
                            await onUpdateBeatWriteDraft({
                              beatNum: activeWriteBeat.num,
                              content: writeDraftBuffer
                            });
                          }
                          await onRegenerateLaterBeats(staleLaterFrom);
                          setEditedFromBeat(null);
                        })
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border font-semibold text-[11px] hover:brightness-110"
                      style={{ borderColor: 'var(--warn-border)' }}
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Regenerate later beats</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditedFromBeat(null)}
                      className="px-2 py-1 text-[11px] opacity-75 hover:opacity-100"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              {/* Stale Continuity Warning */}
              {activeWriteBeat.staleContinuity && staleLaterFrom === null && (
                <div
                  className="rounded-xl border px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  style={{ background: 'var(--warn-bg)', borderColor: 'var(--warn-border)', color: 'var(--warn-text)' }}
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>
                      {activeWriteBeat.staleReason || `Beat ${activeWriteBeat.num - 1} changed — Regenerate this beat for continuity?`}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => runAction('regen-stale', () => onRegenerateStale(activeWriteBeat.num))}
                      className="px-2.5 py-1 rounded-md border font-semibold text-[11px]"
                      style={{ borderColor: 'var(--warn-border)' }}
                    >
                      Regenerate
                    </button>
                    <button
                      type="button"
                      onClick={() => runAction('dismiss-stale', () => onDismissStale(activeWriteBeat.num))}
                      className="px-2.5 py-1 rounded-md border text-[11px] opacity-85 hover:opacity-100"
                      style={{ borderColor: 'var(--warn-border)' }}
                    >
                      Keep Draft
                    </button>
                  </div>
                </div>
              )}

              {/* Active Beat Body */}
              {activeWriteBeat.writeStatus === 'queued' || activeWriteBeat.writeStatus === 'generating' || activeWriteBeat.writeStatus === 'idle' ? (
                <div className="py-16 text-center space-y-3">
                  <Loader2 className="w-7 h-7 animate-spin mx-auto" style={{ color: 'var(--accent-hover)' }} />
                  <div className="text-sm font-medium">
                    {state.activeJob?.status === 'cooldown'
                      ? `Waiting for cooldown (${state.activeJob.cooldownRemaining}s)…`
                      : `Drafting Beat ${activeWriteBeat.num}: ${activeWriteBeat.title}…`}
                  </div>
                  <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                    Respecting Groq rate limits & running Continuity Critic before showing the draft.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-xs">
                      Beat {activeWriteBeat.num}: {activeWriteBeat.title}
                      {activeWriteBeat.writeStatus === 'accepted' && (
                        <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded-full" style={{ background: 'var(--success-bg)', color: 'var(--success-text)' }}>
                          Accepted
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1 rounded border p-0.5" style={{ borderColor: 'var(--border)' }}>
                      <button
                        type="button"
                        onClick={() => setWriteViewMode('edit')}
                        className="px-2 py-0.5 rounded text-[11px]"
                        style={{
                          background: writeViewMode === 'edit' ? 'var(--accent-soft)' : 'transparent',
                          color: writeViewMode === 'edit' ? 'var(--accent-hover)' : 'var(--text-muted)'
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => setWriteViewMode('preview')}
                        className="px-2 py-0.5 rounded text-[11px]"
                        style={{
                          background: writeViewMode === 'preview' ? 'var(--accent-soft)' : 'transparent',
                          color: writeViewMode === 'preview' ? 'var(--accent-hover)' : 'var(--text-muted)'
                        }}
                      >
                        Preview
                      </button>
                    </div>
                  </div>

                  {activeWriteBeat.writeError && (
                    <div className="text-xs px-3 py-2 rounded-lg border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                      {activeWriteBeat.writeError}
                    </div>
                  )}

                  {writeViewMode === 'edit' ? (
                    <textarea
                      rows={13}
                      value={writeDraftBuffer}
                      onChange={(e) => {
                        const nextVal = e.target.value;
                        setWriteDraftBuffers((prev) => ({ ...prev, [activeWriteBeat.num]: nextVal }));
                        const hasLaterDrafts = sortedBeats.some(
                          (b) =>
                            b.num > activeWriteBeat.num &&
                            (b.writeStatus === 'queued' || b.writeStatus === 'generating' || b.writeStatus === 'ready' || b.writeStatus === 'accepted')
                        );
                        if (hasLaterDrafts) {
                          const nextFrom = activeWriteBeat.num + 1;
                          setEditedFromBeat((curr) => (curr === null || nextFrom < curr ? nextFrom : curr));
                        }
                      }}
                      onBlur={() => {
                        if (writeDraftBuffer !== (activeWriteBeat.writeDraft || '')) {
                          onUpdateBeatWriteDraft({ beatNum: activeWriteBeat.num, content: writeDraftBuffer }).catch(() => {});
                        }
                      }}
                      className="w-full px-3.5 py-3 rounded-xl border text-xs leading-relaxed outline-none focus:border-[var(--accent)] resize-y font-serif"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                    />
                  ) : (
                    <div
                      className="rounded-xl border px-4 py-3 text-xs leading-relaxed prose-preview max-w-none font-serif"
                      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                    >
                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{writeDraftBuffer}</ReactMarkdown>
                    </div>
                  )}

                  {/* Continuity Critic Summary */}
                  {activeWriteBeat.writeCritic && (
                    <div
                      className="rounded-lg border p-2.5 text-[11px] space-y-1.5"
                      style={{
                        background: activeWriteBeat.writeCritic.passed ? 'var(--success-bg)' : 'var(--warn-bg)',
                        borderColor: activeWriteBeat.writeCritic.passed ? 'var(--success-border)' : 'var(--warn-border)',
                        color: activeWriteBeat.writeCritic.passed ? 'var(--success-text)' : 'var(--warn-text)'
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold">
                          Continuity Critic: {activeWriteBeat.writeCritic.passed ? 'PASSED' : `${activeWriteBeat.writeCritic.issues?.length || 0} issue(s)`}
                        </span>
                        {!activeWriteBeat.writeCritic.passed && activeWriteBeat.writeCritic.issues?.length > 0 && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() =>
                              runAction('fix-write-critic', () =>
                                onRetryBeatWrite({
                                  beatNum: activeWriteBeat.num,
                                  fixCriticIndices: activeWriteBeat.writeCritic!.issues.map((_, i) => i)
                                })
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-semibold"
                            style={{ borderColor: 'var(--warn-border)' }}
                          >
                            <Sparkles className="w-3 h-3" />
                            <span>Fix Critic Issues</span>
                          </button>
                        )}
                      </div>
                      {activeWriteBeat.writeCritic.issues?.map((iss, idx) => (
                        <div key={idx}>• {iss.description}</div>
                      ))}
                    </div>
                  )}

                  {showRetryBox && (
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="text"
                        autoFocus
                        value={writeRetryFeedback}
                        onChange={(e) => setWriteRetryFeedback(e.target.value)}
                        placeholder="Describe what to change in this beat…"
                        className="flex-1 px-3 py-1.5 rounded-lg border text-xs outline-none"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                      />
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() =>
                          runAction('retry-write', async () => {
                            await onRetryBeatWrite({ beatNum: activeWriteBeat.num, feedback: writeRetryFeedback });
                            setShowRetryBox(false);
                            setWriteRetryFeedback('');
                          })
                        }
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold"
                        style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                      >
                        Regenerate
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* PHASE 6: COMPLETED */}
          {state.phase === 'completed' && (
            <div className="max-w-lg mx-auto py-10 text-center space-y-4">
              <CheckCircle2 className="w-12 h-12 mx-auto" style={{ color: 'var(--success)' }} />
              <div className="space-y-1">
                <h4 className="text-base font-semibold">Chapter {state.chapterNum} Complete!</h4>
                <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  All beats have been committed to <code>project/chapter-{paddedCh}/chapter.md</code> and condensed into <code>.condensed/</code>.
                  {state.summaryStatus === 'generating' && ' Generating canonical chapter summary & updating story-so-far.md…'}
                  {state.summaryStatus === 'ready' && ' Chapter summary & story-so-far.md updated.'}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    onOpenFile(`project/chapter-${paddedCh}/chapter.md`);
                    onClose(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <FileText className="w-3.5 h-3.5" />
                  Open chapter.md
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onOpenFile(`project/chapter-${paddedCh}/summary.md`);
                    onClose(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border text-xs hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  Open summary.md
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onExportChapter(state.chapterNum);
                    onClose(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border text-xs hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <Download className="w-3.5 h-3.5" />
                  Export
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-3 border-t flex items-center justify-between gap-3 shrink-0 text-xs"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          {/* Left status strip */}
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            {state.phase === 'input' && (
              <>
                <button
                  type="button"
                  onClick={() => onNavigate({ inputPage: 0 })}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px]"
                  style={{
                    borderColor: state.inputPage === 0 ? 'var(--accent)' : 'var(--border)',
                    color: state.inputPage === 0 ? 'var(--accent-hover)' : 'var(--text-secondary)'
                  }}
                >
                  <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusDotColor(state.foundation.status) }} />
                  Foundation
                </button>
                {sortedBeats.map((b) => (
                  <button
                    key={b.num}
                    type="button"
                    onClick={() => onNavigate({ inputPage: b.num })}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px]"
                    style={{
                      borderColor: state.inputPage === b.num ? 'var(--accent)' : 'var(--border)',
                      color: state.inputPage === b.num ? 'var(--accent-hover)' : 'var(--text-secondary)'
                    }}
                  >
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusDotColor(b.planStatus) }} />
                    Beat {b.num}
                  </button>
                ))}
              </>
            )}

            {state.phase === 'writing' && (
              <span className="text-[11px] inline-flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
                {stillWriting ? (
                  <>
                    <Loader2 className="w-3 h-3 animate-spin" style={{ color: 'var(--cyan)' }} />
                    <span>
                      Drafted {sortedBeats.filter((b) => b.writeStatus === 'ready' || b.writeStatus === 'accepted').length} of {sortedBeats.length} beats…
                    </span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3 h-3" style={{ color: 'var(--success)' }} />
                    <span>All {sortedBeats.length} beats ready to review &amp; save.</span>
                  </>
                )}
              </span>
            )}
          </div>

          {/* Right action buttons */}
          <div className="flex items-center gap-2 shrink-0">
            {state.phase === 'input' && state.inputPage === 0 && (
              <button
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  runAction('foundation', () =>
                    onSubmitFoundation({
                      title: titleInput,
                      events: chEventsInput,
                      notes: chNotesInput,
                      advance: true
                    })
                  )
                }
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold disabled:opacity-60"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <span>Plan Next Beat</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}

            {state.phase === 'input' && state.inputPage >= 1 && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    runAction('back-beat', async () => {
                      await onSubmitBeat({
                        beatNum: state.inputPage,
                        events: beatEventsInput,
                        notes: beatNotesInput,
                        advance: false
                      });
                      await onNavigate({ inputPage: Math.max(0, state.inputPage - 1) });
                    })
                  }
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>Back</span>
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    runAction('next-beat', () =>
                      onSubmitBeat({
                        beatNum: state.inputPage,
                        events: beatEventsInput,
                        notes: beatNotesInput,
                        advance: true
                      })
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
                >
                  <span>Plan Next Beat</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    runAction('finish-plan', () =>
                      onFinishPlan({
                        currentBeatNum: state.inputPage,
                        events: beatEventsInput,
                        notes: beatNotesInput
                      })
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>Finish Chapter Plan</span>
                </button>
              </>
            )}

            {state.phase === 'clarifications' && state.clarifications.status !== 'generating' && (
              <>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => runAction('skip-q', () => onSubmitClarifications({ skipAll: true }))}
                  className="px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  Skip All &amp; Write
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    runAction('save-q', () =>
                      onSubmitClarifications({
                        items: state.clarifications.items.map((q) => ({
                          id: q.id,
                          answer: clarifyAnswers[q.id] ?? ''
                        }))
                      })
                    )
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Start Writing</span>
                </button>
              </>
            )}

            {(state.phase === 'plan_review' || state.phase === 'finishing_plan') && (
              <>
                <button
                  type="button"
                  disabled={busy !== null || stillPlanning}
                  onClick={() =>
                    runAction('save-plan', async () => {
                      await onSavePlanOnly();
                      await onClose(true, false);
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Save Plan &amp; Close</span>
                </button>
                <button
                  type="button"
                  disabled={busy !== null || stillPlanning || sortedBeats.length === 0}
                  onClick={() => runAction('approve-plan-q', () => onApprovePlanForQuestions())}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>{stillPlanning ? 'Generating Plan…' : 'Approve Plan & Continue to Questions'}</span>
                </button>
              </>
            )}

            {state.phase === 'writing' && activeWriteBeat && (
              <>
                <button
                  type="button"
                  onClick={() => setShowRetryBox((v) => !v)}
                  disabled={busy !== null || activeWriteBeat.writeStatus === 'generating' || activeWriteBeat.writeStatus === 'queued'}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Beat {activeWriteBeat.num}</span>
                </button>
                <button
                  type="button"
                  disabled={busy !== null || stillWriting || !allWriteDraftsPresent}
                  onClick={() =>
                    runAction('accept-all', () => {
                      const payload: Record<number, string> = {};
                      for (const b of sortedBeats) {
                        payload[b.num] = writeDraftBuffers[b.num] ?? b.writeDraft ?? '';
                      }
                      return onAcceptAllBeats(payload);
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>{stillWriting ? 'Drafting All Beats…' : 'Accept All & Finish Chapter'}</span>
                </button>
              </>
            )}

            {state.phase === 'completed' && (
              <button
                type="button"
                onClick={() => onClose(true, false)}
                className="px-4 py-1.5 rounded-lg font-semibold"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                Close
              </button>
            )}
          </div>
        </div>

        {/* Inline Cancel Confirmation Modal */}
        {showCancelConfirm && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4">
            <div
              className="w-full max-w-md rounded-xl border shadow-2xl p-5 space-y-4"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
            >
              <div className="space-y-1">
                <h4 className="text-sm font-semibold">Cancel Chapter {state.chapterNum} Wizard?</h4>
                <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                  This stops queued background jobs and discards uncommitted in-wizard drafts. Already-saved <code>chapter.md</code> and <code>plan.md</code> files on disk are kept safe.
                </p>
              </div>
              {state.isNewChapter && !state.hadSavedFilesOnStart && (
                <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={deleteUnsavedDraftFolder}
                    onChange={(e) => setDeleteUnsavedDraftFolder(e.target.checked)}
                    className="mt-0.5 accent-[var(--danger)]"
                  />
                  <span>
                    Also delete unsaved draft folder (<code>project/chapter-{paddedCh}/</code>)
                  </span>
                </label>
              )}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowCancelConfirm(false)}
                  className="px-3 py-1.5 rounded-lg border text-xs hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  Keep Working
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowCancelConfirm(false);
                    onClose(true, deleteUnsavedDraftFolder);
                  }}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-semibold text-white"
                  style={{ background: '#dc2626' }}
                >
                  Cancel Chapter
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
