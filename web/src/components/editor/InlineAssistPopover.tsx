import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Loader2, RefreshCw, Sparkles, X } from 'lucide-react';
import type { InlineAssistMode, InlineAssistProgressEvent } from '../../types/ide';

const PRESET_CHIPS: Record<InlineAssistMode, string[]> = {
  quick_write: [
    'Continue scene tension',
    'Add quiet action beat',
    'End paragraph on stillness'
  ],
  rewrite: [
    'Tighter prose',
    'Sharper dialogue',
    'Less melodrama',
    'More grounded'
  ],
  expand: [
    'Deepen sensory detail',
    'Add physical blocking',
    'Unpack emotional subtext'
  ]
};

const MODE_LABELS: Record<InlineAssistMode, string> = {
  quick_write: 'QUICK WRITE',
  rewrite: 'REWRITE',
  expand: 'EXPAND'
};

interface InlineAssistPopoverProps {
  mode: InlineAssistMode;
  originalText: string;
  anchor: { top: number; bottom: number; left: number };
  containerRect: DOMRect | null;
  onGenerate: (
    instruction: string,
    currentDraft: string,
    round: number,
    onProgress?: (evt: InlineAssistProgressEvent) => void,
    signal?: AbortSignal
  ) => Promise<{
    proposal: string;
    citedFiles: string[];
  }>;
  onApprove: (finalText: string, instruction: string) => Promise<void> | void;
  onDiscard: () => void;
}

export function InlineAssistPopover({
  mode,
  originalText,
  anchor,
  containerRect,
  onGenerate,
  onApprove,
  onDiscard
}: InlineAssistPopoverProps) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [stage, setStage] = useState<'prompt' | 'review' | 'refine'>('prompt');
  const [instruction, setInstruction] = useState('');
  const [workingDraft, setWorkingDraft] = useState('');
  const [citedFiles, setCitedFiles] = useState<string[]>([]);
  const [round, setRound] = useState(1);
  const [loading, setLoading] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastInstruction, setLastInstruction] = useState('');
  const [waitState, setWaitState] = useState<{ remaining: number; total: number; message: string } | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [position, setPosition] = useState<{ top: number; left: number; maxHeight: number }>({
    top: 16,
    left: 16,
    maxHeight: 420
  });

  useEffect(() => {
    setTimeout(() => textareaRef.current?.focus(), 20);
  }, [stage]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        abortRef.current?.abort();
        onDiscard();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onDiscard]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Clamp and auto-flip above/below cursor or selection so buttons are never clipped
  useLayoutEffect(() => {
    const el = popoverRef.current;
    if (!containerRect || !el) return;
    const pad = 12;
    const gap = 10;
    const popWidth = Math.min(460, Math.max(300, containerRect.width - pad * 2));
    const popHeight = Math.min(el.offsetHeight || 260, containerRect.height - pad * 2);

    const relTop = anchor.top - containerRect.top;
    const relBottom = anchor.bottom - containerRect.top;
    const relLeft = anchor.left - containerRect.left;

    const spaceBelow = containerRect.height - relBottom - gap - pad;
    const spaceAbove = relTop - gap - pad;

    let top: number;
    if (spaceBelow >= popHeight || spaceBelow >= spaceAbove) {
      top = Math.min(relBottom + gap, containerRect.height - popHeight - pad);
    } else {
      top = Math.max(pad, relTop - popHeight - gap);
    }
    top = Math.max(pad, Math.min(top, Math.max(pad, containerRect.height - popHeight - pad)));
    const left = Math.max(pad, Math.min(relLeft, Math.max(pad, containerRect.width - popWidth - pad)));
    setPosition({
      top,
      left,
      maxHeight: Math.max(180, containerRect.height - pad * 2)
    });
  }, [anchor, containerRect, stage, workingDraft, error, loading]);

  const handleSubmit = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || loading) return;
    setLoading(true);
    setError(null);
    setWaitState(null);
    setStatusMessage('Preparing request…');
    const nextRound = stage === 'refine' ? round + 1 : 1;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const res = await onGenerate(
        trimmed,
        stage === 'refine' ? workingDraft : '',
        nextRound,
        (evt) => {
          if (evt.type === 'waiting') {
            setWaitState({
              remaining: evt.remaining ?? 0,
              total: Math.max(1, evt.total ?? evt.remaining ?? 1),
              message: evt.message || `Waiting ${evt.remaining}s for rate limit…`
            });
          } else if (evt.type === 'status') {
            setWaitState(null);
            if (evt.message) setStatusMessage(evt.message);
          }
        },
        ctrl.signal
      );
      setWorkingDraft(res.proposal);
      setCitedFiles(res.citedFiles || []);
      setLastInstruction(trimmed);
      setRound(nextRound);
      setInstruction('');
      setWaitState(null);
      setStatusMessage(null);
      setStage('review');
    } catch (err: any) {
      setWaitState(null);
      setStatusMessage(null);
      if (err?.name === 'AbortError') {
        setError('Generation cancelled — your prompt is preserved.');
      } else {
        setError(err?.message || 'Generation failed. Please retry.');
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  };

  const handleCancelGeneration = () => {
    abortRef.current?.abort();
  };

  const handleApprove = async () => {
    if (!workingDraft.trim() || approving) return;
    setApproving(true);
    setError(null);
    try {
      await onApprove(workingDraft, lastInstruction);
    } catch (err: any) {
      setError(err?.message || 'Failed to save changes.');
      setApproving(false);
    }
  };

  const inputId = `inline-assist-input-${mode}`;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`${MODE_LABELS[mode]} assistant`}
      className="absolute z-40 rounded-xl border shadow-2xl flex flex-col overflow-hidden"
      style={{
        top: `${position.top}px`,
        left: `${position.left}px`,
        width: 'min(460px, calc(100% - 24px))',
        maxHeight: `${position.maxHeight}px`,
        background: 'var(--bg-elevated)',
        borderColor: 'var(--accent)',
        color: 'var(--text-primary)'
      }}
    >
      {/* Header */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="text-[11px] font-bold tracking-wider uppercase">{MODE_LABELS[mode]}</span>
          {stage !== 'prompt' && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded border"
              style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
            >
              {stage === 'refine' ? `Refining · Round ${round + 1}` : `Draft · Round ${round}`}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onDiscard}
          aria-label="Discard and close"
          className="p-1 rounded hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-muted)' }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="p-3 space-y-2.5 overflow-y-auto flex-1 min-h-0 text-xs">
        {waitState && (
          <div
            className="px-2.5 py-2 rounded border text-[11px] space-y-1.5"
            style={{
              background: 'rgba(245,158,11,0.12)',
              borderColor: 'var(--warn)',
              color: 'var(--warn-text)'
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span>{waitState.message}</span>
              <button
                type="button"
                onClick={handleCancelGeneration}
                className="px-1.5 py-0.5 rounded border text-[10px] hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--warn)', color: 'var(--text-primary)' }}
              >
                Cancel
              </button>
            </div>
            <div className="w-full h-1 rounded-full overflow-hidden" style={{ background: 'var(--bg-panel)' }}>
              <div
                className="h-full transition-all duration-700"
                style={{
                  width: `${Math.max(4, Math.min(100, ((waitState.total - waitState.remaining) / waitState.total) * 100))}%`,
                  background: 'var(--warn)'
                }}
              />
            </div>
          </div>
        )}
        {!waitState && loading && statusMessage && (
          <div className="text-[11px] flex items-center gap-1.5" style={{ color: 'var(--text-secondary)' }}>
            <Loader2 className="w-3 h-3 animate-spin" />
            <span>{statusMessage}</span>
          </div>
        )}
        {error && (
          <div
            className="px-2.5 py-1.5 rounded border text-[11px]"
            style={{
              background: 'rgba(239,68,68,0.1)',
              borderColor: 'var(--danger)',
              color: 'var(--danger)'
            }}
          >
            {error}
          </div>
        )}

        {stage === 'prompt' && (
          <>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_CHIPS[mode].map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => setInstruction(chip)}
                  className="px-2 py-0.5 rounded-full border text-[11px] hover:bg-[var(--bg-hover)] transition-colors"
                  style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                >
                  {chip}
                </button>
              ))}
            </div>
            <div className="space-y-1">
              <label htmlFor={inputId} className="sr-only">
                Instructions for {MODE_LABELS[mode]}
              </label>
              <textarea
                id={inputId}
                ref={textareaRef}
                rows={3}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
                placeholder={
                  mode === 'quick_write'
                    ? 'What happens next? (Ctrl+Enter to generate)…'
                    : mode === 'rewrite'
                      ? 'How should the selected lines be rewritten? (Ctrl+Enter)…'
                      : 'How should the selected lines be expanded? (Ctrl+Enter)…'
                }
                className="w-full rounded-md border px-2.5 py-2 outline-none resize-y focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
          </>
        )}

        {stage === 'review' && (
          <>
            {mode !== 'quick_write' && originalText && (
              <div className="space-y-1">
                <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                  Original
                </div>
                <div
                  className="p-2 rounded border whitespace-pre-wrap leading-relaxed opacity-80"
                  style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
                >
                  {originalText}
                </div>
              </div>
            )}

            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--accent-hover)' }}>
                {mode === 'quick_write' ? 'Proposed Insertion' : 'Proposed Replacement'}
              </div>
              <div
                className="p-2.5 rounded border whitespace-pre-wrap leading-relaxed"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--accent)' }}
              >
                {workingDraft}
              </div>
            </div>

            {citedFiles.length > 0 && (
              <div className="flex flex-wrap items-center gap-1 pt-0.5">
                <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Canon:</span>
                {citedFiles.map((f) => (
                  <span
                    key={f}
                    className="text-[10px] px-1.5 py-0.5 rounded border"
                    style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: 'var(--text-secondary)' }}
                  >
                    {f}
                  </span>
                ))}
              </div>
            )}
          </>
        )}

        {stage === 'refine' && (
          <>
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                Current Working Draft
              </div>
              <div
                className="p-2 rounded border whitespace-pre-wrap leading-relaxed max-h-28 overflow-y-auto"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
              >
                {workingDraft}
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor={`${inputId}-refine`} className="sr-only">
                Follow-up instructions to refine the working draft
              </label>
              <textarea
                id={`${inputId}-refine`}
                ref={textareaRef}
                rows={2}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
                placeholder="Tell the AI how to refine this draft further (Ctrl+Enter)…"
                className="w-full rounded-md border px-2.5 py-2 outline-none resize-y focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
          </>
        )}
      </div>

      {/* Footer Actions (always pinned and visible) */}
      <div
        className="px-3 py-2 border-t flex items-center justify-between gap-2 shrink-0"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
      >
        <button
          type="button"
          onClick={loading ? handleCancelGeneration : onDiscard}
          className="px-2.5 py-1 rounded border text-xs hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
        >
          {loading ? 'Cancel' : 'Discard'}
        </button>

        <div className="flex items-center gap-1.5">
          {stage === 'prompt' && (
            <button
              type="button"
              disabled={loading || !instruction.trim()}
              onClick={handleSubmit}
              className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium disabled:opacity-50"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              <span>{loading ? 'Generating…' : 'Generate'}</span>
            </button>
          )}

          {stage === 'review' && (
            <>
              <button
                type="button"
                onClick={() => {
                  setInstruction('');
                  setStage('refine');
                }}
                className="flex items-center gap-1 px-2.5 py-1 rounded border text-xs hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              >
                <RefreshCw className="w-3 h-3" />
                <span>Keep Working</span>
              </button>
              <button
                type="button"
                disabled={approving}
                onClick={handleApprove}
                className="flex items-center gap-1 px-3 py-1 rounded text-xs font-medium disabled:opacity-50"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                {approving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                <span>Approve</span>
              </button>
            </>
          )}

          {stage === 'refine' && (
            <button
              type="button"
              disabled={loading || !instruction.trim()}
              onClick={handleSubmit}
              className="flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium disabled:opacity-50"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span>{loading ? 'Revising…' : 'Revise Draft'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
