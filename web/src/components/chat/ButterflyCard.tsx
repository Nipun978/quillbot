import { CheckCircle2, FileText, GitBranch, Sparkles, X, AlertTriangle, Edit3 } from 'lucide-react';
import type { ButterflyIssue, ButterflyResult } from '../../types/ide';

interface ButterflyCardProps {
  result: ButterflyResult;
  dismissedIds?: Set<string>;
  resolvedIds?: Set<string>;
  onIgnore: (issueId: string) => void;
  onJumpManual: (issue: ButterflyIssue) => void;
  onFixWithAi: (issue: ButterflyIssue) => void;
  onReviewLater: (result: ButterflyResult) => void;
  onClose?: () => void;
}

export function ButterflyCard({
  result,
  dismissedIds = new Set(),
  resolvedIds = new Set(),
  onIgnore,
  onJumpManual,
  onFixWithAi,
  onReviewLater,
  onClose
}: ButterflyCardProps) {
  const openCount = result.issues.filter(
    (i) => !dismissedIds.has(i.id) && !resolvedIds.has(i.id)
  ).length;

  return (
    <div
      className="rounded-lg border p-3 text-xs space-y-2.5 shadow-sm"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: openCount === 0 ? 'var(--success-border)' : 'var(--accent)'
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
            <span>Butterfly Ripple Audit · Ch {result.editedChapter} Beat {result.editedBeat}</span>
          </div>
          <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Scanned {result.wavesScanned} wave{result.wavesScanned === 1 ? '' : 's'}
            {result.skippedChapters?.length > 0
              ? ` · Skipped zero-overlap Ch ${result.skippedChapters.join(', ')}`
              : ''}
            {' · '}{openCount} open issue{openCount === 1 ? '' : 's'}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {result.issues.length > 0 && (
            <button
              type="button"
              onClick={() => onReviewLater(result)}
              className="flex items-center gap-1 px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--cyan)' }}
              title="Save a Markdown report to chat and .quillbot/reports/"
            >
              <FileText className="w-3 h-3" />
              Review Later
            </button>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close butterfly audit"
              className="p-1 rounded hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {result.issues.length === 0 ? (
        <div
          className="flex items-center gap-2 px-2.5 py-2 rounded border text-[11px]"
          style={{
            background: 'var(--success-bg)',
            borderColor: 'var(--success-border)',
            color: 'var(--success-text)'
          }}
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span>No upstream, same-chapter, or downstream continuity ripple conflicts found.</span>
        </div>
      ) : (
        <div className="space-y-2 max-h-80 overflow-y-auto pr-0.5">
          {result.issues.map((issue) => {
            const isDismissed = dismissedIds.has(issue.id);
            const isResolved = resolvedIds.has(issue.id);
            const isDone = isDismissed || isResolved;
            const dirLabel =
              issue.direction === 'upstream'
                ? 'Upstream'
                : issue.direction === 'same_chapter'
                  ? 'Same Ch'
                  : 'Downstream';

            return (
              <div
                key={issue.id}
                className={`rounded-md border p-2.5 space-y-1.5 ${isDone ? 'opacity-55' : ''}`}
                style={{
                  background: 'var(--bg-panel)',
                  borderColor: isResolved
                    ? 'var(--success-border)'
                    : issue.severity === 'major'
                      ? 'var(--danger)'
                      : 'var(--warn)'
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-[11px]">
                    <AlertTriangle
                      className="w-3 h-3 shrink-0"
                      style={{ color: issue.severity === 'major' ? 'var(--danger)' : 'var(--warn)' }}
                    />
                    <span>Ch {issue.chapterNum} · Beat {issue.beatNum}</span>
                    <span
                      className="text-[10px] px-1.5 py-0.2 rounded border font-normal"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                    >
                      {dirLabel} · {issue.fileType}
                    </span>
                    <span
                      className="text-[9px] uppercase px-1 py-0.2 rounded font-bold"
                      style={{
                        background: issue.severity === 'major' ? 'rgba(239,68,68,0.15)' : 'rgba(245,158,11,0.15)',
                        color: issue.severity === 'major' ? 'var(--danger)' : 'var(--warn)'
                      }}
                    >
                      {issue.severity}
                    </span>
                  </div>
                  {isDone && (
                    <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      {isResolved ? 'Fixed' : 'Ignored'}
                    </span>
                  )}
                </div>

                <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                  {issue.conflict}
                </div>
                {issue.evidence && (
                  <div className="text-[10px] italic pl-2 border-l-2" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}>
                    "{issue.evidence}"
                  </div>
                )}
                {issue.suggestedFix && (
                  <div className="text-[11px]" style={{ color: 'var(--cyan)' }}>
                    Suggested: {issue.suggestedFix}
                  </div>
                )}

                {!isDone && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => onFixWithAi(issue)}
                      className="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium"
                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      <Sparkles className="w-3 h-3" />
                      Fix with AI
                    </button>
                    <button
                      type="button"
                      onClick={() => onJumpManual(issue)}
                      className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                    >
                      <Edit3 className="w-3 h-3" />
                      Jump &amp; Edit Manually
                    </button>
                    <button
                      type="button"
                      onClick={() => onIgnore(issue.id)}
                      className="px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
                    >
                      Ignore
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
