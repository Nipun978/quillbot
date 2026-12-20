import { useRef, useState } from 'react';
import { Activity, Database, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { BootstrapState } from '../../types/ide';

interface StatusBarProps {
  status: BootstrapState | null;
  wsConnected: boolean;
  onSync: () => void;
  onRefreshStatus: () => void;
}

export function StatusBar({ status, wsConnected, onSync, onRefreshStatus }: StatusBarProps) {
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
      {/* Bottom Left: Live Connection Indicator Only */}
      <div className="flex items-center gap-3 min-w-0">
        <span className="flex items-center gap-1.5" title={wsConnected ? 'WebSocket connected' : 'Reconnecting...'}>
          {wsConnected ? (
            <Wifi className="w-3 h-3" style={{ color: 'var(--success)' }} />
          ) : (
            <WifiOff className="w-3 h-3" style={{ color: 'var(--warn)' }} />
          )}
          <span>{wsConnected ? 'Live' : 'Reconnecting'}</span>
        </span>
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
            title="Hover to inspect daily usage remaining"
          >
            <Activity className="w-3 h-3" style={{ color: 'var(--accent-hover)' }} />
            <span className="font-medium">
              {isPaid ? 'Paid Tier' : `Daily Left: ${dailyPct}%`}
            </span>
          </button>

          {showQuota && (
            <div
              className="absolute right-0 bottom-7 w-72 rounded-lg border shadow-2xl p-3 z-50 text-xs space-y-2.5"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              <div className="pb-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="font-semibold text-[var(--text-primary)]">
                  {isPaid ? 'Paid / Developer Tier' : 'Free Tier Daily Usage'}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {isPaid ? 'Pay-As-You-Go (Uncapped daily quota)' : 'Free Plan (45s cooldown between generations)'}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span style={{ color: 'var(--text-secondary)' }}>Daily Usage Left</span>
                  <span className="font-semibold tabular-nums" style={{ color: barColor }}>
                    {isUncapped ? '100% (Uncapped)' : `${dailyPct}%`}
                  </span>
                </div>
                <div
                  className="w-full h-2 rounded-full overflow-hidden"
                  style={{ background: 'var(--bg-panel)' }}
                >
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{ width: `${dailyPct}%`, background: barColor }}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
