import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  Server,
  Sparkles
} from 'lucide-react';
import quillbotIcon from '../../assets/quillbot-icon.png';
import quillbotIconLight from '../../assets/quillbot-icon-light.png';
import type {
  DependencyCheckStatus,
  DesktopSetupProgress,
  DesktopState
} from '../../types/ide';

interface DependencySetupViewProps {
  desktopState: DesktopState;
  setupProgress: DesktopSetupProgress | null;
  ollamaBootStatus?: { ok: boolean; checking: boolean; phase?: string; message?: string } | null;
  isRevisit?: boolean;
  onRefreshDependencies: (opts?: {
    probeGroq?: boolean;
    ollamaUrl?: string;
    embeddingModel?: string;
  }) => Promise<DependencyCheckStatus>;
  onProbeGroqKey: (apiKey: string, save?: boolean) => Promise<{
    valid: boolean;
    tier?: string;
    limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
    error?: string;
  }>;
  onRunSetup: (payload: {
    installOllama?: boolean;
    pullModel?: boolean;
    warmReranker?: boolean;
    ollamaUrl?: string;
    embeddingModel?: string;
    groqApiKey?: string;
    skipOllama?: boolean;
  }) => Promise<{ ok: boolean; ready: boolean; state: DesktopState }>;
  onContinue: (skippedOllama: boolean) => Promise<void>;
  onCancelRevisit?: () => void;
}

function StatusBadge({ ok, warnText, okText = 'Ready' }: { ok: boolean; warnText: string; okText?: string }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-[11px] font-medium px-2 py-0.5 rounded-full border"
      style={{
        background: ok ? 'rgba(34, 197, 94, 0.12)' : 'rgba(245, 158, 11, 0.12)',
        borderColor: ok ? 'rgba(34, 197, 94, 0.35)' : 'rgba(245, 158, 11, 0.35)',
        color: ok ? '#4ade80' : '#fbbf24'
      }}
    >
      {ok ? <CheckCircle2 className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
      {ok ? okText : warnText}
    </span>
  );
}

export function DependencySetupView({
  desktopState,
  setupProgress,
  ollamaBootStatus = null,
  isRevisit = false,
  onRefreshDependencies,
  onProbeGroqKey,
  onRunSetup,
  onContinue,
  onCancelRevisit
}: DependencySetupViewProps) {
  const [deps, setDeps] = useState<DependencyCheckStatus>(desktopState.dependencyStatus);
  const [groqApiKey, setGroqApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [ollamaUrl, setOllamaUrl] = useState(desktopState.ollama?.baseUrl || 'http://127.0.0.1:11434');
  const [embeddingModel, setEmbeddingModel] = useState(
    desktopState.ollama?.embeddingModel || 'embeddinggemma'
  );
  const [showAdvancedOllama, setShowAdvancedOllama] = useState(false);

  const [checking, setChecking] = useState(false);
  const [probingKey, setProbingKey] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [keyStatus, setKeyStatus] = useState<{ ok: boolean; text: string } | null>(
    desktopState.hasGroqApiKey
      ? {
          ok: true,
          text: `Saved key detected (${desktopState.groqApiKeyMasked}, ${String(desktopState.apiTier || 'free').toUpperCase()} tier)`
        }
      : null
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setDeps(desktopState.dependencyStatus);
  }, [desktopState.dependencyStatus]);

  const handleRecheck = async () => {
    setChecking(true);
    setError(null);
    try {
      const next = await onRefreshDependencies({ ollamaUrl, embeddingModel });
      setDeps(next);
    } catch (err: any) {
      setError(err?.message || 'Failed to check system dependencies.');
    } finally {
      setChecking(false);
    }
  };

  const handleVerifyKey = async () => {
    const clean = groqApiKey.trim();
    if (!clean) {
      setKeyStatus({ ok: false, text: 'Paste your Groq API key first.' });
      return;
    }
    setProbingKey(true);
    setError(null);
    try {
      const res = await onProbeGroqKey(clean, true);
      if (res.valid) {
        const tier = res.tier === 'developer' ? 'paid' : res.tier || 'free';
        setKeyStatus({
          ok: true,
          text: `Verified (${tier.toUpperCase()} tier${res.limits?.tpm ? ` · ${res.limits.tpm.toLocaleString()} TPM` : ''})`
        });
        const nextDeps = await onRefreshDependencies({ ollamaUrl, embeddingModel });
        setDeps(nextDeps);
      } else {
        setKeyStatus({ ok: false, text: res.error || 'Groq rejected this API key.' });
      }
    } catch (err: any) {
      setKeyStatus({ ok: false, text: err?.message || 'Failed to reach Groq API.' });
    } finally {
      setProbingKey(false);
    }
  };

  const needsOllamaInstall = deps.ollama.isLocal && !deps.ollama.running;
  const needsModelPull = !deps.ollama.embeddingModelReady;
  const needsReranker = !deps.reranker.cached;
  const hasKey = keyStatus !== null ? Boolean(keyStatus.ok) : deps.groq.configured;
  const canAutoConfigure = needsOllamaInstall || needsModelPull || needsReranker || (!deps.groq.configured && Boolean(groqApiKey.trim()));
  const allHealthy = deps.runtime.ok && deps.ollama.running && deps.ollama.embeddingModelReady && deps.reranker.cached && hasKey;

  const handleInstallAll = async () => {
    setInstalling(true);
    setError(null);
    try {
      const res = await onRunSetup({
        installOllama: needsOllamaInstall,
        pullModel: needsOllamaInstall || needsModelPull,
        warmReranker: needsReranker,
        ollamaUrl: ollamaUrl.trim() || 'http://127.0.0.1:11434',
        embeddingModel: embeddingModel.trim() || 'embeddinggemma',
        groqApiKey: groqApiKey.trim() || undefined,
        skipOllama: false
      });
      setDeps(res.state.dependencyStatus);
      if (res.ready && !isRevisit) {
        await onContinue(false);
      }
    } catch (err: any) {
      setError(err?.message || 'Dependency installation failed.');
    } finally {
      setInstalling(false);
    }
  };

  const openGroqConsole = () => {
    if (window.quillbotDesktop?.openExternal) {
      window.quillbotDesktop.openExternal('https://console.groq.com/keys');
    } else {
      window.open('https://console.groq.com/keys', '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div
      className="h-screen w-screen overflow-y-auto flex items-center justify-center p-6"
      style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
    >
      <div
        className="w-full max-w-3xl rounded-2xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div
          className="px-6 py-5 border-b flex items-center justify-between gap-4"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-3">
            <img
              src={document.documentElement.classList.contains('dark') || (document.documentElement.dataset.theme || '').includes('dark') ? quillbotIcon : quillbotIconLight}
              alt="Quillbot Studio"
              className="w-10 h-10 rounded-xl shadow-sm object-cover shrink-0"
            />
            <div>
              <h1 className="text-lg font-semibold tracking-tight">Quillbot Studio — System Setup</h1>
              <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Verify and install local AI dependencies before creating your Workspace Library.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRecheck}
            disabled={checking || installing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
            Re-check
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4">
          {/* 1. Bundled Runtime & LanceDB */}
          <div
            className="rounded-xl border p-4 flex items-start justify-between gap-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-start gap-3">
              <Database className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
              <div>
                <div className="text-sm font-medium">Bundled Runtime & Local LanceDB Vector Store</div>
                <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Node {deps.runtime.nodeVersion} and native LanceDB engine packaged inside Quillbot Studio.
                </p>
                {deps.runtime.error && (
                  <p className="text-xs mt-1 text-red-400">{deps.runtime.error}</p>
                )}
              </div>
            </div>
            <StatusBadge ok={deps.runtime.ok} warnText="Error" okText="Bundled" />
          </div>

          {/* 2. Ollama + Embedding Model */}
          <div
            className="rounded-xl border p-4 space-y-3"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <Server className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                <div>
                  <div className="text-sm font-medium">
                    Local Ollama & Embedding Model (<code className="font-mono">{embeddingModel}</code>)
                  </div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    Powers 100% local Hybrid RAG indexing of your Story Bible, chapters, and notes.
                  </p>
                  <div className="flex flex-wrap items-center gap-3 mt-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    <span>
                      Binary: {deps.ollama.installed ? 'Installed' : 'Not installed'}
                    </span>
                    <span>·</span>
                    <span>
                      Service: {ollamaBootStatus?.checking ? 'Starting…' : deps.ollama.running ? 'Running' : 'Offline'}
                    </span>
                    <span>·</span>
                    <span>
                      Model ({embeddingModel}): {deps.ollama.embeddingModelReady ? 'Downloaded' : 'Missing'}
                    </span>
                  </div>
                </div>
              </div>
              <StatusBadge
                ok={deps.ollama.running && deps.ollama.embeddingModelReady}
                warnText={!deps.ollama.installed ? 'Needs Install' : !deps.ollama.running ? 'Offline' : 'Needs Model'}
              />
            </div>

            <button
              type="button"
              onClick={() => setShowAdvancedOllama((v) => !v)}
              className="text-[11px] underline underline-offset-2"
              style={{ color: 'var(--text-muted)' }}
            >
              {showAdvancedOllama ? 'Hide custom Ollama endpoint' : 'Using a custom/remote Ollama URL?'}
            </button>

            {showAdvancedOllama && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <label className="block space-y-1">
                  <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>Ollama Base URL</span>
                  <input
                    type="text"
                    value={ollamaUrl}
                    onChange={(e) => setOllamaUrl(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border text-xs bg-transparent outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>Embedding Model</span>
                  <input
                    type="text"
                    value={embeddingModel}
                    onChange={(e) => setEmbeddingModel(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg border text-xs bg-transparent outline-none"
                    style={{ borderColor: 'var(--border-strong)' }}
                  />
                </label>
              </div>
            )}
          </div>

          {/* 3. Local ONNX Cross-Encoder Reranker */}
          <div
            className="rounded-xl border p-4 flex items-start justify-between gap-4"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-start gap-3">
              <Cpu className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
              <div>
                <div className="text-sm font-medium">Local ONNX Cross-Encoder Reranker</div>
                <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  Caches <code className="font-mono">{deps.reranker.modelId}</code> (~23 MB) locally on CPU for accurate story retrieval.
                </p>
              </div>
            </div>
            <StatusBadge ok={deps.reranker.cached} warnText="Will Download" okText="Cached" />
          </div>

          {/* 4. Groq API Key */}
          <div
            className="rounded-xl border p-4 space-y-3"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <KeyRound className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                <div>
                  <div className="text-sm font-medium">Groq API Key (Free or Paid Tier)</div>
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    Stored encrypted in your OS credential store and shared across projects in your library.
                  </p>
                </div>
              </div>
              <StatusBadge ok={hasKey} warnText="Required" okText="Configured" />
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={groqApiKey}
                  onChange={(e) => setGroqApiKey(e.target.value)}
                  placeholder={desktopState.hasGroqApiKey ? `Saved (${desktopState.groqApiKeyMasked}) — enter new key to replace` : 'gsk_...'}
                  className="w-full pl-3 pr-9 py-2 rounded-lg border text-xs font-mono bg-transparent outline-none"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 opacity-70 hover:opacity-100"
                  title={showKey ? 'Hide key' : 'Show key'}
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>

              <button
                type="button"
                onClick={handleVerifyKey}
                disabled={probingKey || installing}
                className="px-3.5 py-2 rounded-lg text-xs font-medium border transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50 shrink-0"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                {probingKey ? 'Verifying…' : 'Verify & Save Key'}
              </button>

              <button
                type="button"
                onClick={openGroqConsole}
                className="inline-flex items-center gap-1 px-3 py-2 rounded-lg text-xs border transition-colors hover:bg-[var(--bg-hover)] shrink-0"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Get Key <ExternalLink className="w-3 h-3" />
              </button>
            </div>

            {keyStatus && (
              <p className={`text-xs ${keyStatus.ok ? 'text-emerald-400' : 'text-amber-400'}`}>
                {keyStatus.text}
              </p>
            )}
          </div>

          {/* Live Install Progress */}
          {installing && (
            <div
              className="rounded-xl border p-4 space-y-2"
              style={{ background: 'var(--bg-app)', borderColor: 'var(--accent)' }}
            >
              <div className="flex items-center justify-between text-xs">
                <span className="flex items-center gap-2 font-medium">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: 'var(--accent-hover)' }} />
                  {setupProgress?.message || 'Configuring system dependencies...'}
                </span>
                {typeof setupProgress?.percent === 'number' && (
                  <span className="font-mono">{setupProgress.percent}%</span>
                )}
              </div>
              <div className="w-full h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--bg-hover)' }}>
                <div
                  className="h-full transition-all duration-300"
                  style={{
                    width: `${typeof setupProgress?.percent === 'number' ? setupProgress.percent : 35}%`,
                    background: 'var(--accent)'
                  }}
                />
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300">
              {error}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div
          className="px-6 py-4 border-t flex flex-wrap items-center justify-between gap-3"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
        >
          <div className="flex items-center gap-2">
            {isRevisit && onCancelRevisit && (
              <button
                type="button"
                onClick={onCancelRevisit}
                disabled={installing}
                className="px-3.5 py-2 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                Back to Library
              </button>
            )}
            {hasKey && !allHealthy && !installing && (
              <button
                type="button"
                onClick={() => onContinue(true)}
                className="px-3 py-2 rounded-lg text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                Skip Ollama for now
              </button>
            )}
          </div>

          <div className="flex items-center gap-2.5 ml-auto">
            {canAutoConfigure && (
              <button
                type="button"
                onClick={handleInstallAll}
                disabled={installing || (!hasKey && !groqApiKey.trim())}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold transition-opacity disabled:opacity-50"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                {installing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                {installing ? 'Installing Dependencies…' : 'Install & Configure Missing Dependencies'}
              </button>
            )}

            {allHealthy && (
              <button
                type="button"
                onClick={() => onContinue(false)}
                disabled={installing}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <Sparkles className="w-3.5 h-3.5" />
                {isRevisit ? 'Return to Workspace Library' : 'Continue to Workspace Library'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
