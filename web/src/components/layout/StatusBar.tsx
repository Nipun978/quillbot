import { useRef, useState } from 'react';
import { Activity, Database, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { BootstrapState } from '../../types/ide';

interface StatusBarProps {
  status: BootstrapState | null;
  wsConnected: boolean;
  onSync: () => void;
  onRefreshStatus: () => void;
}

function formatLimit(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'Unlimited';
  return n.toLocaleString();
}

export function StatusBar({ status, wsConnected, onSync, onRefreshStatus }: StatusBarProps) {
  const [showQuota, setShowQuota] = useState(false);
  const lastHoverRefreshRef = useRef(0);

  const isPaid = Boolean(
    status?.quota?.isPaid ||
      status?.config?.apiTier === 'paid' ||
      status?.config?.apiTier === 'developer'
  );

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

      {/* Bottom Right: RAG Sync + Tier Pill (hover for total limits) */}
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
            title="Hover to inspect Groq tier total limits"
          >
            <Activity className="w-3 h-3" style={{ color: 'var(--accent-hover)' }} />
            <span className="font-medium">{isPaid ? 'Paid Tier' : 'Free Tier'}</span>
          </button>

          {showQuota && (
            <div
              className="absolute right-0 bottom-7 w-80 rounded-lg border shadow-2xl p-3 z-50 text-xs"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              <div className="pb-2 mb-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <div className="font-semibold text-[var(--text-primary)]">
                  {isPaid ? 'Paid / Developer Tier Limits' : 'Free Tier Total Limits'}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {isPaid ? 'Developer / Pay-As-You-Go API limits' : 'Free Plan (45s cooldown between generations)'}
                </div>
              </div>

              <div className="space-y-2 max-h-64 overflow-y-auto">
                {(status?.quota?.models || []).map((m) => (
                  <div
                    key={m.model}
                    className="p-2 rounded border"
                    style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
                  >
                    <div className="font-medium truncate" style={{ color: 'var(--cyan)' }}>
                      {m.model}
                    </div>
                    <div className="text-[10px] mb-1" style={{ color: 'var(--text-muted)' }}>
                      {m.label}
                    </div>
                    <div className="grid grid-cols-2 gap-1 text-[11px]">
                      <span>TPM Limit: {formatLimit(m.limitTpm)}</span>
                      <span>RPM Limit: {formatLimit(m.limitRpm)}</span>
                      <span>TPD Limit: {formatLimit(m.limitTpd)}</span>
                      <span>RPD Limit: {formatLimit(m.limitRpd)}</span>
                    </div>
                  </div>
                ))}
                {(!status?.quota?.models || status.quota.models.length === 0) && (
                  <div style={{ color: 'var(--text-muted)' }}>No tier quota limits loaded yet.</div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </footer>
  );
}
