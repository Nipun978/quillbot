import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Search, X } from 'lucide-react';
import type { WorkspaceFileNode, WorkspaceTree } from '../../types/ide';

interface QuickOpenModalProps {
  tree: WorkspaceTree | null;
  onSelectFile: (relPath: string) => void;
  onClose: () => void;
}

function flattenFiles(nodes: WorkspaceFileNode[]): WorkspaceFileNode[] {
  const out: WorkspaceFileNode[] = [];
  const walk = (list: WorkspaceFileNode[]) => {
    for (const node of list) {
      if (node.type === 'file') {
        out.push(node);
      } else if (node.children?.length) {
        walk(node.children);
      }
    }
  };
  walk(nodes || []);
  return out;
}

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  const idx = t.indexOf(q);
  if (idx !== -1) return 100 - idx;

  let qi = 0;
  let gapPenalty = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
    } else if (qi > 0) {
      gapPenalty++;
    }
  }
  return qi === q.length ? Math.max(1, 50 - gapPenalty) : 0;
}

export function QuickOpenModal({ tree, onSelectFile, onClose }: QuickOpenModalProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const matches = useMemo(() => {
    const all = flattenFiles(tree?.rawTree || []);
    return all
      .map((file) => ({ file, score: fuzzyScore(query, file.path) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
      .slice(0, 40)
      .map((item) => item.file);
  }, [tree, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => Math.min(Math.max(matches.length - 1, 0), prev + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => Math.max(0, prev - 1));
    } else if (e.key === 'Enter' && matches[selectedIndex]) {
      e.preventDefault();
      onSelectFile(matches[selectedIndex].path);
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-black/60 backdrop-blur-sm px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl rounded-xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div
          className="px-3.5 py-2.5 border-b flex items-center gap-2"
          style={{ borderColor: 'var(--border)' }}
        >
          <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search workspace files by path or name..."
            className="flex-1 bg-transparent text-xs outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="max-h-80 overflow-y-auto py-1">
          {matches.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              No matching files found.
            </div>
          ) : (
            matches.map((file, idx) => {
              const active = idx === selectedIndex;
              return (
                <button
                  key={file.path}
                  type="button"
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => {
                    onSelectFile(file.path);
                    onClose();
                  }}
                  className="w-full px-3.5 py-2 flex items-center justify-between text-left text-xs transition-colors"
                  style={{
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
                    <span className="truncate font-medium">{file.name}</span>
                    <span className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {file.path}
                    </span>
                  </div>
                  {file.ragStatus && (
                    <span
                      className="shrink-0 ml-2 text-[10px] px-1.5 py-0.5 rounded uppercase"
                      style={{
                        background: 'var(--bg-elevated)',
                        color:
                          file.ragStatus === 'indexed'
                            ? 'var(--success)'
                            : file.ragStatus === 'stale'
                              ? 'var(--warn)'
                              : 'var(--text-muted)'
                      }}
                    >
                      {file.ragStatus}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
