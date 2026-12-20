import { CheckCircle2, Circle, Clock, Loader2, Sparkles, XCircle } from 'lucide-react';
import type { AgentPlanState } from '../../types/ide';

interface AgentPlanCardProps {
  plan: AgentPlanState;
}

export function AgentPlanCard({ plan }: AgentPlanCardProps) {
  const doneCount = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const totalCount = plan.steps.length;
  const allDone = totalCount > 0 && doneCount === totalCount;

  return (
    <div
      className="rounded-lg border p-3 text-xs space-y-2 shadow-sm"
      style={{
        background: 'var(--bg-elevated)',
        borderColor: allDone ? 'var(--success-border)' : 'var(--accent)'
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--text-primary)' }}>
            <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
            <span className="truncate">{plan.title}</span>
          </div>
          {plan.summary && (
            <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
              {plan.summary}
            </div>
          )}
        </div>
        <span
          className="text-[10px] px-1.5 py-0.5 rounded border shrink-0 tabular-nums"
          style={{
            background: allDone ? 'var(--success-bg)' : 'var(--bg-panel)',
            borderColor: allDone ? 'var(--success-border)' : 'var(--border)',
            color: allDone ? 'var(--success-text)' : 'var(--text-muted)'
          }}
        >
          {doneCount}/{totalCount}
        </span>
      </div>

      <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
        {plan.steps.map((step) => {
          let Icon = Circle;
          let iconColor = 'var(--text-muted)';
          let spin = false;

          if (step.status === 'done') {
            Icon = CheckCircle2;
            iconColor = 'var(--success)';
          } else if (step.status === 'in_progress') {
            Icon = Loader2;
            iconColor = 'var(--accent-hover)';
            spin = true;
          } else if (step.status === 'waiting_approval') {
            Icon = Clock;
            iconColor = 'var(--warn)';
          } else if (step.status === 'failed') {
            Icon = XCircle;
            iconColor = 'var(--danger)';
          }

          return (
            <div key={step.id} className="flex items-start gap-2 text-[11px]">
              <Icon
                className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${spin ? 'animate-spin' : ''}`}
                style={{ color: iconColor }}
              />
              <div className="min-w-0 flex-1">
                <div
                  style={{
                    color:
                      step.status === 'pending'
                        ? 'var(--text-muted)'
                        : step.status === 'waiting_approval'
                          ? 'var(--warn-text)'
                          : 'var(--text-primary)',
                    fontWeight: step.status === 'in_progress' || step.status === 'waiting_approval' ? 600 : 400
                  }}
                >
                  {step.label}
                </div>
                {step.detail && (
                  <div className="text-[10px] truncate" style={{ color: 'var(--cyan)' }}>
                    {step.detail}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
