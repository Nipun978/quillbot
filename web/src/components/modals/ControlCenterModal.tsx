import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  ReceiptText,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Sliders,
  Sparkles,
  Trash2,
  X
} from 'lucide-react';
import { ThemeSelect } from '../common/ThemeSelect';
import quillbotIcon from '../../assets/quillbot-icon.png';
import quillbotIconLight from '../../assets/quillbot-icon-light.png';
import {
  isDarkTheme,
  type BootstrapState,
  type DependencyCheckStatus,
  type DesktopSetupProgress,
  type DesktopState,
  type ModelCatalogEntry,
  type ProviderId,
  type ProvidersApiResponse,
  type ThemeMode,
  type TierSimulationMode,
  type UsageBucket,
  type UsageEntry,
  type UsageLedgerSummary
} from '../../types/ide';

export type ControlCenterPage = 'system' | 'providers' | 'models' | 'billing' | 'project';

const LAST_TAB_STORAGE_KEY = 'quillbot.controlCenter.lastTab';

interface ControlCenterModalProps {
  mode: 'project' | 'desktop' | 'first-run';
  initialPage?: ControlCenterPage;
  theme: ThemeMode;
  bootstrap?: BootstrapState | null;
  desktopState?: DesktopState | null;
  setupProgress?: DesktopSetupProgress | null;
  ollamaBootStatus?: { ok: boolean; checking: boolean; phase?: string; message?: string } | null;
  autosaveEnabled?: boolean;
  onToggleAutosave?: () => void;
  onClose?: () => void;
  onSaveProjectConfig?: (payload: Record<string, unknown>) => Promise<BootstrapState>;
  onSaveGlobalDefaults?: (payload: Record<string, unknown>) => Promise<{ ok: boolean; [k: string]: any }>;
  onRefreshDependencies?: (opts?: { probeGroq?: boolean; ollamaUrl?: string; embeddingModel?: string }) => Promise<DependencyCheckStatus>;
  onRunSetup?: (payload: {
    installOllama?: boolean;
    pullModel?: boolean;
    warmReranker?: boolean;
    ollamaUrl?: string;
    embeddingModel?: string;
    skipOllama?: boolean;
  }) => Promise<{ ok: boolean; ready: boolean; dependencyStatus: DependencyCheckStatus; state: DesktopState }>;
  onCompleteFirstRun?: (skippedOllama: boolean) => Promise<void>;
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
  onFetchProjectUsage?: () => Promise<UsageLedgerSummary>;
  onFetchAllProjectsUsage?: () => Promise<UsageLedgerSummary>;
  onResetSessionUsage?: () => Promise<UsageLedgerSummary>;
  onChangeTierSimulation?: (mode: TierSimulationMode) => Promise<void>;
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

function fmtTimestamp(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return iso;
  }
}

function StatusPill({ ok, okText, warnText }: { ok: boolean; okText: string; warnText: string }) {
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium border shrink-0"
      style={{
        borderColor: ok ? 'rgba(34,197,94,0.35)' : 'rgba(245,158,11,0.35)',
        background: ok ? 'rgba(34,197,94,0.12)' : 'rgba(245,158,11,0.12)',
        color: ok ? 'var(--success)' : 'var(--warn)'
      }}
    >
      {ok ? <CheckCircle2 className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
      <span>{ok ? okText : warnText}</span>
    </span>
  );
}

function csvEscape(v: unknown): string {
  const s = String(v ?? '');
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function ControlCenterModal({
  mode,
  initialPage,
  theme,
  bootstrap = null,
  desktopState = null,
  setupProgress = null,
  ollamaBootStatus = null,
  autosaveEnabled = false,
  onToggleAutosave,
  onClose,
  onSaveProjectConfig,
  onSaveGlobalDefaults,
  onRefreshDependencies,
  onRunSetup,
  onCompleteFirstRun,
  onFetchProviders,
  onProbeProvider,
  onFetchProviderModels,
  onRefreshPricing,
  onFetchProjectUsage,
  onFetchAllProjectsUsage,
  onResetSessionUsage,
  onChangeTierSimulation
}: ControlCenterModalProps) {
  const hasProject = Boolean(bootstrap && onSaveProjectConfig);
  const cfg = bootstrap?.config;

  const resolveDefaultPage = (): ControlCenterPage => {
    if (initialPage && (hasProject || initialPage !== 'project')) return initialPage;
    if (!hasProject || mode === 'first-run' || mode === 'desktop') return 'system';
    try {
      const saved = window.localStorage.getItem(LAST_TAB_STORAGE_KEY) as ControlCenterPage | null;
      if (saved && ['system', 'providers', 'models', 'billing', 'project'].includes(saved)) {
        return saved;
      }
    } catch {}
    const anyKey = Boolean(cfg?.hasAnyProviderKey || cfg?.hasGroqApiKey);
    return anyKey ? 'project' : 'providers';
  };

  const [activePage, setActivePage] = useState<ControlCenterPage>(resolveDefaultPage);

  useEffect(() => {
    if (mode === 'project') {
      try { window.localStorage.setItem(LAST_TAB_STORAGE_KEY, activePage); } catch {}
    }
  }, [activePage, mode]);

  // System setup state
  const [deps, setDeps] = useState<DependencyCheckStatus | null>(desktopState?.dependencyStatus || null);
  const [checkingDeps, setCheckingDeps] = useState(false);
  const [installingDeps, setInstallingDeps] = useState(false);
  const [ollamaUrl, setOllamaUrl] = useState(cfg?.ollama?.baseUrl || desktopState?.ollama?.baseUrl || 'http://127.0.0.1:11434');
  const [embeddingModel, setEmbeddingModel] = useState(cfg?.ollama?.embeddingModel || desktopState?.ollama?.embeddingModel || 'embeddinggemma');
  const [showCustomOllama, setShowCustomOllama] = useState(false);

  // Providers & keys state
  const [providersMeta, setProvidersMeta] = useState<ProvidersApiResponse | null>(null);
  const [providerKeyInputs, setProviderKeyInputs] = useState<Record<string, string>>({});
  const [providerBaseUrls, setProviderBaseUrls] = useState<Record<string, string>>({});
  const [showKeyMap, setShowKeyMap] = useState<Record<string, boolean>>({});
  const [probeStateMap, setProbeStateMap] = useState<Record<string, { loading?: boolean; ok?: boolean; text?: string }>>({});
  const [editingKeyMap, setEditingKeyMap] = useState<Record<string, boolean>>({});
  const [clearedProviders, setClearedProviders] = useState<string[]>([]);
  const [modelsByProvider, setModelsByProvider] = useState<Record<string, ModelCatalogEntry[]>>({});

  // Model slots & pricing state
  const initialLarge = cfg?.modelSlots?.large || desktopState?.modelSlots?.large || { provider: 'groq', model: cfg?.models?.large || desktopState?.models?.large || 'openai/gpt-oss-120b' };
  const initialSmall = cfg?.modelSlots?.small || desktopState?.modelSlots?.small || { provider: 'groq', model: cfg?.models?.small || desktopState?.models?.small || 'openai/gpt-oss-20b' };
  const [largeProvider, setLargeProvider] = useState<ProviderId>(initialLarge.provider as ProviderId);
  const [largeModel, setLargeModel] = useState(initialLarge.model);
  const [smallProvider, setSmallProvider] = useState<ProviderId>(initialSmall.provider as ProviderId);
  const [smallModel, setSmallModel] = useState(initialSmall.model);
  const [fallbackEnabled, setFallbackEnabled] = useState(Boolean(cfg?.fallbackModel?.enabled ?? desktopState?.fallbackModel?.enabled));
  const [fallbackProvider, setFallbackProvider] = useState<string>(cfg?.fallbackModel?.provider || desktopState?.fallbackModel?.provider || '');
  const [fallbackModel, setFallbackModel] = useState<string>(cfg?.fallbackModel?.model || desktopState?.fallbackModel?.model || '');
  const [customPriceIn, setCustomPriceIn] = useState('');
  const [customPriceOut, setCustomPriceOut] = useState('');
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);

  // Tier simulation (global)
  const [tierSimulation, setTierSimulation] = useState<TierSimulationMode>(
    (bootstrap?.tierSimulation || cfg?.tierSimulation || desktopState?.tierSimulation || 'off') as TierSimulationMode
  );
  const [switchingTier, setSwitchingTier] = useState(false);

  // Billing & Request Logs state
  const [usageScope, setUsageScope] = useState<'project' | 'all'>(hasProject ? 'project' : 'all');
  const [projectUsage, setProjectUsage] = useState<UsageLedgerSummary | null>(bootstrap?.usage || null);
  const [allUsage, setAllUsage] = useState<UsageLedgerSummary | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [logSearch, setLogSearch] = useState('');
  const [logProviderFilter, setLogProviderFilter] = useState('all');
  const [logWorkflowFilter, setLogWorkflowFilter] = useState('all');
  const [budgetThreshold, setBudgetThreshold] = useState<string>(
    (cfg?.budget?.warningThresholdUsd ?? desktopState?.budget?.warningThresholdUsd) ? String(cfg?.budget?.warningThresholdUsd ?? desktopState?.budget?.warningThresholdUsd) : ''
  );
  const [budgetScope, setBudgetScope] = useState<'session' | 'daily' | 'project'>(
    cfg?.budget?.warningScope || desktopState?.budget?.warningScope || 'daily'
  );

  // Project-level settings state
  const [projectTitle, setProjectTitle] = useState(cfg?.projectTitle || 'Untitled Novel');
  const [writingStyle, setWritingStyle] = useState(cfg?.writingStyle || '');
  const [reasoningEffort, setReasoningEffort] = useState<'low' | 'medium' | 'high'>(
    cfg?.generation?.defaultReasoningEffort || 'medium'
  );
  const [enableCritic, setEnableCritic] = useState(cfg?.generation?.enableContinuityCritic ?? true);
  const [enablePlanCritic, setEnablePlanCritic] = useState(cfg?.generation?.enablePlanCritic ?? true);
  const [writeGranularity, setWriteGranularity] = useState<'full_beat' | 'step_by_step' | 'skeleton_first'>(
    cfg?.generation?.defaultWriteGranularity || 'full_beat'
  );
  const [proseVoice, setProseVoice] = useState<'literal' | 'natural' | 'literary'>(
    cfg?.generation?.defaultProseVoice || 'natural'
  );
  const [enableTasteLearning, setEnableTasteLearning] = useState(
    cfg?.generation?.enableTasteLearning ?? true
  );
  const [cooldownSeconds, setCooldownSeconds] = useState<number>(cfg?.cooldownSeconds ?? 45);

  const [saving, setSaving] = useState(false);
  const [reEnhancing, setReEnhancing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isRestrictedFree = tierSimulation === 'free';
  const activeUsage = usageScope === 'all' ? allUsage : projectUsage;
  const providerList = providersMeta?.providers || [];
  const statuses = providersMeta?.statuses || cfg?.providerStatuses || {};

  // Keyboard Escape close
  useEffect(() => {
    if (!onClose || mode === 'first-run') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, mode]);

  // Initial load: providers, dependencies, usage
  useEffect(() => {
    let alive = true;
    if (onFetchProviders) {
      onFetchProviders()
        .then((res) => {
          if (!alive) return;
          setProvidersMeta(res);
          const bases: Record<string, string> = {};
          for (const p of res.providers) {
            bases[p.id] = res.statuses?.[p.id]?.baseUrl || cfg?.providers?.[p.id]?.baseUrl || desktopState?.providers?.[p.id]?.baseUrl || p.defaultBaseUrl || '';
          }
          setProviderBaseUrls(bases);
          if (res.tierSimulation) setTierSimulation(res.tierSimulation);
        })
        .catch(() => {});
    }
    if (onRefreshDependencies && (mode !== 'project' || desktopState?.isDesktop)) {
      onRefreshDependencies({ ollamaUrl, embeddingModel })
        .then((d) => { if (alive) setDeps(d); })
        .catch(() => {});
    }
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Load model dropdown entries on Models tab
  useEffect(() => {
    if (activePage !== 'models' || !onFetchProviderModels) return;
    const needed = new Set([largeProvider, smallProvider, fallbackProvider].filter(Boolean));
    for (const pId of needed) {
      if (!modelsByProvider[pId]) {
        onFetchProviderModels(pId)
          .then((res) => setModelsByProvider((prev) => ({ ...prev, [pId]: res.models || [] })))
          .catch(() => {});
      }
    }
  }, [activePage, largeProvider, smallProvider, fallbackProvider]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load Billing / Usage data on Billing tab
  useEffect(() => {
    if (activePage !== 'billing') return;
    let alive = true;
    setLoadingUsage(true);
    const jobs: Promise<any>[] = [];
    if (onFetchProjectUsage && hasProject) {
      jobs.push(onFetchProjectUsage().then((u) => { if (alive) setProjectUsage(u); }).catch(() => {}));
    }
    if (onFetchAllProjectsUsage && (desktopState?.isDesktop || mode !== 'project')) {
      jobs.push(onFetchAllProjectsUsage().then((u) => { if (alive) setAllUsage(u); }).catch(() => {}));
    }
    Promise.all(jobs).finally(() => { if (alive) setLoadingUsage(false); });
    return () => { alive = false; };
  }, [activePage, usageScope]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleRecheckDeps = async () => {
    if (!onRefreshDependencies) return;
    setCheckingDeps(true);
    setError(null);
    try {
      const next = await onRefreshDependencies({ ollamaUrl, embeddingModel });
      setDeps(next);
      setNotice('System dependencies re-checked.');
    } catch (err: any) {
      setError(err?.message || 'Dependency check failed.');
    } finally {
      setCheckingDeps(false);
    }
  };

  const handleRunSetup = async () => {
    if (!onRunSetup || !deps) return;
    setInstallingDeps(true);
    setError(null);
    try {
      const needsOllamaInstall = deps.ollama.isLocal && !deps.ollama.running;
      const needsModelPull = !deps.ollama.embeddingModelReady;
      const needsReranker = !deps.reranker.cached;
      const res = await onRunSetup({
        installOllama: needsOllamaInstall,
        pullModel: needsOllamaInstall || needsModelPull,
        warmReranker: needsReranker,
        ollamaUrl: ollamaUrl.trim() || 'http://127.0.0.1:11434',
        embeddingModel: embeddingModel.trim() || 'embeddinggemma',
        skipOllama: false
      });
      setDeps(res.dependencyStatus);
      setNotice(res.ready ? 'All dependencies installed and ready!' : 'Setup finished — review remaining items.');
    } catch (err: any) {
      setError(err?.message || 'Dependency setup failed.');
    } finally {
      setInstallingDeps(false);
    }
  };

  const handleTierSwitch = async (nextMode: TierSimulationMode) => {
    if (switchingTier || nextMode === tierSimulation) return;
    setSwitchingTier(true);
    setTierSimulation(nextMode);
    if (nextMode === 'free' && reasoningEffort === 'high') {
      setReasoningEffort('medium');
    }
    try {
      if (onChangeTierSimulation) {
        await onChangeTierSimulation(nextMode);
      } else if (onSaveGlobalDefaults) {
        await onSaveGlobalDefaults({ tierSimulation: nextMode });
      }
      setNotice(`Tier Testing Mode set to ${nextMode === 'off' ? 'OFF (Unrestricted BYOK)' : nextMode.toUpperCase()}.`);
    } catch (err: any) {
      setError(err?.message || 'Failed to update Tier Testing Mode.');
    } finally {
      setSwitchingTier(false);
    }
  };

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
          [providerId]: { ok: true, text: `Verified${res.models?.length ? ` · ${res.models.length} models loaded` : ''}` }
        }));
      } else {
        setProbeStateMap((prev) => ({ ...prev, [providerId]: { ok: false, text: res.error || 'Verification failed' } }));
      }
    } catch (err: any) {
      setProbeStateMap((prev) => ({ ...prev, [providerId]: { ok: false, text: err?.message || 'Verification failed' } }));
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
      setNotice(`Pricing catalog refreshed (${res.count} models from ${res.sources.join(', ') || 'cache'}).`);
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

  const buildGlobalAndProjectPayloads = (reEnhanceStyle = false) => {
    const providerKeysPayload: Record<string, string> = {};
    for (const [id, val] of Object.entries(providerKeyInputs)) {
      if (val && val.trim()) providerKeysPayload[id] = val.trim();
    }
    const providersPayload: Record<string, { baseUrl: string }> = {};
    for (const [id, baseUrl] of Object.entries(providerBaseUrls)) {
      providersPayload[id] = { baseUrl: (baseUrl || '').trim() };
    }
    const customPricingPayload: Record<string, { input?: number; output?: number }> = {
      ...(cfg?.customPricing || desktopState?.customPricing || {})
    };
    const lKey = `${largeProvider}:${largeModel.trim()}`;
    if (customPriceIn.trim() || customPriceOut.trim()) {
      customPricingPayload[lKey] = {
        ...(customPriceIn.trim() ? { input: Number(customPriceIn) } : {}),
        ...(customPriceOut.trim() ? { output: Number(customPriceOut) } : {})
      };
    }

    const globalPatch: Record<string, unknown> = {
      tierSimulation,
      cooldownSeconds: Math.max(0, Number(cooldownSeconds) || 0),
      providerKeys: providerKeysPayload,
      clearProviders: clearedProviders,
      providers: providersPayload,
      models: { small: smallModel.trim(), large: largeModel.trim() },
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
        embeddingDimensions: cfg?.ollama?.embeddingDimensions || desktopState?.ollama?.embeddingDimensions || 768
      }
    };

    const projectPayload: Record<string, unknown> = {
      ...globalPatch,
      projectTitle: projectTitle.trim() || 'Untitled Novel',
      writingStyle: writingStyle.trim(),
      reEnhanceStyle,
      skipProbe: true,
      allowNoKeys: true,
      generation: {
        ...(cfg?.generation || {}),
        planningCreativity: cfg?.generation?.planningCreativity || 'balanced',
        defaultPlanningCreativity: cfg?.generation?.defaultPlanningCreativity || 'balanced',
        defaultReasoningEffort: isRestrictedFree && reasoningEffort === 'high' ? 'medium' : reasoningEffort,
        enableContinuityCritic: enableCritic,
        enablePlanCritic,
        defaultWriteGranularity: writeGranularity,
        defaultProseVoice: proseVoice,
        enableTasteLearning
      }
    };

    return { globalPatch, projectPayload };
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { globalPatch, projectPayload } = buildGlobalAndProjectPayloads(false);
      // Pages 1-3 apply globally; save global defaults first when available
      if (onSaveGlobalDefaults) {
        await onSaveGlobalDefaults(globalPatch);
      }
      if (hasProject && onSaveProjectConfig) {
        await onSaveProjectConfig(projectPayload);
      }
      setProviderKeyInputs({});
      setEditingKeyMap({});
      setClearedProviders([]);
      if (onFetchProviders) {
        const refreshed = await onFetchProviders().catch(() => null);
        if (refreshed) setProvidersMeta(refreshed);
      }
      if (onRefreshDependencies && mode !== 'project') {
        const nextDeps = await onRefreshDependencies({ ollamaUrl, embeddingModel }).catch(() => null);
        if (nextDeps) setDeps(nextDeps);
      }
      setNotice('Settings saved and synced across workspace.');
    } catch (err: any) {
      setError(err?.message || 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleReEnhance = async () => {
    if (!hasProject || !onSaveProjectConfig) return;
    setReEnhancing(true);
    setError(null);
    try {
      const { projectPayload } = buildGlobalAndProjectPayloads(true);
      await onSaveProjectConfig(projectPayload);
      setNotice('AI Style Guide regenerated in instructions.md.');
    } catch (err: any) {
      setError(err?.message || 'Style enhancement failed.');
    } finally {
      setReEnhancing(false);
    }
  };

  const filteredLogs = useMemo(() => {
    const entries: UsageEntry[] = activeUsage?.recent || [];
    const q = logSearch.trim().toLowerCase();
    return entries.filter((row) => {
      if (logProviderFilter !== 'all' && row.provider !== logProviderFilter) return false;
      if (logWorkflowFilter !== 'all' && row.workflow !== logWorkflowFilter) return false;
      if (!q) return true;
      return (
        row.model.toLowerCase().includes(q) ||
        row.provider.toLowerCase().includes(q) ||
        row.workflow.toLowerCase().includes(q) ||
        (row.projectName || '').toLowerCase().includes(q)
      );
    });
  }, [activeUsage, logSearch, logProviderFilter, logWorkflowFilter]);

  const uniqueLogProviders = useMemo(() => {
    return Array.from(new Set((activeUsage?.recent || []).map((r) => r.provider))).sort();
  }, [activeUsage]);

  const uniqueLogWorkflows = useMemo(() => {
    return Array.from(new Set((activeUsage?.recent || []).map((r) => r.workflow))).sort();
  }, [activeUsage]);

  const exportLogs = (format: 'csv' | 'json') => {
    const data = filteredLogs;
    let blob: Blob;
    let filename: string;
    if (format === 'json') {
      blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      filename = `quillbot-request-logs-${usageScope}.json`;
    } else {
      const headers = ['timestamp', 'project', 'provider', 'model', 'workflow', 'promptTokens', 'cachedInputTokens', 'completionTokens', 'reasoningTokens', 'totalTokens', 'costUsd', 'costSource', 'usedFallback'];
      const lines = [
        headers.join(','),
        ...data.map((r) =>
          [
            r.timestamp, r.projectName || '', r.provider, r.model, r.workflow,
            r.promptTokens, r.cachedInputTokens, r.completionTokens, r.reasoningTokens,
            r.totalTokens, r.costUsd ?? '', r.costSource, r.usedFallback ? 'true' : 'false'
          ].map(csvEscape).join(',')
        )
      ];
      blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' });
      filename = `quillbot-request-logs-${usageScope}.csv`;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const sortedModelRows = useMemo(() => {
    const entries = Object.entries(activeUsage?.byModel || {}) as Array<[string, UsageBucket]>;
    return entries.sort((a, b) => (b[1].costUsd || 0) - (a[1].costUsd || 0));
  }, [activeUsage]);

  const anyCloudKey = Object.values(statuses).some((s) => s.hasApiKey);
  const localChatConfigured = largeProvider === 'ollama' || largeProvider === 'lmstudio' || smallProvider === 'ollama' || smallProvider === 'lmstudio';
  const llmReady = anyCloudKey || localChatConfigured || Boolean(deps?.groq?.configured);

  const navItems: Array<{ id: ControlCenterPage; label: string; desc: string; icon: any }> = [
    { id: 'system', label: 'System Setup', desc: 'Dependencies & tier test', icon: Activity },
    { id: 'providers', label: 'Providers & API Keys', desc: 'BYOK key vault', icon: KeyRound },
    { id: 'models', label: 'Models & Embeddings', desc: 'LLMs, Ollama & pricing', icon: Cpu },
    { id: 'billing', label: 'Billing & Request Logs', desc: 'Costs & audit history', icon: ReceiptText },
    ...(hasProject ? [{ id: 'project' as const, label: 'Project Settings', desc: cfg?.projectTitle || 'Active novel', icon: Sliders }] : [])
  ];

  const needsSetupAction = Boolean(
    deps && (
      (deps.ollama.isLocal && !deps.ollama.running) ||
      !deps.ollama.embeddingModelReady ||
      !deps.reranker.cached
    )
  );

  return (
    <div className={mode === 'first-run' ? 'h-screen w-screen flex items-center justify-center p-4' : 'fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4'} style={mode === 'first-run' ? { background: 'var(--bg-app)', color: 'var(--text-primary)' } : undefined}>
      <div
        className="w-full max-w-5xl h-[min(86vh,760px)] flex flex-col rounded-2xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
      >
        {/* Top Header */}
        <div className="px-5 py-3.5 border-b flex items-center justify-between gap-3 shrink-0" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
          <div className="flex items-center gap-3 min-w-0">
            <img
              src={isDarkTheme(theme) ? quillbotIcon : quillbotIconLight}
              alt="Quillbot Studio"
              className="w-8 h-8 rounded-lg shadow-sm object-cover shrink-0"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold tracking-tight truncate">
                  {mode === 'first-run' ? 'Quillbot Studio — Setup & Control Center' : 'Control Center & Settings'}
                </h2>
                <span
                  className="text-[10px] px-2 py-0.5 rounded font-medium uppercase shrink-0"
                  style={{
                    background: tierSimulation === 'free' ? 'rgba(245,158,11,0.18)' : tierSimulation === 'paid' ? 'rgba(34,197,94,0.15)' : 'var(--accent-soft)',
                    color: tierSimulation === 'free' ? 'var(--warn)' : tierSimulation === 'paid' ? 'var(--success)' : 'var(--accent-hover)'
                  }}
                >
                  {tierSimulation === 'off' ? 'BYOK (Off)' : `Test: ${tierSimulation}`}
                </span>
              </div>
              <p className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                {hasProject ? 'Pages 1–3 apply globally across your library · Page 5 is strictly per-project' : 'Pages 1–3 apply globally across your library'}
              </p>
            </div>
          </div>
          {onClose && mode !== 'first-run' && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close control center"
              className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Body: Left Sidebar + Right Page Content */}
        <form onSubmit={handleSave} className="flex-1 flex min-h-0 overflow-hidden">
          <aside className="w-56 shrink-0 border-r p-2.5 flex flex-col gap-1 overflow-y-auto" style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}>
            {navItems.map((item, idx) => {
              const Icon = item.icon;
              const active = activePage === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => { setActivePage(item.id); setError(null); setNotice(null); }}
                  className="w-full text-left px-3 py-2.5 rounded-xl flex items-start gap-2.5 transition-colors border"
                  style={{
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    borderColor: active ? 'var(--accent)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                  }}
                >
                  <Icon className="w-4 h-4 mt-0.5 shrink-0" style={{ color: active ? 'var(--accent-hover)' : 'var(--text-muted)' }} />
                  <div className="min-w-0">
                    <div className="text-xs font-medium leading-tight flex items-center gap-1">
                      <span className="opacity-50 text-[10px]">{idx + 1}.</span>
                      <span className="truncate">{item.label}</span>
                    </div>
                    <div className="text-[10px] mt-0.5 truncate" style={{ color: 'var(--text-muted)' }}>
                      {item.desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </aside>

          {/* Main Content Column */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {error && (
                <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}>
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              {notice && (
                <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--success)', color: 'var(--success)', background: 'rgba(34,197,94,0.1)' }}>
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{notice}</span>
                </div>
              )}

              {/* PAGE 1: SYSTEM SETUP */}
              {activePage === 'system' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold">System Setup &amp; Tier Testing</h3>
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Check local AI dependencies, verify LLM readiness, and toggle Free/Paid simulation.
                      </p>
                    </div>
                    {onRefreshDependencies && (
                      <button
                        type="button"
                        onClick={handleRecheckDeps}
                        disabled={checkingDeps || installingDeps}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[11px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                        style={{ borderColor: 'var(--border-strong)' }}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${checkingDeps ? 'animate-spin' : ''}`} />
                        <span>Re-check</span>
                      </button>
                    )}
                  </div>

                  {/* 3-State Tier Testing Button */}
                  <div className="rounded-xl border p-4 space-y-2.5" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-xs font-semibold">Tier Testing Switch (3-State)</div>
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          Defaults to <strong>Off</strong> for unrestricted multi-provider BYOK testing. Synced live with the StatusBar.
                        </div>
                      </div>
                      {switchingTier && <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent-hover)' }} />}
                    </div>
                    <div className="grid grid-cols-3 gap-1.5 p-1 rounded-lg border" style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)' }}>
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
                            disabled={switchingTier}
                            onClick={() => handleTierSwitch(opt.id)}
                            className="py-2 px-2 rounded-md text-[11px] font-medium transition-colors"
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
                  </div>

                  {/* Dependency Readiness Cards */}
                  <div className="space-y-2.5">
                    {deps ? (
                      <>
                        <div className="rounded-xl border p-3.5 flex items-start justify-between gap-4" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                          <div className="flex items-start gap-3">
                            <Database className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                            <div>
                              <div className="font-medium">Bundled Runtime &amp; Local LanceDB</div>
                              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                Node {deps.runtime.nodeVersion} and native LanceDB vector engine.
                              </div>
                            </div>
                          </div>
                          <StatusPill ok={deps.runtime.ok} okText="Bundled" warnText="Error" />
                        </div>

                        <div className="rounded-xl border p-3.5 space-y-2.5" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                          <div className="flex items-start justify-between gap-4">
                            <div className="flex items-start gap-3">
                              <Server className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                              <div>
                                <div className="font-medium">Local Ollama &amp; Embedding Model (<code className="font-mono">{embeddingModel}</code>)</div>
                                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  {ollamaBootStatus?.checking
                                    ? (ollamaBootStatus.message || 'Starting Ollama...')
                                    : `Binary: ${deps.ollama.installed ? 'Installed' : 'Missing'} · Service: ${deps.ollama.running ? 'Running' : 'Stopped'} · Model: ${deps.ollama.embeddingModelReady ? 'Downloaded' : 'Missing'}`}
                                </div>
                              </div>
                            </div>
                            <StatusPill ok={deps.ollama.running && deps.ollama.embeddingModelReady} okText="Ready" warnText="Setup Needed" />
                          </div>
                          <button
                            type="button"
                            onClick={() => setShowCustomOllama((v) => !v)}
                            className="text-[11px] underline"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            {showCustomOllama ? 'Hide custom Ollama URL' : 'Using a custom/remote Ollama URL?'}
                          </button>
                          {showCustomOllama && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <input
                                type="text"
                                value={ollamaUrl}
                                onChange={(e) => setOllamaUrl(e.target.value)}
                                placeholder="http://127.0.0.1:11434"
                                className="rounded-md border px-2.5 py-1.5 font-mono text-[11px]"
                                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                              />
                              <input
                                type="text"
                                value={embeddingModel}
                                onChange={(e) => setEmbeddingModel(e.target.value)}
                                placeholder="embeddinggemma"
                                className="rounded-md border px-2.5 py-1.5 font-mono text-[11px]"
                                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                              />
                            </div>
                          )}
                        </div>

                        <div className="rounded-xl border p-3.5 flex items-start justify-between gap-4" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                          <div className="flex items-start gap-3">
                            <Cpu className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                            <div>
                              <div className="font-medium">Local ONNX Cross-Encoder Reranker</div>
                              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                {deps.reranker.modelId} (~23 MB cached locally on CPU).
                              </div>
                            </div>
                          </div>
                          <StatusPill ok={deps.reranker.cached} okText="Cached" warnText="Not Cached" />
                        </div>

                        {needsSetupAction && onRunSetup && (
                          <div className="rounded-xl border p-3 flex items-center justify-between gap-3" style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}>
                            <div className="text-[11px]">
                              {setupProgress?.status === 'running'
                                ? `${setupProgress.message}${setupProgress.percent !== undefined ? ` (${setupProgress.percent}%)` : ''}`
                                : 'Install missing local Ollama, embedding model, and ONNX reranker.'}
                            </div>
                            <button
                              type="button"
                              disabled={installingDeps}
                              onClick={handleRunSetup}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-medium text-white shrink-0 disabled:opacity-50"
                              style={{ background: 'var(--accent)' }}
                            >
                              {installingDeps ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                              <span>Install / Fix Missing</span>
                            </button>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="rounded-xl border p-3.5 text-[11px]" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
                        Bundled runtime &amp; local RAG diagnostics are fully available in Desktop mode. Configure Ollama embeddings on Page 3.
                      </div>
                    )}

                    <div className="rounded-xl border p-3.5 flex items-start justify-between gap-4" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                      <div className="flex items-start gap-3">
                        <KeyRound className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                        <div>
                          <div className="font-medium">LLM Provider Readiness</div>
                          <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            {llmReady
                              ? `Active slots: ${largeProvider}:${largeModel} (large) · ${smallProvider}:${smallModel} (small)`
                              : 'Add at least one API key or select local Ollama/LM Studio in Providers & API Keys.'}
                          </div>
                        </div>
                      </div>
                      <button type="button" onClick={() => setActivePage('providers')}>
                        <StatusPill ok={llmReady} okText="Configured" warnText="Configure →" />
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* PAGE 2: PROVIDERS & API KEYS */}
              {activePage === 'providers' && (
                <div className="space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold">Providers &amp; API Keys (BYOK)</h3>
                    <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      Shared globally across your library. Stored encrypted in OS vault on Desktop (or `~/.quillbot/keys.json` / env vars on CLI). Keys stay write-only and masked.
                    </p>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5">
                    {providerList.map((p) => {
                      const st = statuses[p.id];
                      const isCleared = clearedProviders.includes(p.id);
                      const isConfigured = !isCleared && Boolean(st?.hasApiKey || p.isLocal);
                      const probe = probeStateMap[p.id];
                      const showPw = Boolean(showKeyMap[p.id]);
                      return (
                        <div key={p.id} className="rounded-xl border p-3 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: isConfigured ? 'var(--border-strong)' : 'var(--border)' }}>
                          <div className="flex items-center justify-between gap-2 flex-wrap">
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
                                <a href={p.consoleUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-[10px] underline opacity-75 hover:opacity-100">
                                  <span>Get key</span>
                                  <ExternalLink className="w-2.5 h-2.5" />
                                </a>
                              )}
                              <button
                                type="button"
                                disabled={probe?.loading}
                                onClick={() => handleProbeOne(p.id)}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                                style={{ borderColor: 'var(--border-strong)' }}
                              >
                                {probe?.loading && <Loader2 className="w-3 h-3 animate-spin" />}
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
                            {p.requiresApiKey || p.id === 'custom' ? (() => {
                              const hasSavedMask = Boolean(st?.hasApiKey && st?.maskedKey && !isCleared);
                              const typedVal = providerKeyInputs[p.id] || '';
                              const isReplacing = Boolean(editingKeyMap[p.id] || typedVal.length > 0 || !hasSavedMask);
                              const displayVal = isReplacing ? typedVal : st!.maskedKey;
                              return (
                                <div className="relative">
                                  <input
                                    type={isReplacing ? (showPw ? 'text' : 'password') : 'text'}
                                    readOnly={!isReplacing}
                                    autoComplete="off"
                                    value={displayVal}
                                    onFocus={() => {
                                      if (!isReplacing) {
                                        setEditingKeyMap((prev) => ({ ...prev, [p.id]: true }));
                                      }
                                    }}
                                    onBlur={() => {
                                      if (hasSavedMask && !typedVal) {
                                        setEditingKeyMap((prev) => ({ ...prev, [p.id]: false }));
                                      }
                                    }}
                                    onChange={(e) => {
                                      setEditingKeyMap((prev) => ({ ...prev, [p.id]: true }));
                                      setProviderKeyInputs((prev) => ({ ...prev, [p.id]: e.target.value }));
                                      setClearedProviders((prev) => prev.filter((x) => x !== p.id));
                                    }}
                                    placeholder={hasSavedMask ? 'Enter new key to replace…' : (p.keyPrefixHint || 'Enter API key')}
                                    title={hasSavedMask && !isReplacing ? 'Stored encrypted — click to enter a replacement key' : undefined}
                                    className={`w-full rounded-md border px-2.5 py-1.5 pr-7 font-mono text-[11px] outline-none focus:border-[var(--accent)] ${!isReplacing ? 'cursor-pointer tracking-wider' : ''}`}
                                    style={{
                                      background: 'var(--bg-input)',
                                      borderColor: 'var(--border)',
                                      color: !isReplacing ? 'var(--text-secondary)' : 'var(--text-primary)'
                                    }}
                                  />
                                  {isReplacing ? (
                                    <button
                                      type="button"
                                      onClick={() => setShowKeyMap((prev) => ({ ...prev, [p.id]: !prev[p.id] }))}
                                      title={showPw ? 'Hide key' : 'Show key'}
                                      className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5"
                                      style={{ color: 'var(--text-muted)' }}
                                    >
                                      {showPw ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                                    </button>
                                  ) : (
                                    <span
                                      title="Encrypted key saved — click input to replace"
                                      className="absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none"
                                      style={{ color: 'var(--success)' }}
                                    >
                                      <Lock className="w-3 h-3" />
                                    </span>
                                  )}
                                </div>
                              );
                            })() : (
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

              {/* PAGE 3: MODELS & EMBEDDINGS */}
              {activePage === 'models' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold">Models, Embeddings &amp; Pricing</h3>
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Catalog: {providersMeta?.catalog?.liveCount || 0} live + {providersMeta?.catalog?.bundledCount || 0} bundled models. Shared globally.
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={refreshingCatalog}
                      onClick={handleRefreshCatalog}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                      style={{ borderColor: 'var(--border-strong)' }}
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${refreshingCatalog ? 'animate-spin' : ''}`} />
                      <span>Refresh Catalog</span>
                    </button>
                  </div>

                  {/* Large Slot */}
                  <div className="rounded-xl border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <div className="font-semibold">Large Model Slot (Planning &amp; Prose Drafting)</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <ThemeSelect
                        value={largeProvider}
                        onChange={(v) => {
                          const nextP = v as ProviderId;
                          setLargeProvider(nextP);
                          const def = providerList.find((x) => x.id === nextP)?.defaultModels.large || '';
                          if (def) setLargeModel(def);
                        }}
                        options={providerList.map((p) => ({ value: p.id, label: p.label }))}
                        buttonClassName="py-1.5"
                      />
                      <input
                        list="cc-large-models"
                        value={largeModel}
                        onChange={(e) => setLargeModel(e.target.value)}
                        placeholder="e.g. claude-sonnet-4-20250514"
                        className="sm:col-span-2 rounded-md border px-2.5 py-1.5 font-mono"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                      />
                      <datalist id="cc-large-models">
                        {(modelsByProvider[largeProvider] || []).map((m) => (
                          <option key={m.id} value={m.id}>{m.id} ({fmtPricePer1M(m.inputPer1M)} / {fmtPricePer1M(m.outputPer1M)} per 1M)</option>
                        ))}
                      </datalist>
                    </div>
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <input type="number" step="0.001" min="0" value={customPriceIn} onChange={(e) => setCustomPriceIn(e.target.value)} placeholder="Manual override $/1M Input" className="rounded-md border px-2.5 py-1 text-[11px]" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      <input type="number" step="0.001" min="0" value={customPriceOut} onChange={(e) => setCustomPriceOut(e.target.value)} placeholder="Manual override $/1M Output" className="rounded-md border px-2.5 py-1 text-[11px]" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                    </div>
                  </div>

                  {/* Small Slot */}
                  <div className="rounded-xl border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <div className="font-semibold">Small / Fast Model Slot (Critic, Condense, Taste, Routing)</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <ThemeSelect
                        value={smallProvider}
                        onChange={(v) => {
                          const nextP = v as ProviderId;
                          setSmallProvider(nextP);
                          const def = providerList.find((x) => x.id === nextP)?.defaultModels.small || '';
                          if (def) setSmallModel(def);
                        }}
                        options={providerList.map((p) => ({ value: p.id, label: p.label }))}
                        buttonClassName="py-1.5"
                      />
                      <input
                        list="cc-small-models"
                        value={smallModel}
                        onChange={(e) => setSmallModel(e.target.value)}
                        placeholder="e.g. gemini-2.5-flash"
                        className="sm:col-span-2 rounded-md border px-2.5 py-1.5 font-mono"
                        style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                      />
                      <datalist id="cc-small-models">
                        {(modelsByProvider[smallProvider] || []).map((m) => (
                          <option key={m.id} value={m.id}>{m.id} ({fmtPricePer1M(m.inputPer1M)} / {fmtPricePer1M(m.outputPer1M)} per 1M)</option>
                        ))}
                      </datalist>
                    </div>
                  </div>

                  {/* Optional Fallback */}
                  <div className="rounded-xl border p-3.5 space-y-2" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <label className="flex items-center gap-2 cursor-pointer font-semibold">
                      <input type="checkbox" checked={fallbackEnabled} onChange={(e) => setFallbackEnabled(e.target.checked)} />
                      <span>Optional Backup Fallback Model (OFF by default)</span>
                    </label>
                    {fallbackEnabled && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1">
                        <ThemeSelect
                          value={fallbackProvider}
                          onChange={(v) => setFallbackProvider(v)}
                          placeholder="Select provider…"
                          options={[
                            { value: '', label: 'Select provider…' },
                            ...providerList.map((p) => ({ value: p.id, label: p.label }))
                          ]}
                          buttonClassName="py-1.5"
                        />
                        <input type="text" value={fallbackModel} onChange={(e) => setFallbackModel(e.target.value)} placeholder="Fallback model ID" className="sm:col-span-2 rounded-md border px-2.5 py-1.5 font-mono" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      </div>
                    )}
                  </div>

                  {/* Embeddings & Local RAG */}
                  <div className="rounded-xl border p-3.5 space-y-2.5" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
                    <div className="font-semibold">Local Embeddings &amp; Reranker (Independent of Chat LLM)</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="space-y-1">
                        <label className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Ollama Base URL</label>
                        <input type="text" value={ollamaUrl} onChange={(e) => setOllamaUrl(e.target.value)} className="w-full rounded-md border px-2.5 py-1.5 font-mono" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      </div>
                      <div className="space-y-1">
                        <label className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Ollama Embedding Model</label>
                        <input type="text" value={embeddingModel} onChange={(e) => setEmbeddingModel(e.target.value)} className="w-full rounded-md border px-2.5 py-1.5 font-mono" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      </div>
                    </div>
                    <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                      Cross-encoder reranker: <code className="font-mono">{cfg?.rag?.rerankerModel || deps?.reranker?.modelId || 'Xenova/ms-marco-MiniLM-L-6-v2'}</code>
                    </div>
                  </div>
                </div>
              )}

              {/* PAGE 4: BILLING & REQUEST LOGS */}
              {activePage === 'billing' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-3 flex-wrap">
                    <div>
                      <h3 className="text-sm font-semibold">Billing &amp; Request Logs</h3>
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Estimated costs from live catalog + OpenRouter exact `usage.cost`. Last 500 requests persisted per project.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {hasProject && (desktopState?.isDesktop || onFetchAllProjectsUsage) && (
                        <div className="inline-flex rounded-md border p-0.5" style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}>
                          <button type="button" onClick={() => setUsageScope('project')} className="px-2 py-1 rounded text-[10px] font-medium" style={{ background: usageScope === 'project' ? 'var(--accent)' : 'transparent', color: usageScope === 'project' ? '#fff' : 'var(--text-secondary)' }}>
                            Current Project
                          </button>
                          <button type="button" onClick={() => setUsageScope('all')} className="px-2 py-1 rounded text-[10px] font-medium" style={{ background: usageScope === 'all' ? 'var(--accent)' : 'transparent', color: usageScope === 'all' ? '#fff' : 'var(--text-secondary)' }}>
                            All Projects
                          </button>
                        </div>
                      )}
                      {hasProject && onResetSessionUsage && (
                        <button
                          type="button"
                          onClick={async () => {
                            const updated = await onResetSessionUsage();
                            setProjectUsage(updated);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[10px] hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border-strong)' }}
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Reset Session</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Summary Cards */}
                  <div className="grid grid-cols-3 gap-3">
                    {[
                      { label: 'Session', bucket: activeUsage?.session },
                      { label: `Today (${activeUsage?.todayKey || ''})`, bucket: activeUsage?.today },
                      { label: usageScope === 'all' ? 'All Projects Total' : 'Project Total', bucket: activeUsage?.totals }
                    ].map(({ label, bucket }) => (
                      <div key={label} className="rounded-xl border p-3 space-y-1" style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}>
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

                  {activeUsage?.budgetWarning && (
                    <div className="rounded-lg border px-3 py-2 flex items-center gap-2" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}>
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>Soft alert: {activeUsage.budgetWarning.scope} spend ({fmtUsd(activeUsage.budgetWarning.spentUsd)}) exceeded {fmtUsd(activeUsage.budgetWarning.thresholdUsd)}.</span>
                    </div>
                  )}

                  {/* Spend Alert Settings */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold">Soft Spend Alert Threshold (USD)</label>
                      <input type="number" step="0.01" min="0" value={budgetThreshold} onChange={(e) => setBudgetThreshold(e.target.value)} placeholder="e.g. 5.00 (blank = off)" className="w-full rounded-md border px-2.5 py-1.5" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-semibold">Alert Scope</label>
                      <ThemeSelect
                        value={budgetScope}
                        onChange={(v) => setBudgetScope(v as 'session' | 'daily' | 'project')}
                        options={[
                          { value: 'session', label: 'Current Session' },
                          { value: 'daily', label: 'Daily' },
                          { value: 'project', label: 'All-time Project' }
                        ]}
                        buttonClassName="py-1.5"
                      />
                    </div>
                  </div>

                  {/* Model Breakdown */}
                  {sortedModelRows.length > 0 && (
                    <div className="rounded-xl border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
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
                  )}

                  {/* Searchable / Filterable Request Logs */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="font-semibold flex items-center gap-1.5">
                        <span>Request Logs ({filteredLogs.length})</span>
                        {loadingUsage && <Loader2 className="w-3 h-3 animate-spin" style={{ color: 'var(--text-muted)' }} />}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button type="button" onClick={() => exportLogs('csv')} disabled={filteredLogs.length === 0} className="px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)] disabled:opacity-40" style={{ borderColor: 'var(--border-strong)' }}>Export CSV</button>
                        <button type="button" onClick={() => exportLogs('json')} disabled={filteredLogs.length === 0} className="px-2 py-1 rounded border text-[10px] hover:bg-[var(--bg-hover)] disabled:opacity-40" style={{ borderColor: 'var(--border-strong)' }}>Export JSON</button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <div className="relative">
                        <Search className="w-3 h-3 absolute left-2.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
                        <input
                          type="text"
                          value={logSearch}
                          onChange={(e) => setLogSearch(e.target.value)}
                          placeholder="Filter logs…"
                          className="w-full rounded-md border pl-7 pr-2.5 py-1.5 text-[11px]"
                          style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                        />
                      </div>
                      <ThemeSelect
                        value={logProviderFilter}
                        onChange={(v) => setLogProviderFilter(v)}
                        options={[
                          { value: 'all', label: 'All Providers' },
                          ...uniqueLogProviders.map((p) => ({ value: p, label: p }))
                        ]}
                        buttonClassName="py-1.5 text-[11px]"
                      />
                      <ThemeSelect
                        value={logWorkflowFilter}
                        onChange={(v) => setLogWorkflowFilter(v)}
                        options={[
                          { value: 'all', label: 'All Workflows' },
                          ...uniqueLogWorkflows.map((w) => ({ value: w, label: w }))
                        ]}
                        buttonClassName="py-1.5 text-[11px]"
                      />
                    </div>

                    <div className="rounded-xl border overflow-x-auto max-h-64 overflow-y-auto" style={{ borderColor: 'var(--border)' }}>
                      <table className="w-full text-[10px]">
                        <thead className="sticky top-0" style={{ background: 'var(--bg-elevated)' }}>
                          <tr className="text-left" style={{ color: 'var(--text-muted)' }}>
                            <th className="py-1.5 px-2 whitespace-nowrap">Time</th>
                            {usageScope === 'all' && <th className="py-1.5 px-2">Project</th>}
                            <th className="py-1.5 px-2">Provider:Model</th>
                            <th className="py-1.5 px-2">Workflow</th>
                            <th className="py-1.5 px-2 text-right whitespace-nowrap">In / Cache / Out</th>
                            <th className="py-1.5 px-2 text-right">Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredLogs.length === 0 ? (
                            <tr>
                              <td colSpan={usageScope === 'all' ? 6 : 5} className="py-6 text-center" style={{ color: 'var(--text-muted)' }}>
                                No matching requests logged yet.
                              </td>
                            </tr>
                          ) : (
                            filteredLogs.map((row, i) => (
                              <tr key={`${row.timestamp}-${i}`} className="border-t hover:bg-[var(--bg-hover)]" style={{ borderColor: 'var(--border)' }}>
                                <td className="py-1.5 px-2 whitespace-nowrap tabular-nums" style={{ color: 'var(--text-muted)' }}>{fmtTimestamp(row.timestamp)}</td>
                                {usageScope === 'all' && <td className="py-1.5 px-2 truncate max-w-[100px]">{row.projectName || '—'}</td>}
                                <td className="py-1.5 px-2 font-mono truncate max-w-[180px]" title={`${row.provider}:${row.model}`}>
                                  {row.provider}:{row.model}
                                  {row.usedFallback && <span className="ml-1 text-[9px] px-1 rounded bg-amber-500/20 text-amber-400">FB</span>}
                                </td>
                                <td className="py-1.5 px-2 font-mono truncate max-w-[120px]">{row.workflow}</td>
                                <td className="py-1.5 px-2 text-right tabular-nums whitespace-nowrap">
                                  {row.promptTokens}/{row.cachedInputTokens}/{row.completionTokens}
                                  {row.reasoningTokens > 0 && <span className="opacity-65"> (r:{row.reasoningTokens})</span>}
                                </td>
                                <td className="py-1.5 px-2 text-right tabular-nums font-medium whitespace-nowrap" title={`Source: ${row.costSource}`}>
                                  {row.costUsd === null ? '—' : fmtUsd(row.costUsd)}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* PAGE 5: PROJECT SETTINGS */}
              {activePage === 'project' && (
                hasProject ? (
                  <div className="space-y-4">
                    <div>
                      <h3 className="text-sm font-semibold">Project Settings</h3>
                      <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        Strictly per-project settings for <strong>{cfg?.projectTitle || 'this novel'}</strong>.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="font-semibold">Novel Title</label>
                        <input type="text" value={projectTitle} onChange={(e) => setProjectTitle(e.target.value)} className="w-full rounded-md border px-3 py-2" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      </div>
                      <div className="space-y-1">
                        <label className="font-semibold">Cooldown Seconds (Free Simulation)</label>
                        <input type="number" min={0} max={300} value={cooldownSeconds} onChange={(e) => setCooldownSeconds(Number(e.target.value))} className="w-full rounded-md border px-3 py-2" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="font-semibold">Writing Style &amp; Author Voice</label>
                        <button type="button" onClick={handleReEnhance} disabled={reEnhancing} className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)] disabled:opacity-50" style={{ borderColor: 'var(--border-strong)', color: 'var(--accent-hover)' }}>
                          {reEnhancing ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                          <span>Re-enhance Style Guide</span>
                        </button>
                      </div>
                      <textarea rows={3} value={writingStyle} onChange={(e) => setWritingStyle(e.target.value)} className="w-full rounded-md border px-3 py-2 resize-y" style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }} />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="font-semibold">Reasoning Effort</label>
                        <ThemeSelect
                          value={reasoningEffort}
                          onChange={(v) => setReasoningEffort(v as 'low' | 'medium' | 'high')}
                          options={[
                            { value: 'low', label: 'Low' },
                            { value: 'medium', label: 'Medium' },
                            { value: 'high', label: isRestrictedFree ? 'High (Disabled in Free Sim)' : 'High', disabled: isRestrictedFree }
                          ]}
                        />
                      </div>
                      <div className="space-y-1">
                        <label className="font-semibold">Default Prose Voice (/write)</label>
                        <ThemeSelect
                          value={proseVoice}
                          onChange={(v) => setProseVoice(v as 'literal' | 'natural' | 'literary')}
                          options={[
                            { value: 'natural', label: 'Natural (0.55 — Recommended)' },
                            { value: 'literal', label: 'Literal (0.30)' },
                            { value: 'literary', label: 'Literary (0.70)' }
                          ]}
                        />
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="font-semibold">Default Write Granularity</label>
                      <ThemeSelect
                        value={writeGranularity}
                        onChange={(v) => setWriteGranularity(v as 'full_beat' | 'step_by_step' | 'skeleton_first')}
                        options={[
                          { value: 'full_beat', label: 'Full Beat (default)' },
                          { value: 'step_by_step', label: 'Step-by-Step' },
                          { value: 'skeleton_first', label: 'Skeleton First' }
                        ]}
                      />
                    </div>

                    <div className="grid grid-cols-2 gap-2.5 pt-1">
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
                ) : (
                  <div className="h-full flex flex-col items-center justify-center text-center gap-3 py-12" style={{ color: 'var(--text-muted)' }}>
                    <FolderOpen className="w-8 h-8 opacity-50" />
                    <div>
                      <div className="text-sm font-medium text-[var(--text-primary)]">No project open</div>
                      <p className="text-xs mt-1 max-w-sm">
                        Open a novel from the Workspace Library Hub to edit project-level title, writing style, prose voice, critics, and taste learning settings.
                      </p>
                    </div>
                  </div>
                )
              )}
            </div>

            {/* Footer */}
            <div className="px-5 py-3 border-t flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}>
              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                {mode === 'first-run' ? 'Configure your system and API keys, then continue to your Workspace Library.' : 'Unsaved changes apply when you click Save Settings.'}
              </div>
              <div className="flex items-center gap-2">
                {mode === 'first-run' && onCompleteFirstRun ? (
                  <button
                    type="button"
                    onClick={() => onCompleteFirstRun(!(deps?.ollama?.running && deps?.ollama?.embeddingModelReady))}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[11px] font-medium text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Continue to Workspace Library</span>
                  </button>
                ) : onClose ? (
                  <button type="button" onClick={onClose} className="px-3.5 py-1.5 rounded-lg border text-[11px] hover:bg-[var(--bg-hover)]" style={{ borderColor: 'var(--border-strong)' }}>
                    Close
                  </button>
                ) : null}
                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-[11px] font-medium text-white disabled:opacity-50"
                  style={{ background: 'var(--accent)' }}
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save Settings</span>
                </button>
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
