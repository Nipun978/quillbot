import { useRef, useState } from 'react';
import { Activity, Clock, Database, Loader2, Maximize2, RefreshCw, Wand2, Wifi, WifiOff } from 'lucide-react';
import type { BootstrapState, ChapterWizardState } from '../../types/ide';

interface StatusBarProps {
  status: BootstrapState | null;
  wsConnected: boolean;
  presentStatus?: string;
  wizardState?: ChapterWizardState | null;
  onRestoreWizard?: () => void;
  onSync: () => void;
  onRefreshStatus: () => void;
}

function wizardPhaseLabel(phase: ChapterWizardState['phase']): string {
  switch (phase) {
    case 'input': return 'Outline';
    case 'finishing_plan': return 'Review Plan';
    case 'plan_review': return 'Review Plan';
    case 'clarifications': return 'Questions';
    case 'writing': return 'Write Beats';
    case 'completed': return 'Completed';
  }
}

export function StatusBar({
  status,
  wsConnected,
  presentStatus = '',
  wizardState = null,
  onRestoreWizard,
  onSync,
  onRefreshStatus
}: StatusBarProps) {
  const [showQuota, setShowQuota] = useState(false);
  const lastHoverRefreshRef = useRef(0);

  const isPaid = Boolean(
    status?.quota?.isPaid ||
      status?.config?.apiTier === 'paid' ||
      status?.config?.apiTier === 'developer'
  );
  const isUncapped = Boolean(status?.quota?.isUncapped || isPaid);
  const dailyPct = Number.isFinite(status?.quota?.dailyRemainingPct)
    ? Math.max(0, Math.min(100, Math.round(status!.quota!.dailyRemainingPct)))
    : 100;
  const barColor =
    isUncapped || dailyPct > 50
      ? 'var(--success)'
      : dailyPct > 20
        ? 'var(--warn)'
        : '#ef4444';

  const handleOpenHover = () => {
    const now = Date.now();
    if (!showQuota && now - lastHoverRefreshRef.current > 5000) {
      lastHoverRefreshRef.current = now;
      onRefreshStatus();
    }
    setShowQuota(true);
  };

  return (
    <footer
      className="h-7 shrink-0 px-3 flex items-center justify-between border-t text-[11px] select-none relative"
      style={{
        background: 'var(--bg-panel)',
        borderColor: 'var(--border)',
        color: 'var(--text-secondary)'
      }}
    >
      {/* Bottom Left: Live Connection Indicator + Present Status (text only, no buttons) */}
      <div className="flex items-center gap-2.5 min-w-0">
        <span className="flex items-center gap-1.5 shrink-0" title={wsConnected ? 'WebSocket connected' : 'Reconnecting...'}>
          {wsConnected ? (
            <Wifi className="w-3 h-3" style={{ color: 'var(--success)' }} />
          ) : (
            <WifiOff className="w-3 h-3" style={{ color: 'var(--warn)' }} />
          )}
          <span>{wsConnected ? 'Live' : 'Reconnecting'}</span>
        </span>
        {presentStatus && (
          <>
            <span className="w-px h-3 shrink-0" style={{ background: 'var(--border-strong)' }} />
            <span className="truncate" style={{ color: 'var(--text-muted)' }}>
              {presentStatus}
            </span>
          </>
        )}
        {wizardState?.active && wizardState.minimized && (
          <>
            <span className="w-px h-3 shrink-0" style={{ background: 'var(--border-strong)' }} />
            <button
              type="button"
              onClick={() => onRestoreWizard?.()}
              title="Restore Chapter Wizard"
              className="group inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-medium transition-all hover:brightness-110 shrink-0"
              style={{
                background: 'var(--accent-soft)',
                borderColor: 'var(--accent)',
                color: 'var(--text-primary)'
              }}
            >
              {wizardState.activeJob ? (
                wizardState.activeJob.status === 'cooldown' ? (
                  <Clock className="w-3 h-3 shrink-0 animate-pulse" style={{ color: 'var(--warn-text)' }} />
                ) : (
                  <Loader2 className="w-3 h-3 shrink-0 animate-spin" style={{ color: 'var(--cyan)' }} />
                )
              ) : (
                <Wand2 className="w-3 h-3 shrink-0" style={{ color: 'var(--accent-hover)' }} />
              )}
              <span className="truncate max-w-[240px]">
                Ch {wizardState.chapterNum} ·{' '}
                {wizardState.activeJob
                  ? wizardState.activeJob.status === 'cooldown'
                    ? `${wizardState.activeJob.label} (${wizardState.activeJob.cooldownRemaining}s)`
                    : wizardState.activeJob.label
                  : wizardPhaseLabel(wizardState.phase)}
              </span>
              {wizardState.activeJob && (
                <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                  <span className="w-1 h-1 rounded-full animate-bounce" style={{ background: 'var(--cyan)', animationDelay: '0ms' }} />
                  <span className="w-1 h-1 rounded-full animate-bounce" style={{ background: 'var(--cyan)', animationDelay: '150ms' }} />
                  <span className="w-1 h-1 rounded-full animate-bounce" style={{ background: 'var(--cyan)', animationDelay: '300ms' }} />
                </span>
              )}
              <Maximize2 className="w-2.5 h-2.5 opacity-65 group-hover:opacity-100 shrink-0" />
            </button>
          </>
        )}
      </div>

      {/* Bottom Right: RAG Sync + Tier & Daily Usage Pill */}
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onSync}
          disabled={status?.isSyncing}
          title="Sync files to LanceDB Hybrid RAG (/sync)"
          className="flex items-center gap-1 px-1.5 py-0.5 rounded transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-60"
        >
          <Database className="w-3 h-3" style={{ color: 'var(--cyan)' }} />
          <span>{status?.lanceDbChunks ?? 0} chunks</span>
          <RefreshCw
            className={`w-3 h-3 ml-0.5 ${status?.isSyncing ? 'animate-spin' : ''}`}
            style={status?.isSyncing ? { color: 'var(--accent-hover)' } : undefined}
          />
        </button>

        <div
          className="relative"
          onMouseEnter={handleOpenHover}
          onMouseLeave={() => setShowQuota(false)}
        >
          <button
            type="button"
            onClick={() => {
              if (!showQuota) onRefreshStatus();
              setShowQuota((v) => !v);
            }}
            className="flex items-center gap-1.5 px-1.5 py-0.5 rounded transition-colors hover:bg-[var(--bg-hover)]"
            title="Hover to compare Free Tier vs Paid Tier"
          >
            <Activity className="w-3 h-3" style={{ color: isPaid ? 'var(--success)' : 'var(--accent-hover)' }} />
            <span className="font-medium">
              {isPaid ? 'Paid Tier' : 'Free Tier'}
            </span>
          </button>

          {showQuota && (
            <div
              className="absolute right-0 bottom-7 w-80 rounded-lg border shadow-2xl p-3 z-50 text-xs space-y-2.5"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              <div className="pb-2 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
                <div>
                  <div className="font-semibold text-[var(--text-primary)]">Free Tier vs Paid Tier</div>
                  <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    Active plan: <strong style={{ color: isPaid ? 'var(--success)' : 'var(--accent-hover)' }}>{isPaid ? 'Paid / Developer' : 'Free'}</strong>
                  </div>
                </div>
                {!isUncapped && (
                  <span className="text-[10px] font-semibold tabular-nums px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--border)', color: barColor }}>
                    {dailyPct}% left
                  </span>
                )}
              </div>

              <div className="space-y-1.5 text-[11px]">
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2 pb-1 border-b font-semibold text-[10px] uppercase tracking-wider" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
                  <span>Feature</span>
                  <span style={{ color: !isPaid ? 'var(--accent-hover)' : undefined }}>Free</span>
                  <span style={{ color: isPaid ? 'var(--success)' : undefined }}>Paid</span>
                </div>
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Core Story Bible</span>
                  <span>Included</span>
                  <span>Included</span>
                </div>
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>References &amp; Folders</span>
                  <span style={{ color: 'var(--text-muted)' }}>Omitted</span>
                  <span style={{ color: 'var(--success)' }}>Indexed</span>
                </div>
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Reasoning Effort</span>
                  <span>Low / Med</span>
                  <span>Low / Med / High</span>
                </div>
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Gen. Cooldown</span>
                  <span>45s buffer</span>
                  <span style={{ color: 'var(--success)' }}>0s (Skippable)</span>
                </div>
                <div className="grid grid-cols-[1.2fr_1fr_1fr] gap-2">
                  <span style={{ color: 'var(--text-secondary)' }}>Daily Quota</span>
                  <span>Capped</span>
                  <span style={{ color: 'var(--success)' }}>Pay-as-you-go</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
