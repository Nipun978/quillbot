import { useState } from 'react';
import { BookOpen, Edit3, Loader2, Undo2, X, Check } from 'lucide-react';
import type { TasteLessonNotice, TasteSuggestion } from '../../types/ide';

interface TasteToastProps {
  suggestion: TasteSuggestion | null;
  lesson: TasteLessonNotice | null;
  loading?: boolean;
  onAcceptSuggestion: (s: TasteSuggestion) => Promise<void> | void;
  onDismissSuggestion: () => void;
  onDismissLesson: () => void;
  onUndoLesson: (lessonId: string) => Promise<void> | void;
  onSaveEditedLesson: (payload: {
    lessonId: string;
    scope: 'writing' | 'planning';
    intent: string;
    tasteLesson: string;
    exactChanges?: Array<{ category: string; before: string; after: string }>;
  }) => Promise<void> | void;
}

export function TasteToast({
  suggestion,
  lesson,
  loading = false,
  onAcceptSuggestion,
  onDismissSuggestion,
  onDismissLesson,
  onUndoLesson,
  onSaveEditedLesson
}: TasteToastProps) {
  const [editing, setEditing] = useState(false);
  const [intentDraft, setIntentDraft] = useState('');
  const [lessonDraft, setLessonDraft] = useState('');
  const [saving, setSaving] = useState(false);

  if (!suggestion && !lesson) return null;

  const openEdit = () => {
    if (!lesson) return;
    setIntentDraft(lesson.intent || '');
    setLessonDraft(lesson.tasteLesson || '');
    setEditing(true);
  };

  const handleSaveEdit = async () => {
    if (!lesson) return;
    setSaving(true);
    try {
      await onSaveEditedLesson({
        lessonId: lesson.lessonId,
        scope: lesson.scope,
        intent: intentDraft.trim(),
        tasteLesson: lessonDraft.trim(),
        exactChanges: lesson.exactChanges
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="fixed bottom-12 right-5 z-40 flex flex-col gap-2 max-w-sm">
        {suggestion && (
          <div
            className="rounded-lg border shadow-xl p-3 text-xs space-y-2"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold">
                <BookOpen className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                <span>
                  Save edit as {suggestion.scope === 'planning' ? 'Planning' : 'Writing'} Taste lesson?
                </span>
              </div>
              <button
                type="button"
                onClick={onDismissSuggestion}
                className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
                aria-label="Dismiss taste suggestion"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              {suggestion.changedWords} changed words in <span className="font-mono">{suggestion.path}</span>.
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={onDismissSuggestion}
                className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                Dismiss
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => onAcceptSuggestion(suggestion)}
                className="flex items-center gap-1 px-2.5 py-1 rounded text-[11px] font-medium disabled:opacity-60"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                {loading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                <span>Save Lesson</span>
              </button>
            </div>
          </div>
        )}

        {lesson && (
          <div
            className="rounded-lg border shadow-xl p-3 text-xs space-y-2"
            style={{ background: 'var(--bg-elevated)', borderColor: 'var(--success-border)', color: 'var(--text-primary)' }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="font-semibold text-[11px]" style={{ color: 'var(--success-text)' }}>
                  Learned 1 {lesson.scope} taste lesson
                  {lesson.exactChanges?.[0]?.category ? ` (${lesson.exactChanges[0].category})` : ''}
                </div>
                <div className="text-[11px] mt-0.5 leading-snug" style={{ color: 'var(--text-primary)' }}>
                  {lesson.tasteLesson || lesson.intent}
                </div>
              </div>
              <button
                type="button"
                onClick={onDismissLesson}
                className="p-0.5 rounded hover:bg-[var(--bg-hover)] shrink-0"
                style={{ color: 'var(--text-muted)' }}
                aria-label="Dismiss lesson notification"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => onUndoLesson(lesson.lessonId)}
                className="flex items-center gap-1 px-2 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
              >
                <Undo2 className="w-3 h-3" />
                Undo
              </button>
              <button
                type="button"
                onClick={openEdit}
                className="flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <Edit3 className="w-3 h-3" />
                Review &amp; Edit
              </button>
            </div>
          </div>
        )}
      </div>

      {editing && lesson && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div
            className="w-full max-w-lg rounded-xl border shadow-2xl overflow-hidden text-xs"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)', color: 'var(--text-primary)' }}
          >
            <div
              className="px-4 py-3 border-b flex items-center justify-between"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
            >
              <span className="font-semibold">
                Edit Learned {lesson.scope === 'planning' ? 'Planning' : 'Writing'} Taste Lesson
              </span>
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="p-1 rounded hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3">
              <div className="space-y-1">
                <label className="font-semibold text-[11px]">Trying to Achieve (Intent)</label>
                <textarea
                  rows={2}
                  value={intentDraft}
                  onChange={(e) => setIntentDraft(e.target.value)}
                  className="w-full rounded border px-2.5 py-1.5 outline-none resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>
              <div className="space-y-1">
                <label className="font-semibold text-[11px]">Taste Lesson</label>
                <textarea
                  rows={3}
                  value={lessonDraft}
                  onChange={(e) => setLessonDraft(e.target.value)}
                  className="w-full rounded border px-2.5 py-1.5 outline-none resize-y"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>
              {lesson.exactChanges && lesson.exactChanges.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Captured Exact Changes
                  </div>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {lesson.exactChanges.map((c, idx) => (
                      <div key={idx} className="p-2 rounded border text-[10px]" style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}>
                        <strong>[{c.category}]</strong> {c.before} → {c.after}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex items-center justify-between pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={async () => {
                    await onUndoLesson(lesson.lessonId);
                    setEditing(false);
                  }}
                  className="flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                >
                  <Undo2 className="w-3 h-3" />
                  Undo Lesson
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing(false)}
                    className="px-2.5 py-1 rounded border text-[11px] hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleSaveEdit}
                    className="flex items-center gap-1 px-3 py-1 rounded text-[11px] font-medium disabled:opacity-50"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    {saving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                    Save Changes
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
