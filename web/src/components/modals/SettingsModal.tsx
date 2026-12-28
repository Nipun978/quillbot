import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Sliders,
  Sparkles,
  X
} from 'lucide-react';
import type { BootstrapState } from '../../types/ide';

interface SettingsModalProps {
  bootstrap: BootstrapState;
  autosaveEnabled?: boolean;
  onToggleAutosave?: () => void;
  onClose: () => void;
  onFetchApiKey: () => Promise<{ groqApiKey: string }>;
  onProbeKey: (apiKey: string, model?: string) => Promise<{
    valid: boolean;
    tier?: string;
    limits?: { tpm: number; rpd: number; rpm: number; tpd: number };
    error?: string;
  }>;
  onSaveConfig: (payload: Record<string, unknown>) => Promise<BootstrapState>;
}

const SMALL_MODEL_SUGGESTIONS = ['openai/gpt-oss-20b', 'llama-3.1-8b-instant'];
const LARGE_MODEL_SUGGESTIONS = ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'];

export function SettingsModal({
  bootstrap,
  autosaveEnabled = false,
  onToggleAutosave,
  onClose,
  onFetchApiKey,
  onProbeKey,
  onSaveConfig
}: SettingsModalProps) {
  const cfg = bootstrap.config;
  const [groqApiKey, setGroqApiKey] = useState('');
  const initialKeyRef = useRef('');
  const [showKey, setShowKey] = useState(false);
  const [detectedTier, setDetectedTier] = useState<string>(cfg.apiTier || 'free');
  const [projectTitle, setProjectTitle] = useState(cfg.projectTitle || 'Untitled Novel');
  const [writingStyle, setWritingStyle] = useState(cfg.writingStyle || '');
  const [smallModel, setSmallModel] = useState(cfg.models?.small || 'openai/gpt-oss-20b');
  const [largeModel, setLargeModel] = useState(cfg.models?.large || 'openai/gpt-oss-120b');
  const [ollamaUrl, setOllamaUrl] = useState(cfg.ollama?.baseUrl || 'http://127.0.0.1:11434');
  const [embeddingModel, setEmbeddingModel] = useState(
    cfg.ollama?.embeddingModel || 'embeddinggemma'
  );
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
  const [enableTasteLearning, setEnableTasteLearning] = useState(
    cfg.generation?.enableTasteLearning ?? true
  );
  const [cooldownSeconds, setCooldownSeconds] = useState<number>(cfg.cooldownSeconds ?? 45);
  const [probeMsg, setProbeMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [reEnhancing, setReEnhancing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const isPaid = detectedTier === 'paid' || detectedTier === 'developer';

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    // Do not pre-fill plaintext API keys from the server; user enters a new key only to replace.
    void onFetchApiKey;
  }, [onFetchApiKey]);

  const handleProbe = async () => {
    if (!groqApiKey.trim() && !cfg.hasGroqApiKey) {
      setProbeMsg({ ok: false, text: 'Enter a Groq API key above to verify it.' });
      return;
    }
    try {
      const res = await onProbeKey(groqApiKey.trim(), smallModel.trim());
      if (res.valid) {
        const tier = res.tier === 'developer' ? 'paid' : res.tier || 'free';
        setDetectedTier(tier);
        if (tier !== 'paid' && reasoningEffort === 'high') setReasoningEffort('medium');
        setCooldownSeconds(tier === 'paid' ? 0 : 45);
        setProbeMsg({ ok: true, text: `Valid key (${tier.toUpperCase()} tier)` });
      } else {
        setProbeMsg({ ok: false, text: res.error || 'Invalid key' });
      }
    } catch (err: any) {
      setProbeMsg({ ok: false, text: err?.message || 'Probe failed' });
    }
  };

  const buildPayload = (reEnhanceStyle = false): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      projectTitle: projectTitle.trim() || 'Untitled Novel',
      writingStyle: writingStyle.trim(),
      reEnhanceStyle,
      apiTier: detectedTier,
      cooldownSeconds: Math.max(0, Number(cooldownSeconds) || 0),
      models: {
        small: smallModel.trim() || 'openai/gpt-oss-20b',
        large: largeModel.trim() || 'openai/gpt-oss-120b'
      },
      ollama: {
        baseUrl: ollamaUrl.trim() || 'http://127.0.0.1:11434',
        embeddingModel: embeddingModel.trim() || 'embeddinggemma',
        embeddingDimensions: cfg.ollama?.embeddingDimensions || 768
      },
      generation: {
        planningCreativity: 'balanced',
        defaultPlanningCreativity: 'balanced',
        defaultReasoningEffort: isPaid ? reasoningEffort : reasoningEffort === 'high' ? 'medium' : reasoningEffort,
        enableContinuityCritic: enableCritic,
        enablePlanCritic,
        defaultWriteGranularity: writeGranularity,
        defaultProseVoice: proseVoice,
        enableTasteLearning
      }
    };
    if (groqApiKey.trim()) {
      payload.groqApiKey = groqApiKey.trim();
      if (groqApiKey.trim() !== initialKeyRef.current) {
        payload.reprobe = true;
      }
    }
    return payload;
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      await onSaveConfig(buildPayload(false));
      setSavedNotice('Settings saved and instructions.md synchronized.');
      setTimeout(() => onClose(), 350);
    } catch (err: any) {
      setError(err?.message || 'Failed to update configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleReEnhance = async () => {
    setReEnhancing(true);
    setError(null);
    setSavedNotice(null);
    try {
      await onSaveConfig(buildPayload(true));
      setSavedNotice('AI Style Guide regenerated in instructions.md.');
    } catch (err: any) {
      setError(err?.message || 'Style enhancement failed.');
    } finally {
      setReEnhancing(false);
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
          <div className="flex items-center gap-2">
            <Sliders className="w-4 h-4" style={{ color: 'var(--accent-hover)' }} />
            <h2 className="text-sm font-semibold">Workspace Settings (/config)</h2>
            <span
              className="text-[10px] px-2 py-0.5 rounded font-medium uppercase"
              style={{
                background: isPaid ? 'rgba(34,197,94,0.15)' : 'var(--bg-panel)',
                color: isPaid ? 'var(--success)' : 'var(--text-secondary)'
              }}
            >
              {detectedTier} tier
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

        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {error && (
            <div
              className="rounded-lg border px-3 py-2 flex items-center gap-2"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}
            >
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {savedNotice && (
            <div
              className="rounded-lg border px-3 py-2 flex items-center gap-2"
              style={{ borderColor: 'var(--success)', color: 'var(--success)', background: 'rgba(34,197,94,0.1)' }}
            >
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{savedNotice}</span>
            </div>
          )}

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
              <label className="font-semibold">Cooldown Seconds (Free Tier)</label>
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
            <label htmlFor="settings-groq-api-key" className="font-semibold">Groq API Key</label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  id="settings-groq-api-key"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="off"
                  value={groqApiKey}
                  onChange={(e) => setGroqApiKey(e.target.value)}
                  placeholder="gsk_... (saved — enter new key to replace)"
                  className="w-full rounded-md border px-3 py-2 pr-8 outline-none focus:border-[var(--accent)] font-mono"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                />
                <button
                  type="button"
                  aria-label={showKey ? 'Hide API key' : 'Show API key'}
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
              <button
                type="button"
                onClick={handleProbe}
                className="px-3 py-2 rounded-md border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-elevated)' }}
              >
                Test Key
              </button>
            </div>
            {probeMsg && (
              <p className="text-[11px]" style={{ color: probeMsg.ok ? 'var(--success)' : 'var(--danger)' }}>
                {probeMsg.text}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="font-semibold">Writing Style & Author Voice</label>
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
              <label className="font-semibold">Small Model (Chat / Critic / Summary)</label>
              <input
                list="quillbot-small-models"
                value={smallModel}
                onChange={(e) => setSmallModel(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
              <datalist id="quillbot-small-models">
                {SMALL_MODEL_SUGGESTIONS.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="space-y-1">
              <label className="font-semibold">Large Model (Plan / Prose)</label>
              <input
                list="quillbot-large-models"
                value={largeModel}
                onChange={(e) => setLargeModel(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
              <datalist id="quillbot-large-models">
                {LARGE_MODEL_SUGGESTIONS.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
          </div>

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
              <option value="high" disabled={!isPaid}>
                High {isPaid ? '' : '(Paid tier only)'}
              </option>
            </select>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-semibold">Ollama Base URL</label>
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

          <div className="space-y-1">
            <label className="font-semibold">Default Prose Voice (/write)</label>
            <select
              value={proseVoice}
              onChange={(e) => setProseVoice(e.target.value as 'literal' | 'natural' | 'literary')}
              className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
              style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
            >
              <option value="natural">Natural (0.55, Recommended — grounded rhythm, banter &amp; lived-in texture)</option>
              <option value="literal">Literal (0.30 — bare outline fidelity, minimal embellishment)</option>
              <option value="literary">Literary (0.70 — measured imagery, lyrical cadence &amp; deeper subtext)</option>
            </select>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              Adjusts both temperature and drafting/critic prompts while keeping plot events and canon locked.
            </div>
          </div>

          <div className="space-y-1">
            <label className="font-semibold">Default Beat Drafting Mode (/write)</label>
            <select
              value={writeGranularity}
              onChange={(e) => setWriteGranularity(e.target.value as 'full_beat' | 'step_by_step' | 'skeleton_first')}
              className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
              style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
            >
              <option value="full_beat">Full Beat (default — draft entire beat in one pass)</option>
              <option value="step_by_step">Step-by-Step (1–2 outline steps at a time)</option>
              <option value="skeleton_first">Skeleton First (blocking &amp; dialogue anchors, tweak, then dramatize)</option>
            </select>
          </div>

          <label
            className="flex items-center justify-between rounded-lg border px-3 py-2.5 cursor-pointer select-none"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div>
              <div className="font-semibold">Enable Continuity Critic</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Automatically checks chapter prose against Story Bible canon before presenting drafts
              </div>
            </div>
            <input
              type="checkbox"
              checked={enableCritic}
              onChange={(e) => setEnableCritic(e.target.checked)}
            />
          </label>

          <label
            className="flex items-center justify-between rounded-lg border px-3 py-2.5 cursor-pointer select-none"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div>
              <div className="font-semibold">Enable Plan Critic (LLM Check)</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Deterministic 0-token checks always run; toggle the small-model speaker alignment &amp; prop check
              </div>
            </div>
            <input
              type="checkbox"
              checked={enablePlanCritic}
              onChange={(e) => setEnablePlanCritic(e.target.checked)}
            />
          </label>

          <label
            className="flex items-center justify-between rounded-lg border px-3 py-2.5 cursor-pointer select-none"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
          >
            <div>
              <div className="font-semibold">Enable Author Taste Learning</div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Manual save asks before saving; autosave learns silently after 20s debounce on both <code>chapter.md</code> and <code>plan.md</code>
              </div>
            </div>
            <input
              type="checkbox"
              checked={enableTasteLearning}
              onChange={(e) => setEnableTasteLearning(e.target.checked)}
            />
          </label>

          {onToggleAutosave && (
            <label
              className="flex items-center justify-between rounded-lg border px-3 py-2.5 cursor-pointer select-none"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
            >
              <div>
                <div className="font-semibold">Autosave Editor Files</div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  Automatically saves modified editor tabs 2 seconds after you stop typing (default: Off)
                </div>
              </div>
              <input
                type="checkbox"
                checked={autosaveEnabled}
                onChange={() => onToggleAutosave()}
              />
            </label>
          )}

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
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 rounded-md font-semibold flex items-center gap-1.5 disabled:opacity-60"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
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
