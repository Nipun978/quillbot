import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Clock,
  Coins,
  Database,
  Loader2,
  Maximize2,
  RefreshCw,
  Wand2,
  Wifi,
  WifiOff
} from 'lucide-react';
import type { BootstrapState, ChapterWizardState, TierSimulationMode, UsageLedgerSummary } from '../../types/ide';

interface StatusBarProps {
  status: BootstrapState | null;
  usage?: UsageLedgerSummary | null;
  wsConnected: boolean;
  presentStatus?: string;
  wizardState?: ChapterWizardState | null;
  onRestoreWizard?: () => void;
  onSync: () => void;
  onRefreshStatus: () => void;
  onChangeTierSimulation?: (mode: TierSimulationMode) => void;
  onOpenSettings?: () => void;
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

function fmtCost(val: number | null | undefined): string {
  const n = Number(val) || 0;
  if (n === 0) return '$0.00';
  if (n < 0.001) return `$${n.toFixed(5)}`;
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(3)}`;
}

export function StatusBar({
  status,
  usage = null,
  wsConnected,
  presentStatus = '',
  wizardState = null,
  onRestoreWizard,
  onSync,
  onRefreshStatus,
  onChangeTierSimulation,
  onOpenSettings
}: StatusBarProps) {
  const [showPopover, setShowPopover] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [switchingTier, setSwitchingTier] = useState(false);

  const tierSim: TierSimulationMode = (status?.tierSimulation || status?.config?.tierSimulation || 'off') as TierSimulationMode;
  const isSimFree = tierSim === 'free';
  const isSimPaid = tierSim === 'paid';
  const liveUsage = usage || status?.usage || null;
  const todayCost = liveUsage?.today?.costUsd ?? 0;
  const sessionCost = liveUsage?.session?.costUsd ?? 0;
  const totalCost = liveUsage?.totals?.costUsd ?? 0;
  const budgetWarning = liveUsage?.budgetWarning || null;

  const dailyPct = Number.isFinite(status?.quota?.dailyRemainingPct)
    ? Math.max(0, Math.min(100, Math.round(status!.quota!.dailyRemainingPct)))
    : 100;
  const barColor = dailyPct > 50 ? 'var(--success)' : dailyPct > 20 ? 'var(--warn)' : '#ef4444';
  const cooldownSecs = status?.config?.cooldownSeconds ?? 45;

  const activeLarge = status?.modelSlots?.large?.model || status?.models?.large || '';
  const activeLargeShort = activeLarge.includes('/') ? activeLarge.split('/').pop() : activeLarge;

  useEffect(() => {
    if (!showPopover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowPopover(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setShowPopover(false);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onClickOutside);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClickOutside);
    };
  }, [showPopover]);

  const handleSelectTier = async (mode: TierSimulationMode) => {
    if (!onChangeTierSimulation || switchingTier || mode === tierSim) return;
    setSwitchingTier(true);
    try {
      await onChangeTierSimulation(mode);
    } finally {
      setSwitchingTier(false);
    }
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
      {/* Bottom Left: Connection + Active Status */}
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
              <Maximize2 className="w-2.5 h-2.5 opacity-65 group-hover:opacity-100 shrink-0" />
            </button>
          </>
        )}
      </div>

      {/* Bottom Right: RAG Sync + Active Model + Cost & Tier Simulation Switch */}
      <div className="flex items-center gap-2.5">
        {activeLargeShort && (
          <button
            type="button"
            onClick={() => onOpenSettings?.()}
            className="hidden sm:inline-flex items-center gap-1 px-1.5 py-0.5 rounded transition-colors hover:bg-[var(--bg-hover)] max-w-[160px]"
            title={`Active large model: ${activeLarge} — Click to configure providers & models`}
            style={{ color: 'var(--text-muted)' }}
          >
            <span className="truncate">{activeLargeShort}</span>
          </button>
        )}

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

        <div className="relative" ref={popoverRef}>
          <button
            type="button"
            onClick={() => {
              if (!showPopover) onRefreshStatus();
              setShowPopover((v) => !v);
            }}
            className="flex items-center gap-1.5 px-2 py-0.5 rounded transition-colors hover:bg-[var(--bg-hover)] border"
            style={{
              borderColor: budgetWarning
                ? 'var(--danger)'
                : isSimFree
                  ? 'var(--warn)'
                  : 'transparent',
              color: budgetWarning ? 'var(--danger)' : undefined
            }}
            title="Estimated cost & Tier Simulation switch (Off / Test Free / Test Paid)"
          >
            {budgetWarning ? (
              <AlertTriangle className="w-3 h-3" style={{ color: 'var(--danger)' }} />
            ) : isSimFree ? (
              <Activity className="w-3 h-3" style={{ color: 'var(--warn)' }} />
            ) : (
              <Coins className="w-3 h-3" style={{ color: isSimPaid ? 'var(--success)' : 'var(--accent-hover)' }} />
            )}
            <span className="font-medium tabular-nums">
              {isSimFree
                ? `Sim: Free · ${dailyPct}%`
                : isSimPaid
                  ? `Sim: Paid · ${fmtCost(todayCost)}`
                  : `${fmtCost(todayCost)} today`}
            </span>
          </button>

          {showPopover && (
            <div
              className="absolute right-0 bottom-7 w-80 rounded-lg border shadow-2xl p-3 z-50 text-xs space-y-3"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              {/* Usage Cost Summary */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[var(--text-primary)]">Estimated Usage Cost</span>
                  <button
                    type="button"
                    onClick={() => {
                      setShowPopover(false);
                      onOpenSettings?.();
                    }}
                    className="text-[10px] underline hover:opacity-80"
                    style={{ color: 'var(--accent-hover)' }}
                  >
                    Providers &amp; Ledger
                  </button>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-center">
                  <div className="rounded border p-1.5" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
                    <div className="text-[9px] uppercase" style={{ color: 'var(--text-muted)' }}>Session</div>
                    <div className="font-semibold tabular-nums">{fmtCost(sessionCost)}</div>
                  </div>
                  <div className="rounded border p-1.5" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
                    <div className="text-[9px] uppercase" style={{ color: 'var(--text-muted)' }}>Today</div>
                    <div className="font-semibold tabular-nums">{fmtCost(todayCost)}</div>
                  </div>
                  <div className="rounded border p-1.5" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
                    <div className="text-[9px] uppercase" style={{ color: 'var(--text-muted)' }}>Project</div>
                    <div className="font-semibold tabular-nums">{fmtCost(totalCost)}</div>
                  </div>
                </div>
                {budgetWarning && (
                  <div className="text-[10px] rounded border px-2 py-1 flex items-center gap-1.5" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}>
                    <AlertTriangle className="w-3 h-3 shrink-0" />
                    <span>{budgetWarning.scope} spend ({fmtCost(budgetWarning.spentUsd)}) exceeded {fmtCost(budgetWarning.thresholdUsd)} alert.</span>
                  </div>
                )}
                {(liveUsage?.today?.cachedInputTokens || 0) > 0 && (
                  <div className="text-[10px]" style={{ color: 'var(--success)' }}>
                    Cache hits today: {liveUsage!.today.cachedInputTokens.toLocaleString()} tokens
                  </div>
                )}
              </div>

              {/* 3-State Tier Simulation Switch */}
              <div className="pt-2 border-t space-y-1.5" style={{ borderColor: 'var(--border)' }}>
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[var(--text-primary)]">Tier Simulation Switch</span>
                  {switchingTier && <Loader2 className="w-3 h-3 animate-spin" style={{ color: 'var(--accent-hover)' }} />}
                </div>
                <div className="grid grid-cols-3 gap-1 rounded-md p-0.5 border" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
                  {([
                    { id: 'off', label: 'Off (BYOK)' },
                    { id: 'free', label: 'Test Free' },
                    { id: 'paid', label: 'Test Paid' }
                  ] as const).map((opt) => {
                    const active = tierSim === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={switchingTier}
                        onClick={() => handleSelectTier(opt.id)}
                        className="py-1 px-1.5 rounded text-[10px] font-medium transition-colors"
                        style={{
                          background: active
                            ? (opt.id === 'free' ? 'var(--warn)' : opt.id === 'paid' ? 'var(--success)' : 'var(--accent)')
                            : 'transparent',
                          color: active ? '#0b0e14' : 'var(--text-secondary)'
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                <div className="text-[10px] leading-snug" style={{ color: 'var(--text-muted)' }}>
                  {tierSim === 'off' && 'Unrestricted BYOK: 0s cooldown, all references indexed, high reasoning enabled.'}
                  {tierSim === 'free' && `Simulating Free Tier: ${cooldownSecs}s cooldown, references gated, daily quota meter active (${dailyPct}% left).`}
                  {tierSim === 'paid' && 'Simulating Paid Tier: 0s skippable cooldown, references indexed, high reasoning enabled.'}
                </div>
                {isSimFree && (
                  <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--bg-panel)' }}>
                    <div className="h-full transition-all" style={{ width: `${dailyPct}%`, background: barColor }} />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
