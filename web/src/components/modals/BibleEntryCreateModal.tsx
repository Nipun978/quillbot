import { useState } from 'react';
import { Check, Loader2, MapPin, RefreshCw, Sparkles, UserPlus, X } from 'lucide-react';
import type { BibleEntityKind } from '../../types/ide';

interface BibleEntryCreateModalProps {
  kind: BibleEntityKind;
  initialValues?: {
    name?: string;
    role?: string;
    description?: string;
  };
  onClose: () => void;
  onGenerate: (payload: {
    kind: BibleEntityKind;
    name: string;
    role?: string;
    description?: string;
    feedback?: string;
    previousDraft?: string;
  }) => Promise<{ draft: string; name: string }>;
  onSave: (payload: { kind: BibleEntityKind; originalName?: string; content: string }) => Promise<{ name: string; filePath: string; content?: string }>;
}

export function BibleEntryCreateModal({
  kind,
  initialValues,
  onClose,
  onGenerate,
  onSave
}: BibleEntryCreateModalProps) {
  const isCharacter = kind === 'characters';
  const label = isCharacter ? 'Character' : 'Location';
  const targetFile = isCharacter ? 'story-bible/characters.md' : 'story-bible/locations.md';

  const [step, setStep] = useState<'form' | 'preview'>('form');
  const [name, setName] = useState(initialValues?.name || '');
  const [role, setRole] = useState(initialValues?.role || '');
  const [description, setDescription] = useState(initialValues?.description || '');
  const [draft, setDraft] = useState('');
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState<'generating' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleGenerate = async (isRegenerate = false) => {
    const cleanName = name.trim();
    if (!cleanName) {
      setError(`Please enter a ${label.toLowerCase()} name.`);
      return;
    }
    setBusy('generating');
    setError(null);
    try {
      const res = await onGenerate({
        kind,
        name: cleanName,
        role: isCharacter ? role.trim() : undefined,
        description: description.trim(),
        feedback: isRegenerate ? feedback.trim() : undefined,
        previousDraft: isRegenerate ? draft : undefined
      });
      setDraft(res.draft);
      setStep('preview');
      if (isRegenerate) setFeedback('');
    } catch (err: any) {
      setError(err?.message || `Failed to generate ${label.toLowerCase()}.`);
    } finally {
      setBusy(null);
    }
  };

  const handleApproveAndSave = async () => {
    if (!draft.trim()) {
      setError('Entry content cannot be empty.');
      return;
    }
    setBusy('saving');
    setError(null);
    try {
      await onSave({
        kind,
        originalName: '',
        content: draft.trim()
      });
      onClose();
    } catch (err: any) {
      setError(err?.message || `Failed to save ${label.toLowerCase()}.`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/65 backdrop-blur-sm p-4">
      <div
        className="w-full max-w-xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[88vh]"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
      >
        {/* Header */}
        <div
          className="px-5 py-3.5 border-b flex items-center justify-between"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2.5">
            <span
              className="w-7 h-7 rounded-lg flex items-center justify-center"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {isCharacter ? <UserPlus className="w-4 h-4" /> : <MapPin className="w-4 h-4" />}
            </span>
            <div>
              <h3 className="text-sm font-semibold">New {label}</h3>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                Generated entry will be saved into <code>{targetFile}</code>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
            aria-label={`Close new ${label.toLowerCase()} modal`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {error && (
            <div
              className="rounded-lg border px-3 py-2 text-xs"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.08)' }}
            >
              {error}
            </div>
          )}

          {step === 'form' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleGenerate(false);
              }}
              className="space-y-3.5"
            >
              <label className="block space-y-1">
                <span className="font-medium">{label} Name *</span>
                <input
                  type="text"
                  autoFocus
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={isCharacter ? 'e.g. Warden Pell' : 'e.g. Black Reef Beacon'}
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)]"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>

              {isCharacter && (
                <label className="block space-y-1">
                  <span className="font-medium">Role / Alignment (Optional)</span>
                  <input
                    type="text"
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    placeholder="e.g. Harbour excise officer, reluctant ally"
                    className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)]"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                  />
                </label>
              )}

              <label className="block space-y-1">
                <span className="font-medium">Description & Key Details</span>
                <textarea
                  rows={5}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={
                    isCharacter
                      ? 'Describe appearance, motivation, relationships, voice cadence, and canon boundaries. Omitted fields stay "Not specified by author".'
                      : 'Describe layout, landmarks, atmosphere, sensory anchors, and who gathers here. Omitted fields stay "Not specified by author".'
                  }
                  className="w-full px-3 py-2 rounded-lg border text-xs outline-none focus:border-[var(--accent)] resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                />
              </label>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busy === 'generating' || !name.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  {busy === 'generating' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Generating…</span>
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Generate {label}</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold">Review & Edit Generated {label}</span>
                <button
                  type="button"
                  onClick={() => setStep('form')}
                  className="text-[11px] underline hover:opacity-80"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  Edit inputs
                </button>
              </div>

              <textarea
                rows={11}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                className="w-full px-3 py-2.5 rounded-lg border font-mono text-xs outline-none focus:border-[var(--accent)] resize-y leading-relaxed"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
              />

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  placeholder="Optional tweak instructions to regenerate…"
                  className="flex-1 px-2.5 py-1.5 rounded-lg border text-xs outline-none focus:border-[var(--accent)]"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => handleGenerate(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
                >
                  {busy === 'generating' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Regenerate</span>
                </button>
              </div>

              <div className="pt-2 border-t flex items-center justify-end gap-2" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-lg border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy !== null || !draft.trim()}
                  onClick={handleApproveAndSave}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  {busy === 'saving' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  <span>Approve & Save</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
