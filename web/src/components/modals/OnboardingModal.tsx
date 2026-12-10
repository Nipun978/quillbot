import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Sparkles,
  X
} from 'lucide-react';
import type { BootstrapState } from '../../types/ide';

interface OnboardingModalProps {
  bootstrap: BootstrapState;
  onClose: () => void;
  onFetchApiKey: () => Promise<{ groqApiKey: string }>;
  onProbeKey: (apiKey: string, model?: string) => Promise<{
    valid: boolean;
    tier?: string;
    limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
    remaining?: { tpm: number; rpd: number };
    error?: string;
  }>;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<BootstrapState>;
  onLaunchInit: () => void;
}

const CREATIVITY_OPTIONS = [
  { value: 'off', label: 'Off (0.1) — Strict / Literal execution, zero extrapolation' },
  { value: 'low', label: 'Low (0.3) — Guided fidelity, minimal sensory embellishment' },
  { value: 'balanced', label: 'Balanced (0.5) — Recommended: Grounded sensory textures & depth' },
  { value: 'expressive', label: 'Expressive (0.7) — Rich atmospheric cadence & sensory detail' },
  { value: 'highly expressive', label: 'Highly Expressive (0.9) — Maximum lyrical atmosphere' }
];

export function OnboardingModal({
  bootstrap,
  onClose,
  onFetchApiKey,
  onProbeKey,
  onSaveConfig,
  onLaunchInit
}: OnboardingModalProps) {
  const cfg = bootstrap.config;
  const [groqApiKey, setGroqApiKey] = useState('');
  const initialKeyRef = useRef('');
  const [showKey, setShowKey] = useState(true);
  const [projectTitle, setProjectTitle] = useState(cfg.projectTitle || 'Untitled Novel');
  const [writingStyle, setWritingStyle] = useState(
    cfg.writingStyle || 'Character-driven literary fiction with vivid sensory detail'
  );
  const [autoEnhanceStyle, setAutoEnhanceStyle] = useState(!cfg.enhancedWritingStyle);
  const [reasoningEffort, setReasoningEffort] = useState<'low' | 'medium' | 'high'>(
    cfg.generation?.defaultReasoningEffort || 'medium'
  );
  const [planningCreativity, setPlanningCreativity] = useState(
    cfg.generation?.planningCreativity || cfg.defaultPlanningCreativity || 'balanced'
  );
  const [ollamaUrl, setOllamaUrl] = useState(cfg.ollama?.baseUrl || 'http://127.0.0.1:11434');
  const [embeddingModel, setEmbeddingModel] = useState(
    cfg.ollama?.embeddingModel || 'embeddinggemma'
  );
  const [launchInitAfterSave, setLaunchInitAfterSave] = useState(!bootstrap.hasStoryBible);

  const [detectedTier, setDetectedTier] = useState<string>(cfg.apiTier || 'free');
  const [probeState, setProbeState] = useState<{
    status: 'idle' | 'probing' | 'ok' | 'error';
    message?: string;
  }>({ status: 'idle' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isPaid = detectedTier === 'paid' || detectedTier === 'developer';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    let active = true;
    onFetchApiKey()
      .then((res) => {
        if (!active) return;
        const key = res?.groqApiKey || '';
        initialKeyRef.current = key;
        if (key) setGroqApiKey(key);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [onFetchApiKey]);

  const handleProbe = async () => {
    const keyToProbe = groqApiKey.trim();
    if (!keyToProbe && !cfg.hasGroqApiKey) {
      setProbeState({ status: 'error', message: 'Enter a Groq API key first.' });
      return;
    }
    setProbeState({ status: 'probing', message: 'Verifying key and rate-limit tier with Groq...' });
    setError(null);
    try {
      const result = await onProbeKey(keyToProbe, cfg.models?.small);
      if (result.valid) {
        const tier = result.tier === 'developer' ? 'paid' : result.tier || 'free';
        setDetectedTier(tier);
        if (tier !== 'paid' && reasoningEffort === 'high') {
          setReasoningEffort('medium');
        }
        setProbeState({
          status: 'ok',
          message: `Verified (${tier.toUpperCase()} tier${result.limits?.tpm ? `, ${result.limits.tpm.toLocaleString()} TPM` : ''})`
        });
      } else {
        setProbeState({ status: 'error', message: result.error || 'Groq rejected this API key.' });
      }
    } catch (err: any) {
      setProbeState({ status: 'error', message: err?.message || 'Failed to reach Groq API.' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groqApiKey.trim() && !cfg.hasGroqApiKey) {
      setError('A Groq API key is required to run Quillbot workflows.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {
        projectTitle: projectTitle.trim() || 'Untitled Novel',
        writingStyle: writingStyle.trim(),
        autoEnhanceStyle,
        models: cfg.models,
        ollama: {
          baseUrl: ollamaUrl.trim() || 'http://127.0.0.1:11434',
          embeddingModel: embeddingModel.trim() || 'embeddinggemma',
          embeddingDimensions: cfg.ollama?.embeddingDimensions || 768
        },
        generation: {
          defaultReasoningEffort: isPaid ? reasoningEffort : reasoningEffort === 'high' ? 'medium' : reasoningEffort,
          defaultPlanningCreativity: planningCreativity,
          planningCreativity,
          enableContinuityCritic: cfg.generation?.enableContinuityCritic ?? true
        }
      };
      if (groqApiKey.trim()) {
        payload.groqApiKey = groqApiKey.trim();
        if (groqApiKey.trim() !== initialKeyRef.current) {
          payload.reprobe = true;
        }
      }
      await onSaveConfig(payload);
      onClose();
      if (launchInitAfterSave) {
        onLaunchInit();
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to save workspace configuration.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div
        className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="w-8 h-8 rounded-lg flex items-center justify-center"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              <BookOpen className="w-4 h-4" />
            </span>
            <div>
              <h2 className="text-sm font-semibold">
                {bootstrap.initialized ? 'Complete Story Bible Setup' : 'Initialize Quillbot Workspace'}
              </h2>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Workspace: <code className="text-[11px]">{bootstrap.cwd}</code>
              </p>
            </div>
          </div>
          {bootstrap.initialized && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
              aria-label="Close setup modal"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {!bootstrap.hasStoryBible && (
            <div
              className="rounded-lg border px-3.5 py-2.5 flex items-start gap-2.5"
              style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)' }}
            >
              <Sparkles className="w-4 h-4 shrink-0 mt-0.5" style={{ color: 'var(--accent-hover)' }} />
              <div className="leading-relaxed">
                {bootstrap.initialized
                  ? 'Your workspace config is present, but story-bible/ has no canon documents yet. Confirm your settings below and launch /init to generate characters, world rules, and plot beats.'
                  : 'Welcome to Quillbot IDE. Configure your Groq API key, novel title, writing style, and local Ollama embedder to initialize .quillbot/ and launch the Story Bible wizard.'}
              </div>
            </div>
          )}

          {error && (
            <div
              className="rounded-lg border px-3 py-2 flex items-center gap-2"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}
            >
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Groq API Key */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="font-semibold">Groq API Key</label>
              <span
                className="text-[10px] px-2 py-0.5 rounded font-medium uppercase"
                style={{
                  background: isPaid ? 'rgba(34,197,94,0.15)' : 'var(--bg-elevated)',
                  color: isPaid ? 'var(--success)' : 'var(--text-secondary)'
                }}
              >
                Tier: {detectedTier}
              </span>
            </div>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  type={showKey ? 'text' : 'password'}
                  value={groqApiKey}
                  onChange={(e) => setGroqApiKey(e.target.value)}
                  placeholder="gsk_..."
                  className="w-full rounded-md border px-3 py-2 pr-8 outline-none focus:border-[var(--accent)] font-mono"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1"
                  style={{ color: 'var(--text-muted)' }}
                  title={showKey ? 'Hide key' : 'Show key'}
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <button
                type="button"
                onClick={handleProbe}
                disabled={probeState.status === 'probing'}
                className="px-3 py-2 rounded-md border font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-elevated)' }}
              >
                {probeState.status === 'probing' ? 'Testing...' : 'Verify Key'}
              </button>
            </div>
            {probeState.status !== 'idle' && (
              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{
                  color:
                    probeState.status === 'ok'
                      ? 'var(--success)'
                      : probeState.status === 'error'
                        ? 'var(--danger)'
                        : 'var(--text-muted)'
                }}
              >
                {probeState.status === 'probing' && <Loader2 className="w-3 h-3 animate-spin" />}
                {probeState.status === 'ok' && <CheckCircle2 className="w-3 h-3" />}
                {probeState.status === 'error' && <AlertCircle className="w-3 h-3" />}
                <span>{probeState.message}</span>
              </div>
            )}
          </div>

          {/* Project Title & Style */}
          <div className="grid grid-cols-1 gap-3">
            <div className="space-y-1">
              <label className="font-semibold">Novel / Project Title</label>
              <input
                type="text"
                value={projectTitle}
                onChange={(e) => setProjectTitle(e.target.value)}
                required
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
            </div>

            <div className="space-y-1">
              <label className="font-semibold">Writing Style & Author Voice</label>
              <textarea
                rows={3}
                value={writingStyle}
                onChange={(e) => setWritingStyle(e.target.value)}
                placeholder="e.g., Dark atmospheric noir, close third-person limited POV, punchy dialogue..."
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)] resize-y"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
              <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoEnhanceStyle}
                  onChange={(e) => setAutoEnhanceStyle(e.target.checked)}
                />
                <span style={{ color: 'var(--text-secondary)' }}>
                  Generate expanded AI Style Guide in <code>instructions.md</code> on save
                </span>
              </label>
            </div>
          </div>

          {/* Generation & Reasoning */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold">Planning Creativity</label>
              <select
                value={planningCreativity}
                onChange={(e) => setPlanningCreativity(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              >
                {CREATIVITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="font-semibold">Reasoning Effort</label>
              <select
                value={reasoningEffort}
                onChange={(e) => setReasoningEffort(e.target.value as 'low' | 'medium' | 'high')}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              >
                <option value="low">Low (faster, concise thoughts)</option>
                <option value="medium">Medium (balanced continuity)</option>
                <option value="high" disabled={!isPaid}>
                  High {isPaid ? '(deep paid-tier reasoning)' : '(Paid tier only)'}
                </option>
              </select>
            </div>
          </div>

          {/* Ollama */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold flex items-center justify-between">
                <span>Ollama Base URL</span>
                <span
                  className="text-[10px] font-normal"
                  style={{ color: bootstrap.ollama?.status?.ok ? 'var(--success)' : 'var(--warn)' }}
                >
                  {bootstrap.ollama?.status?.ok ? 'Connected' : 'Check Ollama'}
                </span>
              </label>
              <input
                type="text"
                value={ollamaUrl}
                onChange={(e) => setOllamaUrl(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
            </div>

            <div className="space-y-1">
              <label className="font-semibold">Ollama Embedding Model</label>
              <input
                type="text"
                value={embeddingModel}
                onChange={(e) => setEmbeddingModel(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
            </div>
          </div>

          <label
            className="flex items-center gap-2 rounded-lg border px-3 py-2.5 cursor-pointer select-none"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <input
              type="checkbox"
              checked={launchInitAfterSave}
              onChange={(e) => setLaunchInitAfterSave(e.target.checked)}
            />
            <span className="font-medium">
              Start interactive <code>/init</code> Story Bible Interview right after saving
            </span>
          </label>

          <div
            className="pt-3 border-t flex items-center justify-end gap-2"
            style={{ borderColor: 'var(--border)' }}
          >
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-md border font-medium hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              Explore Workspace First
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-md font-semibold flex items-center gap-1.5 disabled:opacity-60"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{launchInitAfterSave ? 'Save & Launch /init' : 'Save Configuration'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
