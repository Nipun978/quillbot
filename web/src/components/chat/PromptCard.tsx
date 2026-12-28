import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, FileEdit, FileUp, Plus, SkipForward, Trash2, X } from 'lucide-react';
import type { PromptRequestData } from '../../types/ide';

interface PromptCardProps {
  prompt: PromptRequestData;
  onRespond: (requestId: string, payload: Record<string, unknown>) => void;
}

export function PromptCard({ prompt, onRespond }: PromptCardProps) {
  const [textVal, setTextVal] = useState(prompt.defaultValue || '');
  const [stagedRefs, setStagedRefs] = useState<Array<{ name: string; content: string }>>([]);
  const [pasteName, setPasteName] = useState('');
  const [pasteContent, setPasteContent] = useState('');
  const submittedRef = useRef(false);

  const submitOnce = (payload: Record<string, unknown>) => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    onRespond(prompt.requestId, payload);
  };

  useEffect(() => {
    submittedRef.current = false;
    setTextVal(prompt.defaultValue || '');
  }, [prompt.requestId, prompt.defaultValue]);

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (prompt.kind !== 'text' && prompt.kind !== 'clarification_step') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        const active = document.activeElement;
        if (active && containerRef.current && !containerRef.current.contains(active)) {
          return;
        }
        e.preventDefault();
        submitOnce({ value: textVal });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [prompt.kind, prompt.requestId, textVal, onRespond]);

  if (prompt.kind === 'preflight') {
    return (
      <div
        className="rounded-lg border p-3 space-y-2.5 text-xs shadow-sm"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
      >
        <div className="space-y-1">
          <div className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--accent-hover)' }}>
            Pre-Flight Confirmation
          </div>
          <div className="font-semibold text-[var(--text-primary)]">
            {prompt.title || prompt.message}
          </div>
          {prompt.targetLabel && (
            <div className="text-[11px] font-mono" style={{ color: 'var(--cyan)' }}>
              Target: {prompt.targetLabel}
            </div>
          )}
          {prompt.message && prompt.title && prompt.message !== prompt.title && (
            <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {prompt.message}
            </div>
          )}
          {Array.isArray(prompt.contextFiles) && prompt.contextFiles.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {prompt.contextFiles.map((f) => (
                <span
                  key={f}
                  className="text-[10px] px-1.5 py-0.5 rounded border"
                  style={{ borderColor: 'var(--border)', background: 'var(--bg-panel)', color: 'var(--text-muted)' }}
                >
                  {f}
                </span>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <button
            type="button"
            onClick={() => submitOnce({ decision: 'proceed' })}
            className="flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Check className="w-3 h-3" />
            Proceed
          </button>
          <button
            type="button"
            onClick={() => submitOnce({ decision: 'adjust' })}
            className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          >
            Adjust Target
          </button>
          <button
            type="button"
            onClick={() => submitOnce({ decision: 'question' })}
            className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            Answer as Question
          </button>
          <button
            type="button"
            onClick={() => submitOnce({ decision: 'cancel' })}
            className="px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)] ml-auto"
            style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (prompt.kind === 'clarification_step') {
    const stepNum = (prompt.index ?? 0) + 1;
    const totalNum = prompt.total ?? 1;
    return (
      <div
        ref={containerRef}
        className="rounded-lg border p-3 space-y-2.5 text-xs shadow-sm"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded border"
            style={{ background: 'var(--accent-soft)', borderColor: 'var(--accent)', color: 'var(--accent-hover)' }}
          >
            {prompt.badgeLabel
              ? prompt.badgeLabel
              : prompt.scope === 'init'
                ? 'Story Question'
                : `Beat ${prompt.beatNum ?? 1}`} · {prompt.qLabel || 'Q1'} ({stepNum}/{totalNum})
          </span>
          <button
            type="button"
            onClick={() => submitOnce({ openInEditor: true })}
            className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--cyan)' }}
            title="Open all clarification questions in the Center Editor"
          >
            <FileEdit className="w-3 h-3" />
            <span>Open All in Editor</span>
          </button>
        </div>

        {prompt.beatTitle && (
          <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
            {prompt.beatTitle}
          </div>
        )}

        <div className="font-semibold text-[var(--text-primary)] leading-relaxed">
          {prompt.question || prompt.message}
        </div>

        {Array.isArray(prompt.options) && prompt.options.length > 0 && (
          <div className="space-y-1.5" role="group" aria-label="Suggested answers">
            {prompt.options.map((opt, idx) => {
              const isSelected = textVal.trim() === opt.label.trim();
              return (
                <button
                  key={`${idx}-${opt.label}`}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setTextVal(opt.label)}
                  className="w-full text-left px-2.5 py-2 rounded-md border transition-colors flex items-start justify-between gap-2 hover:bg-[var(--bg-hover)]"
                  style={{
                    background: isSelected ? 'var(--accent-soft)' : 'var(--bg-panel)',
                    borderColor: isSelected ? 'var(--accent)' : 'var(--border)',
                    color: 'var(--text-primary)'
                  }}
                >
                  <span className="flex items-start gap-2 min-w-0">
                    <span
                      className="mt-0.5 w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0"
                      style={{
                        borderColor: isSelected ? 'var(--accent)' : 'var(--border-strong)',
                        background: isSelected ? 'var(--accent)' : 'transparent',
                        color: 'var(--accent-fg)'
                      }}
                    >
                      {isSelected && <Check className="w-2.5 h-2.5" />}
                    </span>
                    <span className="leading-snug">{opt.label}</span>
                  </span>
                  {opt.recommended && (
                    <span
                      className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full border shrink-0 whitespace-nowrap"
                      style={{
                        background: 'var(--accent-soft)',
                        borderColor: 'var(--accent)',
                        color: 'var(--accent-hover)'
                      }}
                    >
                      (Recommended)
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <textarea
          autoFocus
          rows={2}
          value={textVal}
          onChange={(e) => setTextVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent?.stopPropagation?.();
              submitOnce({ value: textVal });
            }
          }}
          placeholder={
            Array.isArray(prompt.options) && prompt.options.length > 0
              ? 'Or write/edit your own answer (Ctrl+Enter to submit)…'
              : 'Answer inline in chat (Ctrl+Enter to submit)…'
          }
          className="w-full px-2.5 py-1.5 rounded border text-xs outline-none resize-y"
          style={{
            background: 'var(--bg-input)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)'
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => submitOnce({ skip: true })}
              className="flex items-center gap-1 px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              <SkipForward className="w-3 h-3" />
              Skip
            </button>
            {totalNum > 1 && (
              <button
                type="button"
                onClick={() => submitOnce({ skipAll: true })}
                className="px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
              >
                Skip All
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => submitOnce({ value: textVal })}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Check className="w-3 h-3" />
            <span>Submit Answer</span>
          </button>
        </div>
      </div>
    );
  }

  if (prompt.kind === 'select') {
    return (
      <div
        className="rounded-lg border p-3 space-y-2.5 text-xs shadow-sm"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
      >
        <div className="font-semibold text-[var(--text-primary)]">{prompt.message}</div>
        <div className="space-y-1.5 max-h-64 overflow-y-auto pr-0.5">
          {(prompt.choices || []).map((c, idx) => (
            <button
              key={idx}
              type="button"
              disabled={c.disabled}
              onClick={() => onRespond(prompt.requestId, { value: c.value })}
              className="w-full text-left px-2.5 py-2 rounded border transition-colors disabled:opacity-45 disabled:cursor-not-allowed hover:bg-[var(--bg-hover)]"
              style={{
                background: c.value === prompt.defaultValue ? 'var(--accent-soft)' : 'var(--bg-panel)',
                borderColor: c.value === prompt.defaultValue ? 'var(--accent)' : 'var(--border)',
                color: 'var(--text-primary)'
              }}
            >
              <div className="font-medium flex items-center justify-between gap-2">
                <span>{c.name}</span>
                {c.disabledReason && (
                  <span className="text-[10px]" style={{ color: 'var(--warn-text)' }}>
                    {c.disabledReason}
                  </span>
                )}
              </div>
              {c.description && (
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  {c.description}
                </div>
              )}
            </button>
          ))}
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          {prompt.showBackHint !== false && (
            <button
              type="button"
              onClick={() => onRespond(prompt.requestId, { back: true })}
              className="flex items-center gap-1 px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              <ArrowLeft className="w-3 h-3" />
              Back
            </button>
          )}
          <button
            type="button"
            onClick={() => onRespond(prompt.requestId, { cancelled: true })}
            className="flex items-center gap-1 px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            <X className="w-3 h-3" />
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (prompt.kind === 'references') {
    const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files) return;
      const added: Array<{ name: string; content: string }> = [];
      for (const file of Array.from(files)) {
        const content = await file.text();
        added.push({ name: file.name, content });
      }
      setStagedRefs((prev) => [...prev, ...added]);
      e.target.value = '';
    };

    const handleAddNote = () => {
      if (!pasteContent.trim()) return;
      const name = pasteName.trim() || `reference-${stagedRefs.length + 1}.md`;
      setStagedRefs((prev) => [...prev, { name, content: pasteContent.trim() }]);
      setPasteName('');
      setPasteContent('');
    };

    return (
      <div
        className="rounded-lg border p-3 space-y-2.5 text-xs"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
      >
        <div className="font-semibold">{prompt.message}</div>
        <label
          className="flex items-center justify-center gap-2 p-2.5 rounded border border-dashed cursor-pointer hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)' }}
        >
          <FileUp className="w-4 h-4" style={{ color: 'var(--accent-hover)' }} />
          <span>Choose `.md` or `.txt` reference files…</span>
          <input type="file" accept=".md,.txt" multiple className="hidden" onChange={handleFileSelect} />
        </label>

        <div className="space-y-1.5 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
          <input
            value={pasteName}
            onChange={(e) => setPasteName(e.target.value)}
            placeholder="Optional note title (e.g. historical-timeline)"
            className="w-full px-2 py-1 rounded border text-xs outline-none"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          />
          <textarea
            rows={2}
            value={pasteContent}
            onChange={(e) => setPasteContent(e.target.value)}
            placeholder="Or paste reference notes here..."
            className="w-full px-2 py-1 rounded border text-xs outline-none resize-y"
            style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
          />
          <button
            type="button"
            onClick={handleAddNote}
            disabled={!pasteContent.trim()}
            className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] disabled:opacity-40 hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)' }}
          >
            <Plus className="w-3 h-3" />
            Stage Pasted Note
          </button>
        </div>

        {stagedRefs.length > 0 && (
          <div className="space-y-1">
            {stagedRefs.map((ref, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between px-2 py-1 rounded border"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
              >
                <span className="truncate">{ref.name}</span>
                <button
                  type="button"
                  onClick={() => setStagedRefs((prev) => prev.filter((_, i) => i !== idx))}
                  className="text-red-400 p-0.5"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={() => onRespond(prompt.requestId, { skip: true, files: [] })}
            className="flex items-center gap-1 px-2.5 py-1 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <SkipForward className="w-3 h-3" />
            Skip
          </button>
          <button
            type="button"
            disabled={stagedRefs.length === 0}
            onClick={() => onRespond(prompt.requestId, { files: stagedRefs })}
            className="flex items-center gap-1 px-2.5 py-1 rounded font-medium disabled:opacity-40"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Check className="w-3 h-3" />
            Ingest ({stagedRefs.length}) & Continue
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="rounded-lg border p-3 space-y-2.5 text-xs shadow-sm"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)' }}
    >
      <div className="font-semibold text-[var(--text-primary)]">{prompt.message}</div>
      {prompt.multiline ? (
        <textarea
          autoFocus
          rows={3}
          value={textVal}
          onChange={(e) => setTextVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent?.stopPropagation?.();
              submitOnce({ value: textVal });
            }
          }}
          placeholder={prompt.placeholder || 'Type response (Ctrl+Enter to submit)…'}
          className="w-full px-2.5 py-1.5 rounded border text-xs outline-none resize-y"
          style={{
            background: 'var(--bg-input)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)'
          }}
        />
      ) : (
        <input
          autoFocus
          type={prompt.mask ? 'password' : 'text'}
          value={textVal}
          onChange={(e) => setTextVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              e.nativeEvent?.stopPropagation?.();
              submitOnce({ value: textVal });
            }
          }}
          placeholder={prompt.placeholder || 'Type response and press Enter or Ctrl+Enter…'}
          className="w-full px-2.5 py-1.5 rounded border text-xs outline-none"
          style={{
            background: 'var(--bg-input)',
            borderColor: 'var(--border)',
            color: 'var(--text-primary)'
          }}
        />
      )}
      <div className="flex items-center justify-end gap-1.5">
        {prompt.allowBack !== false && (
          <button
            type="button"
            onClick={() => submitOnce({ back: true })}
            className="flex items-center gap-1 px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <ArrowLeft className="w-3 h-3" />
            Back
          </button>
        )}
        <button
          type="button"
          onClick={() => submitOnce({ cancelled: true })}
          className="px-2 py-1 rounded border hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => submitOnce({ value: textVal })}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded font-medium"
          style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
        >
          <Check className="w-3 h-3" />
          <span>Submit</span>
          <span className="text-[10px] opacity-80 font-normal">(Ctrl+Enter)</span>
        </button>
      </div>
    </div>
  );
}
