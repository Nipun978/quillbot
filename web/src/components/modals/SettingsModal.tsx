import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Coins,
  Cpu,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import type {
  BootstrapState,
  ModelCatalogEntry,
  ProviderId,
  ProvidersApiResponse,
  TierSimulationMode,
  UsageBucket,
  UsageLedgerSummary
} from '../../types/ide';

type SettingsTab = 'providers' | 'models' | 'usage' | 'general';

interface SettingsModalProps {
  bootstrap: BootstrapState;
  autosaveEnabled?: boolean;
  onToggleAutosave?: () => void;
  onClose: () => void;
  onFetchApiKey?: () => Promise<{ groqApiKey: string }>;
  onProbeKey?: (apiKey: string, model?: string) => Promise<{ valid: boolean; tier?: string; error?: string }>;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<BootstrapState>;
  onFetchProviders?: () => Promise<ProvidersApiResponse>;
  onProbeProvider?: (payload: { providerId: string; apiKey?: string; baseUrl?: string; model?: string }) => Promise<{
    valid: boolean;
    providerId?: string;
    tier?: string;
    models?: ModelCatalogEntry[];
    error?: string;
  }>;
  onFetchProviderModels?: (providerId: string, refresh?: boolean) => Promise<{
    providerId: string;
    liveListed: boolean;
    error: string | null;
    models: ModelCatalogEntry[];
  }>;
  onRefreshPricing?: () => Promise<{ refreshed: boolean; count: number; sources: string[] }>;
  onFetchUsage?: () => Promise<UsageLedgerSummary>;
  onResetSessionUsage?: () => Promise<UsageLedgerSummary>;
  onChangeTierSimulation?: (mode: TierSimulationMode) => Promise<BootstrapState>;
}

function fmtUsd(val: number | null | undefined): string {
  const n = Number(val) || 0;
  if (n === 0) return '$0.00';
  if (n < 0.001) return `$${n.toFixed(5)}`;
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(3)}`;
}

function fmtPricePer1M(val: number | null | undefined): string {
  if (val === null || val === undefined) return '—';
  if (val === 0) return '$0';
  return `$${val < 1 ? val.toFixed(3) : val.toFixed(2)}`;
}

export function SettingsModal({
  bootstrap,
  autosaveEnabled = false,
  onToggleAutosave,
  onClose,
  onSaveConfig,
  onFetchProviders,
  onProbeProvider,
  onFetchProviderModels,
  onRefreshPricing,
  onFetchUsage,
  onResetSessionUsage,
  onChangeTierSimulation
}: SettingsModalProps) {
  const cfg = bootstrap.config;
  const [activeTab, setActiveTab] = useState<SettingsTab>('providers');

  // Providers & Keys
  const [providersMeta, setProvidersMeta] = useState<ProvidersApiResponse | null>(null);
  const [providerKeyInputs, setProviderKeyInputs] = useState<Record<string, string>>({});
  const [providerBaseUrls, setProviderBaseUrls] = useState<Record<string, string>>({});
  const [showKeyMap, setShowKeyMap] = useState<Record<string, boolean>>({});
  const [probeStateMap, setProbeStateMap] = useState<Record<string, { loading?: boolean; ok?: boolean; text?: string }>>({});
  const [clearedProviders, setClearedProviders] = useState<string[]>([]);
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, ModelCatalogEntry[]>>({});

  // Model Slots & Fallback
  const [largeProvider, setLargeProvider] = useState<ProviderId>((cfg.modelSlots?.large?.provider || 'groq') as ProviderId);
  const [largeModel, setLargeModel] = useState(cfg.modelSlots?.large?.model || cfg.models?.large || 'openai/gpt-oss-120b');
  const [smallProvider, setSmallProvider] = useState<ProviderId>((cfg.modelSlots?.small?.provider || 'groq') as ProviderId);
  const [smallModel, setSmallModel] = useState(cfg.modelSlots?.small?.model || cfg.models?.small || 'openai/gpt-oss-20b');
  const [fallbackEnabled, setFallbackEnabled] = useState(Boolean(cfg.fallbackModel?.enabled));
  const [fallbackProvider, setFallbackProvider] = useState<string>(cfg.fallbackModel?.provider || '');
  const [fallbackModel, setFallbackModel] = useState<string>(cfg.fallbackModel?.model || '');
  const [customPriceIn, setCustomPriceIn] = useState('');
  const [customPriceOut, setCustomPriceOut] = useState('');
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);

  // Usage & Budget
  const [usage, setUsage] = useState<UsageLedgerSummary | null>(bootstrap.usage || null);
  const [budgetThreshold, setBudgetThreshold] = useState<string>(
    cfg.budget?.warningThresholdUsd ? String(cfg.budget.warningThresholdUsd) : ''
  );
  const [budgetScope, setBudgetScope] = useState<'session' | 'daily' | 'project'>(
    cfg.budget?.warningScope || 'daily'
  );

  // Tier Simulation & Writing General
  const [tierSimulation, setTierSimulation] = useState<TierSimulationMode>(
    (bootstrap.tierSimulation || cfg.tierSimulation || 'off') as TierSimulationMode
  );
  const [projectTitle, setProjectTitle] = useState(cfg.projectTitle || 'Untitled Novel');
  const [writingStyle, setWritingStyle] = useState(cfg.writingStyle || '');
  const [ollamaUrl, setOllamaUrl] = useState(cfg.ollama?.baseUrl || 'http://127.0.0.1:11434');
  const [embeddingModel, setEmbeddingModel] = useState(cfg.ollama?.embeddingModel || 'embeddinggemma');
  const [reasoningEffort, setReasoningEffort] = useState<'low' | 'medium' | 'high'>(
    cfg.generation?.defaultReasoningEffort || 'medium'
  );
  const [enableCritic, setEnableCritic] = useState(cfg.generation?.enableContinuityCritic ?? true);
  const [enablePlanCritic, setEnablePlanCritic] = useState(cfg.generation?.enablePlanCritic ?? true);
  const [writeGranularity, setWriteGranularity] = useState<'full_beat' | 'step_by_step' | 'skeleton_first'>(
    cfg.generation?.defaultWriteGranularity || 'full_beat'
  );
  const [proseVoice, setProseVoice] = useState<'literal' | 'natural' | 'literary'>(
    cfg.generation?.defaultProseVoice || 'natural'
  );
  const [enableTasteLearning, setEnableTasteLearning] = useState(cfg.generation?.enableTasteLearning ?? true);
  const [cooldownSeconds, setCooldownSeconds] = useState<number>(cfg.cooldownSeconds ?? 45);

  const [saving, setSaving] = useState(false);
  const [reEnhancing, setReEnhancing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const isRestrictedFree = tierSimulation === 'free';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    if (onFetchProviders) {
      onFetchProviders()
        .then((res) => {
          if (!alive) return;
          setProvidersMeta(res);
          const bases: Record<string, string> = {};
          for (const p of res.providers) {
            bases[p.id] = res.statuses?.[p.id]?.baseUrl || cfg.providers?.[p.id]?.baseUrl || p.defaultBaseUrl || '';
          }
          setProviderBaseUrls(bases);
        })
        .catch(() => {});
    }
    if (onFetchUsage) {
      onFetchUsage()
        .then((u) => { if (alive) setUsage(u); })
        .catch(() => {});
    }
    return () => { alive = false; };
  }, [onFetchProviders, onFetchUsage]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch models list for currently selected providers when Models tab opens
  useEffect(() => {
    if (activeTab !== 'models' || !onFetchProviderModels) return;
    const needed = new Set([largeProvider, smallProvider, fallbackProvider].filter(Boolean));
    for (const pId of needed) {
      if (!modelsByProvider[pId]) {
        onFetchProviderModels(pId)
          .then((res) => {
            setModelsByProvider((prev) => ({ ...prev, [pId]: res.models || [] }));
          })
          .catch(() => {});
      }
    }
  }, [activeTab, largeProvider, smallProvider, fallbackProvider, onFetchProviderModels]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleProbeOne = async (providerId: string) => {
    if (!onProbeProvider) return;
    setProbeStateMap((prev) => ({ ...prev, [providerId]: { loading: true } }));
    try {
      const res = await onProbeProvider({
        providerId,
        apiKey: (providerKeyInputs[providerId] || '').trim() || undefined,
        baseUrl: (providerBaseUrls[providerId] || '').trim() || undefined
      });
      if (res.valid) {
        if (Array.isArray(res.models) && res.models.length > 0) {
          setModelsByProvider((prev) => ({ ...prev, [providerId]: res.models! }));
        }
        setProbeStateMap((prev) => ({
          ...prev,
          [providerId]: {
            ok: true,
            text: `Verified${res.models?.length ? ` · ${res.models.length} models loaded` : ''}`
          }
        }));
      } else {
        setProbeStateMap((prev) => ({
          ...prev,
          [providerId]: { ok: false, text: res.error || 'Verification failed' }
        }));
      }
    } catch (err: any) {
      setProbeStateMap((prev) => ({
        ...prev,
        [providerId]: { ok: false, text: err?.message || 'Verification failed' }
      }));
    }
  };

  const handleClearKey = (providerId: string) => {
    setProviderKeyInputs((prev) => ({ ...prev, [providerId]: '' }));
    setClearedProviders((prev) => (prev.includes(providerId) ? prev : [...prev, providerId]));
    setProbeStateMap((prev) => ({ ...prev, [providerId]: { ok: true, text: 'Key will be cleared on Save.' } }));
  };

  const handleRefreshCatalog = async () => {
    if (!onRefreshPricing) return;
    setRefreshingCatalog(true);
    try {
      const res = await onRefreshPricing();
      setSavedNotice(`Pricing catalog refreshed (${res.count} models from ${res.sources.join(', ') || 'cache'}).`);
      if (onFetchProviderModels) {
        const lRes = await onFetchProviderModels(largeProvider);
        const sRes = smallProvider !== largeProvider ? await onFetchProviderModels(smallProvider) : lRes;
        setModelsByProvider((prev) => ({
          ...prev,
          [largeProvider]: lRes.models || [],
          [smallProvider]: sRes.models || []
        }));
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to refresh pricing catalog.');
    } finally {
      setRefreshingCatalog(false);
    }
  };

  const handleQuickTierSwitch = async (mode: TierSimulationMode) => {
    setTierSimulation(mode);
    if (mode === 'free' && reasoningEffort === 'high') {
      setReasoningEffort('medium');
    }
    if (onChangeTierSimulation) {
      try {
        await onChangeTierSimulation(mode);
        setSavedNotice(`Tier Simulation switched to ${mode.toUpperCase()}.`);
      } catch (err: any) {
        setError(err?.message || 'Failed to switch tier simulation.');
      }
    }
  };

  const buildPayload = (reEnhanceStyle = false): Record<string, unknown> => {
    const providerKeysPayload: Record<string, string> = {};
    for (const [id, val] of Object.entries(providerKeyInputs)) {
      if (val && val.trim()) {
        providerKeysPayload[id] = val.trim();
      }
    }
    const providersPayload: Record<string, { baseUrl: string }> = {};
    for (const [id, baseUrl] of Object.entries(providerBaseUrls)) {
      providersPayload[id] = { baseUrl: (baseUrl || '').trim() };
    }

    const customPricingPayload: Record<string, { input?: number; output?: number }> = {
      ...(cfg.customPricing || {})
    };
    const lKey = `${largeProvider}:${largeModel.trim()}`;
    if (customPriceIn.trim() || customPriceOut.trim()) {
      customPricingPayload[lKey] = {
        ...(customPriceIn.trim() ? { input: Number(customPriceIn) } : {}),
        ...(customPriceOut.trim() ? { output: Number(customPriceOut) } : {})
      };
    }

    const payload: Record<string, unknown> = {
      projectTitle: projectTitle.trim() || 'Untitled Novel',
      writingStyle: writingStyle.trim(),
      reEnhanceStyle,
      skipProbe: true,
      allowNoKeys: true,
      tierSimulation,
      cooldownSeconds: Math.max(0, Number(cooldownSeconds) || 0),
      providerKeys: providerKeysPayload,
      clearProviders: clearedProviders,
      providers: providersPayload,
      models: {
        small: smallModel.trim(),
        large: largeModel.trim()
      },
      modelSlots: {
        large: { provider: largeProvider, model: largeModel.trim() },
        small: { provider: smallProvider, model: smallModel.trim() }
      },
      fallbackModel: {
        enabled: fallbackEnabled,
        provider: fallbackProvider,
        model: fallbackModel.trim()
      },
      customPricing: customPricingPayload,
      budget: {
        warningThresholdUsd: budgetThreshold.trim() ? Number(budgetThreshold) : null,
        warningScope: budgetScope
      },
      ollama: {
        baseUrl: ollamaUrl.trim() || 'http://127.0.0.1:11434',
        embeddingModel: embeddingModel.trim() || 'embeddinggemma',
        embeddingDimensions: cfg.ollama?.embeddingDimensions || 768
      },
      generation: {
        ...(cfg.generation || {}),
        planningCreativity: cfg.generation?.planningCreativity || 'balanced',
        defaultPlanningCreativity: cfg.generation?.defaultPlanningCreativity || 'balanced',
        defaultReasoningEffort: isRestrictedFree && reasoningEffort === 'high' ? 'medium' : reasoningEffort,
        enableContinuityCritic: enableCritic,
        enablePlanCritic,
        defaultWriteGranularity: writeGranularity,
        defaultProseVoice: proseVoice,
        enableTasteLearning
      }
    };
    return payload;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      await onSaveConfig(buildPayload(false));
      setProviderKeyInputs({});
      setClearedProviders([]);
      setSavedNotice('Settings saved and active clients updated.');
      setTimeout(() => onClose(), 300);
    } catch (err: any) {
      setError(err?.message || 'Failed to update configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleReEnhance = async () => {
    setReEnhancing(true);
    setError(null);
    try {
      await onSaveConfig(buildPayload(true));
      setSavedNotice('AI Style Guide regenerated in instructions.md.');
    } catch (err: any) {
      setError(err?.message || 'Style enhancement failed.');
    } finally {
      setReEnhancing(false);
    }
  };

  const providerList = providersMeta?.providers || [];
  const statuses = providersMeta?.statuses || cfg.providerStatuses || {};

  const sortedModelRows = useMemo(() => {
    const entries = Object.entries(usage?.byModel || {}) as Array<[string, UsageBucket]>;
    return entries.sort((a, b) => (b[1].costUsd || 0) - (a[1].costUsd || 0));
  }, [usage]);

  const sortedWorkflowRows = useMemo(() => {
    const entries = Object.entries(usage?.byWorkflow || {}) as Array<[string, UsageBucket]>;
    return entries.sort((a, b) => (b[1].totalTokens || 0) - (a[1].totalTokens || 0));
  }, [usage]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div
        className="w-full max-w-3xl max-h-[90vh] flex flex-col rounded-xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div
          className="px-5 py-3 border-b flex items-center justify-between"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4" style={{ color: 'var(--accent-hover)' }} />
            <h2 className="text-sm font-semibold">Workspace Settings (/config)</h2>
            <span
              className="text-[10px] px-2 py-0.5 rounded font-medium uppercase"
              style={{
                background: tierSimulation === 'free' ? 'rgba(245,158,11,0.18)' : tierSimulation === 'paid' ? 'rgba(34,197,94,0.15)' : 'var(--accent-soft)',
                color: tierSimulation === 'free' ? 'var(--warn)' : tierSimulation === 'paid' ? 'var(--success)' : 'var(--accent-hover)'
              }}
            >
              {tierSimulation === 'off' ? 'BYOK' : `Sim: ${tierSimulation}`}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 border-b flex items-center gap-1" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
          {([
            { id: 'providers', label: 'Providers & Keys', icon: KeyRound },
            { id: 'models', label: 'Models & Pricing', icon: Cpu },
            { id: 'usage', label: 'Usage & Costs', icon: Coins },
            { id: 'general', label: 'Tier Switch & Writing', icon: ShieldCheck }
          ] as const).map(({ id, label, icon: Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className="flex items-center gap-1.5 px-3 py-2 text-[11px] font-medium border-b-2 transition-colors"
                style={{
                  borderColor: active ? 'var(--accent)' : 'transparent',
                  color: active ? 'var(--text-primary)' : 'var(--text-muted)'
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}>
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {savedNotice && (
            <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--success)', color: 'var(--success)', background: 'rgba(34,197,94,0.1)' }}>
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{savedNotice}</span>
            </div>
          )}

          {/* TAB 1: PROVIDERS & KEYS */}
          {activeTab === 'providers' && (
            <div className="space-y-3">
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Bring your own API keys for any supported provider (stored encrypted in OS vault on Desktop, or `~/.quillbot/keys.json` / env vars on CLI). Keys stay write-only and masked.
              </div>
              <div className="grid grid-cols-1 gap-2.5">
                {providerList.map((p) => {
                  const st = statuses[p.id];
                  const isCleared = clearedProviders.includes(p.id);
                  const isConfigured = !isCleared && Boolean(st?.hasApiKey || p.isLocal);
                  const probe = probeStateMap[p.id];
                  const showPw = Boolean(showKeyMap[p.id]);
                  return (
                    <div
                      key={p.id}
                      className="rounded-lg border p-3 space-y-2"
                      style={{ background: 'var(--bg-elevated)', borderColor: isConfigured ? 'var(--border-strong)' : 'var(--border)' }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-[var(--text-primary)]">{p.label}</span>
                          {st?.hasApiKey && !isCleared && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 font-medium">
                              Configured ({st.source}) · {st.maskedKey}
                            </span>
                          )}
                          {p.isLocal && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--border)', color: 'var(--cyan)' }}>
                              Local · $0.00
                            </span>
                          )}
                          {p.supportsPromptCaching && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded border" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
                              Prompt Caching
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {p.consoleUrl && (
                            <a href={p.consoleUrl} target="_blank" rel="noreferrer" className="text-[10px] underline opacity-75 hover:opacity-100">
                              Get key
                            </a>
                          )}
                          <button
                            type="button"
                            disabled={probe?.loading}
                            onClick={() => handleProbeOne(p.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            style={{ borderColor: 'var(--border-strong)' }}
                          >
                            {probe?.loading ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                            <span>{p.isLocal ? 'Test & List' : 'Test Key'}</span>
                          </button>
                          {!p.isLocal && st?.hasApiKey && !isCleared && (
                            <button
                              type="button"
                              onClick={() => handleClearKey(p.id)}
                              title="Clear saved key"
                              className="p-1 rounded border hover:bg-red-500/15"
                              style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {p.requiresApiKey || p.id === 'custom' ? (
                          <div className="relative">
                            <input
                              type={showPw ? 'text' : 'password'}
                              autoComplete="off"
                              value={providerKeyInputs[p.id] || ''}
                              onChange={(e) => {
                                setProviderKeyInputs((prev) => ({ ...prev, [p.id]: e.target.value }));
                                setClearedProviders((prev) => prev.filter((x) => x !== p.id));
                              }}
                              placeholder={
                                st?.hasApiKey && !isCleared
                                  ? 'Saved — enter new key to replace'
                                  : p.keyPrefixHint || 'Enter API key'
                              }
                              className="w-full rounded-md border px-2.5 py-1.5 pr-7 font-mono text-[11px] outline-none focus:border-[var(--accent)]"
                              style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                            />
                            <button
                              type="button"
                              onClick={() => setShowKeyMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))}
                              className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {showPw ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                            </button>
                          </div>
                        ) : (
                          <div className="text-[10px] flex items-center" style={{ color: 'var(--text-muted)' }}>
                            No API key required for local server.
                          </div>
                        )}
                        <input
                          type="text"
                          value={providerBaseUrls[p.id] || ''}
                          onChange={(e) => setProviderBaseUrls((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          placeholder={p.defaultBaseUrl || 'https://api.example.com/v1'}
                          className="w-full rounded-md border px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)]"
                          style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                        />
                      </div>
                      {probe?.text && (
                        <div className="text-[10px]" style={{ color: probe.ok ? 'var(--success)' : 'var(--danger)' }}>
                          {probe.text}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* TAB 2: MODELS & PRICING */}
          {activeTab === 'models' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Assign each slot independently to any provider and model. Catalog: {providersMeta?.catalog?.liveCount || 0} live + {providersMeta?.catalog?.bundledCount || 0} bundled models.
                </div>
                <button
                  type="button"
                  disabled={refreshingCatalog}
                  onClick={handleRefreshCatalog}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingCatalog ? 'animate-spin' : ''}`} />
                  <span>Refresh Catalog</span>
                </button>
              </div>

              {/* Large Slot */}
              <div className="rounded-lg border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                <div className="font-semibold text-[var(--text-primary)]">Large Model Slot (Planning &amp; Prose Drafting)</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    value={largeProvider}
                    onChange={(e) => {
                      const nextP = e.target.value as ProviderId;
                      setLargeProvider(nextP);
                      const def = providerList.find((x) => x.id === nextP)?.defaultModels.large || '';
                      if (def) setLargeModel(def);
                    }}
                    className="rounded-md border px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  >
                    {providerList.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                  <div className="sm:col-span-2">
                    <input
                      list="large-slot-models"
                      value={largeModel}
                      onChange={(e) => setLargeModel(e.target.value)}
                      placeholder="Model ID (e.g. claude-sonnet-4-20250514)"
                      className="w-full rounded-md border px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                    />
                    <datalist id="large-slot-models">
                      {(modelsByProvider[largeProvider] || []).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id} ({fmtPricePer1M(m.inputPer1M)} / {fmtPricePer1M(m.outputPer1M)} per 1M)
                        </option>
                      ))}
                    </datalist>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    value={customPriceIn}
                    onChange={(e) => setCustomPriceIn(e.target.value)}
                    placeholder="Optional override $/1M Input"
                    className="rounded-md border px-2.5 py-1 text-[11px] outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                  <input
                    type="number"
                    step="0.001"
                    min="0"
                    value={customPriceOut}
                    onChange={(e) => setCustomPriceOut(e.target.value)}
                    placeholder="Optional override $/1M Output"
                    className="rounded-md border px-2.5 py-1 text-[11px] outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
              </div>

              {/* Small Slot */}
              <div className="rounded-lg border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                <div className="font-semibold text-[var(--text-primary)]">Small / Fast Model Slot (Critic, Condensing, Taste, Routing)</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    value={smallProvider}
                    onChange={(e) => {
                      const nextP = e.target.value as ProviderId;
                      setSmallProvider(nextP);
                      const def = providerList.find((x) => x.id === nextP)?.defaultModels.small || '';
                      if (def) setSmallModel(def);
                    }}
                    className="rounded-md border px-2.5 py-1.5 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  >
                    {providerList.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                  <div className="sm:col-span-2">
                    <input
                      list="small-slot-models"
                      value={smallModel}
                      onChange={(e) => setSmallModel(e.target.value)}
                      placeholder="Model ID (e.g. gemini-2.5-flash)"
                      className="w-full rounded-md border px-2.5 py-1.5 font-mono outline-none focus:border-[var(--accent)]"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                    />
                    <datalist id="small-slot-models">
                      {(modelsByProvider[smallProvider] || []).map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id} ({fmtPricePer1M(m.inputPer1M)} / {fmtPricePer1M(m.outputPer1M)} per 1M)
                        </option>
                      ))}
                    </datalist>
                  </div>
                </div>
              </div>

              {/* Optional Backup Fallback Model */}
              <div className="rounded-lg border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                <label className="flex items-center gap-2 cursor-pointer font-semibold">
                  <input type="checkbox" checked={fallbackEnabled} onChange={(e) => setFallbackEnabled(e.target.checked)} />
                  <span>Optional Backup Fallback Model (OFF by default — prevents surprise bills)</span>
                </label>
                {fallbackEnabled && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                    <select
                      value={fallbackProvider}
                      onChange={(e) => setFallbackProvider(e.target.value)}
                      className="rounded-md border px-2.5 py-1.5 outline-none"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                    >
                      <option value="">Select provider…</option>
                      {providerList.map((p) => (
                        <option key={p.id} value={p.id}>{p.label}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={fallbackModel}
                      onChange={(e) => setFallbackModel(e.target.value)}
                      placeholder="Fallback model ID"
                      className="sm:col-span-2 rounded-md border px-2.5 py-1.5 font-mono outline-none"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 3: USAGE & COSTS */}
          {activeTab === 'usage' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Estimated spend computed from live/cached pricing (`models.dev` + OpenRouter exact cost where returned).
                </div>
                <button
                  type="button"
                  onClick={async () => {
                    if (!onResetSessionUsage) return;
                    const updated = await onResetSessionUsage();
                    setUsage(updated);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset Session</span>
                </button>
              </div>

              <div className="grid grid-cols-3 gap-3">
                {[
                  { label: 'Current Session', bucket: usage?.session },
                  { label: `Today (${usage?.todayKey || ''})`, bucket: usage?.today },
                  { label: 'Project Total', bucket: usage?.totals }
                ].map(({ label, bucket }) => (
                  <div key={label} className="rounded-lg border p-3 space-y-1" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <div className="text-[10px] uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>{label}</div>
                    <div className="text-lg font-bold tabular-nums">{fmtUsd(bucket?.costUsd)}</div>
                    <div className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>
                      {(bucket?.totalTokens || 0).toLocaleString()} tok · {bucket?.requests || 0} req
                    </div>
                    {(bucket?.cachedInputTokens || 0) > 0 && (
                      <div className="text-[10px]" style={{ color: 'var(--success)' }}>
                        {bucket!.cachedInputTokens.toLocaleString()} cached tok
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {usage?.budgetWarning && (
                <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}>
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>Soft warning: {usage.budgetWarning.scope} spend ({fmtUsd(usage.budgetWarning.spentUsd)}) reached threshold ({fmtUsd(usage.budgetWarning.thresholdUsd)}).</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold">Soft Spend Alert Threshold (USD)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={budgetThreshold}
                    onChange={(e) => setBudgetThreshold(e.target.value)}
                    placeholder="e.g. 5.00 (empty = disabled)"
                    className="w-full rounded-md border px-3 py-1.5 outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-semibold">Alert Scope</label>
                  <select
                    value={budgetScope}
                    onChange={(e) => setBudgetScope(e.target.value as 'session' | 'daily' | 'project')}
                    className="w-full rounded-md border px-3 py-1.5 outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  >
                    <option value="session">Current Session</option>
                    <option value="daily">Daily</option>
                    <option value="project">All-time Project</option>
                  </select>
                </div>
              </div>

              {sortedModelRows.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-semibold">Breakdown by Model</div>
                  <div className="rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                    <table className="w-full text-[11px]">
                      <thead style={{ background: 'var(--bg-elevated)' }}>
                        <tr className="text-left" style={{ color: 'var(--text-muted)' }}>
                          <th className="py-1.5 px-2.5">Provider : Model</th>
                          <th className="py-1.5 px-2.5 text-right">Req</th>
                          <th className="py-1.5 px-2.5 text-right">Tokens</th>
                          <th className="py-1.5 px-2.5 text-right">Est. Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedModelRows.map(([k, b]) => (
                          <tr key={k} className="border-t" style={{ borderColor: 'var(--border)' }}>
                            <td className="py-1.5 px-2.5 font-mono truncate max-w-[260px]">{k}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums">{b.requests}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums">{b.totalTokens.toLocaleString()}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums font-medium">{fmtUsd(b.costUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {sortedWorkflowRows.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-semibold">Breakdown by Workflow</div>
                  <div className="rounded-lg border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
                    <table className="w-full text-[11px]">
                      <thead style={{ background: 'var(--bg-elevated)' }}>
                        <tr className="text-left" style={{ color: 'var(--text-muted)' }}>
                          <th className="py-1.5 px-2.5">Workflow</th>
                          <th className="py-1.5 px-2.5 text-right">Req</th>
                          <th className="py-1.5 px-2.5 text-right">Tokens</th>
                          <th className="py-1.5 px-2.5 text-right">Est. Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedWorkflowRows.slice(0, 12).map(([k, b]) => (
                          <tr key={k} className="border-t" style={{ borderColor: 'var(--border)' }}>
                            <td className="py-1.5 px-2.5 font-mono">{k}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums">{b.requests}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums">{b.totalTokens.toLocaleString()}</td>
                            <td className="py-1.5 px-2.5 text-right tabular-nums">{fmtUsd(b.costUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* TAB 4: TIER SIMULATION SWITCH & WRITING */}
          {activeTab === 'general' && (
            <div className="space-y-4">
              <div className="rounded-lg border p-3.5 space-y-2.5" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                <div className="font-semibold text-[var(--text-primary)]">Tier Simulation Switch</div>
                <div className="grid grid-cols-3 gap-1.5 p-1 rounded-md border" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
                  {([
                    { id: 'off', label: 'Off — Unrestricted BYOK' },
                    { id: 'free', label: 'Test as Free User' },
                    { id: 'paid', label: 'Test as Paid User' }
                  ] as const).map((opt) => {
                    const active = tierSimulation === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleQuickTierSwitch(opt.id)}
                        className="py-2 px-2 rounded text-[11px] font-medium transition-colors"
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
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Defaults to <strong>Off</strong> so you can test multiple providers cleanly with 0s cooldown, full reference indexing, and live cost tracking. Use <em>Test as Free User</em> to verify cooldowns, quotas, and reference gating.
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold">Novel Title</label>
                  <input
                    type="text"
                    value={projectTitle}
                    onChange={(e) => setProjectTitle(e.target.value)}
                    className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-semibold">Cooldown Seconds (Free Simulation)</label>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    value={cooldownSeconds}
                    onChange={(e) => setCooldownSeconds(Number(e.target.value))}
                    className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="font-semibold">Writing Style &amp; Author Voice</label>
                  <button
                    type="button"
                    onClick={handleReEnhance}
                    disabled={reEnhancing}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--accent-hover)' }}
                  >
                    {reEnhancing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                    <span>Re-enhance Style Guide</span>
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={writingStyle}
                  onChange={(e) => setWritingStyle(e.target.value)}
                  className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold">Reasoning Effort</label>
                  <select
                    value={reasoningEffort}
                    onChange={(e) => setReasoningEffort(e.target.value as 'low' | 'medium' | 'high')}
                    className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  >
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high" disabled={isRestrictedFree}>
                      High {isRestrictedFree ? '(Disabled in Free Sim)' : ''}
                    </option>
                  </select>
                </div>
                <div className="space-y-1">
                  <label className="font-semibold">Default Prose Voice (/write)</label>
                  <select
                    value={proseVoice}
                    onChange={(e) => setProseVoice(e.target.value as 'literal' | 'natural' | 'literary')}
                    className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  >
                    <option value="natural">Natural (0.55 — Recommended)</option>
                    <option value="literal">Literal (0.30)</option>
                    <option value="literary">Literary (0.70)</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-semibold">Ollama Embeddings URL (Independent)</label>
                  <input
                    type="text"
                    value={ollamaUrl}
                    onChange={(e) => setOllamaUrl(e.target.value)}
                    className="w-full rounded-md border px-3 py-2 outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-semibold">Embedding Model</label>
                  <input
                    type="text"
                    value={embeddingModel}
                    onChange={(e) => setEmbeddingModel(e.target.value)}
                    className="w-full rounded-md border px-3 py-2 outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="font-semibold">Default Write Granularity</label>
                <select
                  value={writeGranularity}
                  onChange={(e) => setWriteGranularity(e.target.value as 'full_beat' | 'step_by_step' | 'skeleton_first')}
                  className="w-full rounded-md border px-3 py-2 outline-none"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                >
                  <option value="full_beat">Full Beat (default)</option>
                  <option value="step_by_step">Step-by-Step</option>
                  <option value="skeleton_first">Skeleton First</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={enableCritic} onChange={(e) => setEnableCritic(e.target.checked)} />
                  <span>Continuity Critic</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={enablePlanCritic} onChange={(e) => setEnablePlanCritic(e.target.checked)} />
                  <span>Plan Critic</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={enableTasteLearning} onChange={(e) => setEnableTasteLearning(e.target.checked)} />
                  <span>Author Taste Learning</span>
                </label>
                {onToggleAutosave && (
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={autosaveEnabled} onChange={onToggleAutosave} />
                    <span>Editor Autosave</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Footer */}
          <div className="pt-3 border-t flex items-center justify-end gap-2 sticky bottom-0" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-md border text-[11px] hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border-strong)' }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md text-[11px] font-medium text-white disabled:opacity-50"
              style={{ background: 'var(--accent)' }}
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Save Settings</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
