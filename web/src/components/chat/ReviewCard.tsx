import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  Clock,
  Edit3,
  Pause,
  RotateCcw,
  Wrench,
  XCircle
} from 'lucide-react';
import type { ReviewRequestData } from '../../types/ide';
import { DiffLinePreview } from '../editor/DiffLinePreview';
import { isManuscriptChapterPath } from '../editor/tagUtils';
import { useTagMarkdownComponents } from '../common/TagText';

interface ReviewCardProps {
  review: ReviewRequestData;
  editedDraftOverride?: string;
  onRespond: (requestId: string, payload: Record<string, unknown>) => void;
  onOpenCenterEdit: (review: ReviewRequestData) => void;
}

export function ReviewCard({
  review,
  editedDraftOverride,
  onRespond,
  onOpenCenterEdit
}: ReviewCardProps) {
  const [countdown, setCountdown] = useState(review.isPaid ? 0 : Number(review.cooldownSeconds) || 0);
  const [showRetryInput, setShowRetryInput] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState('');
  const [selectedIssues, setSelectedIssues] = useState<number[]>(() =>
    (review.criticIssues || []).map((_, idx) => idx)
  );
  const patchHunks = Array.isArray(review.patchHunks) ? review.patchHunks : [];
  const [selectedPatchIds, setSelectedPatchIds] = useState<string[]>(() =>
    patchHunks.map((p) => p.id)
  );

  useEffect(() => {
    setCountdown(review.isPaid ? 0 : Number(review.cooldownSeconds) || 0);
    setSelectedIssues((review.criticIssues || []).map((_, idx) => idx));
    setSelectedPatchIds((review.patchHunks || []).map((p) => p.id));
    setShowRetryInput(false);
    setRetryFeedback('');
  }, [review.requestId]);

  useEffect(() => {
    if (countdown <= 0) return;
    const timer = setInterval(() => {
      setCountdown((c) => (c <= 1 ? 0 : c - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [countdown > 0]);

  const activeContent = editedDraftOverride ?? review.draftContent;
  const tagMarkdownComponents = useTagMarkdownComponents(
    review.targetPath,
    !isManuscriptChapterPath(review.targetPath || '')
  );
  const issues = review.criticIssues || [];
  const checklist = review.criticChecklist;
  const cooldownBlocked = !review.isPaid && countdown > 0;

  const toggleIssue = (idx: number) => {
    setSelectedIssues((prev) =>
      prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b)
    );
  };

  return (
    <div
      className="rounded-lg border p-3 space-y-2.5 text-xs shadow-md"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="font-semibold text-[var(--text-primary)]">
            Review: {review.itemLabel}
          </div>
          {review.targetPath && (
            <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
              Target: <code>{review.targetPath}</code>
            </div>
          )}
        </div>
      </div>

      {/* Continuity Critic Checklist */}
      {checklist && (
        <div
          className="rounded border p-2 space-y-1"
          style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
        >
          <div className="text-[10px] font-semibold uppercase tracking-wider mb-1" style={{ color: 'var(--text-secondary)' }}>
            Pre-Review Audit Checklist
          </div>
          <div className="grid grid-cols-2 gap-1 text-[11px]">
            {(
              [
                ['planFollowed', 'Plan Followed'],
                ['authorVisionMet', 'Author Vision'],
                ['instructionsFollowed', 'Instructions'],
                ['grammarCorrect', 'Grammar & Spelling']
              ] as const
            ).map(([key, label]) => {
              const ok = checklist[key];
              return (
                <div key={key} className="flex items-center gap-1">
                  {ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--success)' }} />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                  )}
                  <span
                    style={ok ? undefined : { color: 'var(--warn-text)', fontWeight: 600 }}
                  >
                    {label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Continuity Critic Issues with Checkboxes */}
      {issues.length > 0 && (
        <div
          className="rounded border p-2 space-y-1.5"
          style={{
            background: 'var(--warn-bg)',
            borderColor: 'var(--warn-border)',
            color: 'var(--warn-text)'
          }}
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1 text-[11px] font-semibold">
              <AlertTriangle className="w-3.5 h-3.5" style={{ color: 'var(--warn)' }} />
              <span>{issues.length} Critic Issue(s) Flagged</span>
            </div>
            {issues.length > 1 && (
              <div className="flex items-center gap-1.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setSelectedIssues(issues.map((_, i) => i))}
                  className="underline"
                >
                  All
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIssues([])}
                  className="underline opacity-80"
                >
                  None
                </button>
              </div>
            )}
          </div>

          <div className="space-y-1.5 max-h-44 overflow-y-auto pr-0.5">
            {issues.map((issue, idx) => (
              <label
                key={idx}
                className="flex items-start gap-2 p-1.5 rounded border cursor-pointer"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <input
                  type="checkbox"
                  checked={selectedIssues.includes(idx)}
                  onChange={() => toggleIssue(idx)}
                  className="mt-0.5"
                  style={{ accentColor: 'var(--accent)' }}
                />
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium text-[var(--text-primary)]">
                    <span className="mr-1 font-semibold" style={{ color: 'var(--warn)' }}>
                      [{issue.category || issue.type || 'continuity'}]
                    </span>
                    {issue.description}
                  </div>
                  {issue.quote && (
                    <div className="text-[10px] italic" style={{ color: 'var(--text-muted)' }}>
                      “{issue.quote}”
                    </div>
                  )}
                  {issue.fixSuggestion && (
                    <div className="text-[10px]" style={{ color: 'var(--cyan)' }}>
                      Fix: {issue.fixSuggestion}
                    </div>
                  )}
                </div>
              </label>
            ))}
          </div>
        </div>
      )}

      {/* Compact Draft Preview */}
      <div
        className="rounded border p-2.5 max-h-48 overflow-y-auto quill-markdown text-xs"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={tagMarkdownComponents}>{activeContent}</ReactMarkdown>
      </div>

      {/* Free-Tier Cooldown Banner */}
      {cooldownBlocked && (
        <div
          className="px-2.5 py-1.5 rounded border flex items-center justify-between text-[11px]"
          style={{
            background: 'var(--warn-bg)',
            borderColor: 'var(--warn-border)',
            color: 'var(--warn-text)'
          }}
        >
          <span className="flex items-center gap-1.5 font-medium">
            <Clock className="w-3.5 h-3.5 animate-pulse" style={{ color: 'var(--warn)' }} />
            Cooldown active: {countdown}s remaining before Accept / Retry (review draft meanwhile).
          </span>
        </div>
      )}

      {/* Retry Feedback Box */}
      {showRetryInput && (
        <div className="space-y-1.5 pt-1">
          <textarea
            autoFocus
            rows={2}
            value={retryFeedback}
            onChange={(e) => setRetryFeedback(e.target.value)}
            placeholder="Enter revision instructions for regeneration…"
            className="w-full px-2 py-1.5 rounded border text-xs outline-none resize-y"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setShowRetryInput(false)}
              className="px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)' }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={cooldownBlocked}
              onClick={() =>
                onRespond(review.requestId, {
                  action: 'retry',
                  content: activeContent,
                  feedback: retryFeedback.trim()
                })
              }
              className="px-2.5 py-1 rounded font-medium disabled:opacity-40"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              Regenerate
            </button>
          </div>
        </div>
      )}

      {/* Targeted Story Bible Patch Hunks */}
      {patchHunks.length > 0 && (
        <div
          className="rounded border p-2 space-y-1.5"
          style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
            <span>
              Patch Hunks ({selectedPatchIds.length}/{patchHunks.length})
              {review.fileIndex && review.totalFiles ? ` · File ${review.fileIndex}/${review.totalFiles}` : ''}
            </span>
          </div>
          <div className="space-y-1 max-h-40 overflow-y-auto pr-0.5">
            {patchHunks.map((h) => {
              const checked = selectedPatchIds.includes(h.id);
              return (
                <label
                  key={h.id}
                  className="flex items-start gap-2 p-1.5 rounded border cursor-pointer text-[11px]"
                  style={{ borderColor: 'var(--border)', opacity: checked ? 1 : 0.6 }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setSelectedPatchIds((prev) =>
                        prev.includes(h.id) ? prev.filter((id) => id !== h.id) : [...prev, h.id]
                      )
                    }
                    className="mt-0.5"
                    style={{ accentColor: 'var(--accent)' }}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold">
                      [{h.operation}] ## {h.targetHeading}
                    </div>
                    <DiffLinePreview
                      before={h.previewBefore}
                      after={h.previewAfter}
                      operation={h.operation}
                    />
                  </div>
                </label>
              );
            })}
          </div>
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex flex-wrap items-center gap-1.5 pt-1">
        <button
          type="button"
          disabled={cooldownBlocked || (patchHunks.length > 0 && selectedPatchIds.length === 0)}
          onClick={() =>
            onRespond(review.requestId, {
              action: 'accept',
              content: activeContent,
              ...(patchHunks.length > 0 ? { selectedPatchIds } : {})
            })
          }
          className="flex items-center gap-1 px-2.5 py-1.5 rounded font-medium text-white disabled:opacity-40"
          style={{ background: '#16a34a' }}
        >
          <Check className="w-3.5 h-3.5" />
          Accept{cooldownBlocked ? ` (${countdown}s)` : ''}
        </button>

        <button
          type="button"
          onClick={() => onOpenCenterEdit(review)}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded border hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border)', color: 'var(--cyan)' }}
        >
          <Edit3 className="w-3.5 h-3.5" />
          Edit / Diff in Center
        </button>

        <button
          type="button"
          disabled={cooldownBlocked}
          onClick={() => setShowRetryInput((v) => !v)}
          className="flex items-center gap-1 px-2.5 py-1.5 rounded border hover:bg-[var(--bg-hover)] disabled:opacity-40"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Retry
        </button>

        {issues.length > 0 && (
          <button
            type="button"
            disabled={cooldownBlocked || selectedIssues.length === 0}
            onClick={() =>
              onRespond(review.requestId, {
                action: 'fix_critic',
                content: activeContent,
                selectedIssueIndices: selectedIssues
              })
            }
            className="flex items-center gap-1 px-2.5 py-1.5 rounded border font-medium disabled:opacity-40"
            style={{
              background: 'var(--warn-bg)',
              borderColor: 'var(--warn-border)',
              color: 'var(--warn-text)'
            }}
          >
            <Wrench className="w-3.5 h-3.5" />
            Fix Selected ({selectedIssues.length})
          </button>
        )}

        {review.allowPause && (
          <button
            type="button"
            onClick={() =>
              onRespond(review.requestId, {
                action: 'pause',
                content: activeContent
              })
            }
            className="flex items-center gap-1 px-2 py-1.5 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <Pause className="w-3.5 h-3.5" />
            Pause
          </button>
        )}

        {review.allowStopRemaining && (
          <button
            type="button"
            onClick={() =>
              onRespond(review.requestId, {
                action: 'stop',
                content: activeContent
              })
            }
            className="flex items-center gap-1 px-2 py-1.5 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
          >
            Stop Remaining
          </button>
        )}

        <button
          type="button"
          onClick={() =>
            onRespond(review.requestId, {
              action: 'back',
              content: activeContent
            })
          }
          className="flex items-center gap-1 px-2 py-1.5 rounded border hover:bg-[var(--bg-hover)] ml-auto"
          style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          {review.allowStopRemaining ? 'Skip File' : 'Discard'}
        </button>
      </div>
    </div>
  );
}
