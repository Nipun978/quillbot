import { useEffect, useState } from 'react';
import { Download, ExternalLink, FileOutput, Loader2, X } from 'lucide-react';
import type { ChapterEntry } from '../../types/ide';

interface ExportResult {
  relativePath: string;
  fileName: string;
  content: string;
  totalWords: number;
  chaptersExported: number;
  chapterRange: string;
  chapters: Array<{ num: number; title: string; wordCount: number }>;
}

interface ExportModalProps {
  chapters: ChapterEntry[];
  initialChapter?: number | null;
  onClose: () => void;
  onExport: (arg: string) => Promise<ExportResult>;
  onOpenFile: (relPath: string) => void;
}

export function ExportModal({ chapters, initialChapter = null, onClose, onExport, onOpenFile }: ExportModalProps) {
  const [scope, setScope] = useState<'all' | 'single' | 'range'>(
    initialChapter ? 'single' : 'all'
  );
  const [singleChapter, setSingleChapter] = useState<string>(
    String(initialChapter || chapters[0]?.num || 1)
  );
  const [rangeValue, setRangeValue] = useState<string>(
    chapters.length > 1 ? `1-${chapters[chapters.length - 1].num}` : '1-1'
  );
  const [format, setFormat] = useState<'md' | 'txt'>('md');
  const [sceneBreaks, setSceneBreaks] = useState<boolean>(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const buildArg = () => {
    const base =
      scope === 'all'
        ? 'all'
        : scope === 'single'
          ? singleChapter.trim() || '1'
          : rangeValue.trim() || 'all';
    const parts = [base];
    if (format === 'txt') parts.push('txt');
    if (sceneBreaks) parts.push('--scene-breaks');
    return parts.join(' ');
  };

  const handleRunExport = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await onExport(buildArg());
      setResult(res);
    } catch (err: any) {
      setError(err?.message || 'Export failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleDownload = () => {
    if (!result) return;
    const blob = new Blob([result.content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = result.fileName;
    a.click();
    URL.revokeObjectURL(url);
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
            <FileOutput className="w-4 h-4" style={{ color: 'var(--accent-hover)' }} />
            <h2 className="text-sm font-semibold">Export Manuscript (/export)</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {(['all', 'single', 'range'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setScope(mode)}
                className="px-3 py-2 rounded-lg border text-left transition-colors"
                style={{
                  borderColor: scope === mode ? 'var(--accent)' : 'var(--border)',
                  background: scope === mode ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                }}
              >
                <div className="font-semibold capitalize">
                  {mode === 'all' ? 'All Chapters' : mode === 'single' ? 'Single Chapter' : 'Chapter Range'}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {mode === 'all'
                    ? `${chapters.length} chapter(s)`
                    : mode === 'single'
                      ? 'Export one chapter'
                      : 'e.g. 1-3'}
                </div>
              </button>
            ))}
          </div>

          {scope === 'single' && (
            <div className="space-y-1">
              <label className="font-semibold">Chapter Number</label>
              <input
                type="number"
                min={1}
                value={singleChapter}
                onChange={(e) => setSingleChapter(e.target.value)}
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
            </div>
          )}

          {scope === 'range' && (
            <div className="space-y-1">
              <label className="font-semibold">Chapter Range</label>
              <input
                type="text"
                value={rangeValue}
                onChange={(e) => setRangeValue(e.target.value)}
                placeholder="1-3"
                className="w-full rounded-md border px-3 py-2 outline-none focus:border-[var(--accent)]"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="font-semibold">Format:</span>
              {(['md', 'txt'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFormat(f)}
                  className="px-2.5 py-1 rounded border font-mono uppercase text-[11px]"
                  style={{
                    borderColor: format === f ? 'var(--accent)' : 'var(--border)',
                    background: format === f ? 'var(--accent-soft)' : 'var(--bg-elevated)'
                  }}
                >
                  .{f}
                </button>
              ))}
            </div>

            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={sceneBreaks}
                onChange={(e) => setSceneBreaks(e.target.checked)}
              />
              <span>Insert <code>* * *</code> scene breaks between beats</span>
            </label>
          </div>

          {error && (
            <div
              className="rounded-lg border px-3 py-2"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)', background: 'rgba(239,68,68,0.1)' }}
            >
              {error}
            </div>
          )}

          {result && (
            <div
              className="rounded-lg border p-3.5 space-y-3"
              style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-[13px]" style={{ color: 'var(--success)' }}>
                    Exported {result.chaptersExported} chapter(s) · {result.totalWords.toLocaleString()} words
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    Saved to <code>{result.relativePath}</code>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      onOpenFile(result.relativePath);
                      onClose();
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border hover:bg-[var(--bg-hover)]"
                    style={{ borderColor: 'var(--border-strong)' }}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open in Editor</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDownload}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded font-medium"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download {result.fileName}</span>
                  </button>
                </div>
              </div>

              {result.chapters?.length > 0 && (
                <div className="max-h-36 overflow-y-auto border-t pt-2 space-y-1" style={{ borderColor: 'var(--border)' }}>
                  {result.chapters.map((ch) => (
                    <div key={ch.num} className="flex justify-between text-[11px]">
                      <span>Chapter {ch.num}: {ch.title}</span>
                      <span style={{ color: 'var(--text-muted)' }}>{ch.wordCount.toLocaleString()} words</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div
          className="px-5 py-3 border-t flex items-center justify-between"
          style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
        >
          <span className="text-[11px] font-mono" style={{ color: 'var(--text-muted)' }}>
            Command: /export {buildArg()}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-md border text-xs hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)' }}
            >
              Close
            </button>
            <button
              type="button"
              onClick={handleRunExport}
              disabled={loading}
              className="px-4 py-1.5 rounded-md text-xs font-semibold flex items-center gap-1.5 disabled:opacity-60"
              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
            >
              {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Compile & Save Export</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
