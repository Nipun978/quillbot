import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Database,
  FileText,
  Loader2,
  MapPin,
  Search,
  Sparkles,
  TextSearch,
  User,
  X
} from 'lucide-react';
import type {
  BibleEntityKind,
  SearchContentHit,
  SearchRagHit,
  WorkspaceFileNode,
  WorkspaceSearchResponse,
  WorkspaceTree
} from '../../types/ide';

type SearchModeFilter = 'all' | 'files' | 'content' | 'rag';

interface QuickOpenModalProps {
  tree: WorkspaceTree | null;
  onSelectFile: (relPath: string, opts?: { beatNum?: number; line?: number }) => void;
  onSelectBibleEntity?: (kind: BibleEntityKind, name: string) => void;
  onSearch?: (params: {
    q: string;
    mode?: 'all' | 'content' | 'rag';
    includeArchives?: boolean;
    smartRewrite?: boolean;
    signal?: AbortSignal;
  }) => Promise<WorkspaceSearchResponse>;
  onClose: () => void;
}

interface UnifiedResultItem {
  id: string;
  section: 'files' | 'content' | 'rag';
  action: () => void;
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

function highlightMatch(text: string, query: string) {
  const q = query.trim();
  if (!q || q.length < 2) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark
        className="rounded px-0.5"
        style={{ background: 'var(--accent-soft)', color: 'var(--accent-hover)' }}
      >
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function QuickOpenModal({
  tree,
  onSelectFile,
  onSelectBibleEntity,
  onSearch,
  onClose
}: QuickOpenModalProps) {
  const [query, setQuery] = useState('');
  const [filterMode, setFilterMode] = useState<SearchModeFilter>('all');
  const [includeArchives, setIncludeArchives] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const [contentHits, setContentHits] = useState<SearchContentHit[]>([]);
  const [ragHits, setRagHits] = useState<SearchRagHit[]>([]);
  const [ragAvailable, setRagAvailable] = useState(true);
  const [ragError, setRagError] = useState<string | null>(null);
  const [rewrittenQuery, setRewrittenQuery] = useState<string | null>(null);
  const [searchingContent, setSearchingContent] = useState(false);
  const [searchingRag, setSearchingRag] = useState(false);
  const [smartBusy, setSmartBusy] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      activeAbortRef.current?.abort();
    };
  }, []);

  // Instant local fuzzy matches for files + Story Bible Characters & Locations
  const fileMatches = useMemo(() => {
    const q = query.trim();
    const entities: Array<{
      key: string;
      kind: BibleEntityKind;
      name: string;
      subtitle: string;
      score: number;
    }> = [];

    if (onSelectBibleEntity) {
      for (const ch of tree?.characters?.entries || []) {
        const s = fuzzyScore(q, `${ch.name} character`);
        if (s > 0) {
          entities.push({
            key: `entity:characters:${ch.id}`,
            kind: 'characters',
            name: ch.name,
            subtitle: 'Character · story-bible/characters.md',
            score: s + 8
          });
        }
      }
      for (const loc of tree?.locations?.entries || []) {
        const s = fuzzyScore(q, `${loc.name} location`);
        if (s > 0) {
          entities.push({
            key: `entity:locations:${loc.id}`,
            kind: 'locations',
            name: loc.name,
            subtitle: 'Location · story-bible/locations.md',
            score: s + 8
          });
        }
      }
    }

    const allFiles = flattenFiles(tree?.rawTree || []).filter((f) => {
      const lower = f.path.toLowerCase();
      if (!includeArchives && (lower.startsWith('exports/') || lower.startsWith('conversations/archive/'))) {
        return false;
      }
      return true;
    });

    const files = allFiles
      .map((file) => ({
        key: `file:${file.path}`,
        file,
        score: fuzzyScore(q, file.path)
      }))
      .filter((item) => item.score > 0);

    const combined = [
      ...entities.map((e) => ({ type: 'entity' as const, ...e })),
      ...files.map((f) => ({ type: 'file' as const, key: f.key, file: f.file, score: f.score }))
    ];

    combined.sort((a, b) => b.score - a.score);
    return combined.slice(0, filterMode === 'files' ? 35 : 10);
  }, [tree, query, includeArchives, filterMode, onSelectBibleEntity]);

  // Debounced content grep & zero-token local Hybrid RAG
  useEffect(() => {
    const q = query.trim();
    activeAbortRef.current?.abort();

    if (!onSearch || q.length < 2 || filterMode === 'files') {
      setContentHits([]);
      setRagHits([]);
      setRewrittenQuery(null);
      setRagError(null);
      setSearchingContent(false);
      setSearchingRag(false);
      return;
    }

    const controller = new AbortController();
    activeAbortRef.current = controller;

    const timer = setTimeout(async () => {
      const wantContent = filterMode === 'all' || filterMode === 'content';
      const wantRag = filterMode === 'all' || filterMode === 'rag';

      if (wantContent) setSearchingContent(true);
      if (wantRag) setSearchingRag(true);

      // Run fast content search first so exact hits appear immediately before ONNX reranking finishes
      const contentTask = wantContent
        ? onSearch({ q, mode: 'content', includeArchives, signal: controller.signal })
            .then((res) => {
              if (!controller.signal.aborted) {
                setContentHits(res.contentHits || []);
              }
            })
            .catch(() => {})
            .finally(() => {
              if (!controller.signal.aborted) setSearchingContent(false);
            })
        : Promise.resolve();

      const ragTask = wantRag
        ? onSearch({ q, mode: 'rag', includeArchives, smartRewrite: false, signal: controller.signal })
            .then((res) => {
              if (!controller.signal.aborted) {
                setRagHits(res.ragHits || []);
                setRagAvailable(res.ragAvailable);
                setRagError(res.ragError);
                setRewrittenQuery(null);
              }
            })
            .catch(() => {
              if (!controller.signal.aborted) {
                setRagAvailable(false);
                setRagError('RAG search failed.');
              }
            })
            .finally(() => {
              if (!controller.signal.aborted) setSearchingRag(false);
            })
        : Promise.resolve();

      await Promise.all([contentTask, ragTask]);
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, filterMode, includeArchives, onSearch]);

  const handleSmartRewrite = async () => {
    const q = query.trim();
    if (!onSearch || q.length < 2 || smartBusy) return;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setSmartBusy(true);
    setSearchingRag(true);
    try {
      const res = await onSearch({
        q,
        mode: 'rag',
        includeArchives,
        smartRewrite: true,
        signal: controller.signal
      });
      if (!controller.signal.aborted) {
        setRagHits(res.ragHits || []);
        setRagAvailable(res.ragAvailable);
        setRagError(res.ragError);
        setRewrittenQuery(res.rewrittenQuery || null);
      }
    } catch {
      if (!controller.signal.aborted) {
        setRagError('Smart rewrite failed.');
      }
    } finally {
      if (!controller.signal.aborted) {
        setSmartBusy(false);
        setSearchingRag(false);
      }
    }
  };

  // Flattened ordered items for keyboard navigation
  const visibleItems = useMemo<UnifiedResultItem[]>(() => {
    const out: UnifiedResultItem[] = [];

    if (filterMode === 'all' || filterMode === 'files') {
      for (const item of fileMatches) {
        if (item.type === 'entity') {
          out.push({
            id: item.key,
            section: 'files',
            action: () => {
              onSelectBibleEntity?.(item.kind, item.name);
              onClose();
            }
          });
        } else {
          out.push({
            id: item.key,
            section: 'files',
            action: () => {
              onSelectFile(item.file.path);
              onClose();
            }
          });
        }
      }
    }

    if (filterMode === 'all' || filterMode === 'content') {
      contentHits.forEach((hit, idx) => {
        out.push({
          id: `content:${hit.path}:${hit.line}:${idx}`,
          section: 'content',
          action: () => {
            if (hit.entityKind && hit.entityName && onSelectBibleEntity) {
              onSelectBibleEntity(hit.entityKind, hit.entityName);
            } else {
              onSelectFile(hit.path, {
                line: hit.line,
                beatNum: hit.beatNum ?? undefined
              });
            }
            onClose();
          }
        });
      });
    }

    if (filterMode === 'all' || filterMode === 'rag') {
      ragHits.forEach((hit, idx) => {
        out.push({
          id: `rag:${hit.sourcePath}:${hit.sectionTitle}:${idx}`,
          section: 'rag',
          action: () => {
            if (hit.entityKind && hit.entityName && onSelectBibleEntity) {
              onSelectBibleEntity(hit.entityKind, hit.entityName);
            } else {
              onSelectFile(hit.sourcePath, {
                beatNum: hit.beatNum ?? undefined
              });
            }
            onClose();
          }
        });
      });
    }

    return out;
  }, [filterMode, fileMatches, contentHits, ragHits, onSelectFile, onSelectBibleEntity, onClose]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, filterMode, includeArchives]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => Math.min(Math.max(visibleItems.length - 1, 0), prev + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => Math.max(0, prev - 1));
    } else if (e.key === 'Enter' && visibleItems[selectedIndex]) {
      e.preventDefault();
      visibleItems[selectedIndex].action();
    }
  };

  let runningIdx = 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[9vh] bg-black/60 backdrop-blur-sm px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl rounded-xl border shadow-2xl overflow-hidden flex flex-col max-h-[78vh]"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Search Input */}
        <div
          className="px-3.5 py-2.5 border-b flex items-center gap-2 shrink-0"
          style={{ borderColor: 'var(--border)' }}
        >
          <Search className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search files, Characters/Locations, exact text, or semantic RAG…"
            className="flex-1 bg-transparent text-xs outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
          {onSearch && query.trim().length >= 2 && (
            <button
              type="button"
              disabled={smartBusy}
              onClick={handleSmartRewrite}
              title="Use 20B LLM to rewrite query for sharper Hybrid RAG results"
              className="inline-flex items-center gap-1 px-2 py-1 rounded border text-[10px] font-medium hover:bg-[var(--bg-hover)] disabled:opacity-50 shrink-0"
              style={{
                borderColor: 'var(--accent)',
                background: 'var(--accent-soft)',
                color: 'var(--accent-hover)'
              }}
            >
              {smartBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
              <span>Smart Rewrite</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[var(--bg-hover)] shrink-0"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Filter Chips */}
        <div
          className="px-3 py-1.5 border-b flex items-center justify-between gap-2 flex-wrap text-[11px] shrink-0"
          style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-1">
            {([
              ['all', 'All'],
              ['files', 'Files'],
              ['content', 'Content'],
              ['rag', 'RAG']
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilterMode(id)}
                className="px-2 py-0.5 rounded-md border transition-colors"
                style={{
                  background: filterMode === id ? 'var(--accent-soft)' : 'transparent',
                  borderColor: filterMode === id ? 'var(--accent)' : 'transparent',
                  color: filterMode === id ? 'var(--accent-hover)' : 'var(--text-secondary)',
                  fontWeight: filterMode === id ? 600 : 400
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="inline-flex items-center gap-1.5 cursor-pointer select-none" style={{ color: 'var(--text-muted)' }}>
            <input
              type="checkbox"
              checked={includeArchives}
              onChange={(e) => setIncludeArchives(e.target.checked)}
              className="rounded"
            />
            <span className="text-[10px]">Include Exports &amp; Archives</span>
          </label>
        </div>

        {/* Rewritten Query Hint */}
        {rewrittenQuery && (
          <div
            className="px-3.5 py-1.5 border-b text-[11px] flex items-center gap-1.5 shrink-0"
            style={{ background: 'var(--accent-soft)', borderColor: 'var(--border)', color: 'var(--accent-hover)' }}
          >
            <Sparkles className="w-3 h-3 shrink-0" />
            <span className="truncate">
              RAG query rewritten: <strong>{rewrittenQuery}</strong>
            </span>
          </div>
        )}

        {/* Results */}
        <div className="flex-1 overflow-y-auto py-1 divide-y" style={{ borderColor: 'var(--border)' }}>
          {/* Files & Entities Section */}
          {(filterMode === 'all' || filterMode === 'files') && fileMatches.length > 0 && (
            <div className="py-1">
              <div
                className="px-3.5 py-1 text-[10px] font-semibold uppercase tracking-wider flex items-center gap-1.5"
                style={{ color: 'var(--text-muted)' }}
              >
                <FileText className="w-3 h-3" />
                <span>Files &amp; Story Bible ({fileMatches.length})</span>
              </div>
              {fileMatches.map((item) => {
                const idx = runningIdx++;
                const active = idx === selectedIndex;
                if (item.type === 'entity') {
                  const Icon = item.kind === 'characters' ? User : MapPin;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => {
                        onSelectBibleEntity?.(item.kind, item.name);
                        onClose();
                      }}
                      className="w-full px-3.5 py-1.5 flex items-center justify-between text-left text-xs transition-colors"
                      style={{
                        background: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <Icon className="w-3.5 h-3.5 shrink-0" style={{ color: item.kind === 'characters' ? 'var(--accent-hover)' : 'var(--cyan)' }} />
                        <span className="font-medium truncate">{highlightMatch(item.name, query)}</span>
                        <span className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                          {item.subtitle}
                        </span>
                      </div>
                    </button>
                  );
                }

                return (
                  <button
                    key={item.key}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => {
                      onSelectFile(item.file.path);
                      onClose();
                    }}
                    className="w-full px-3.5 py-1.5 flex items-center justify-between text-left text-xs transition-colors"
                    style={{
                      background: active ? 'var(--accent-soft)' : 'transparent',
                      color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
                      <span className="truncate font-medium">{highlightMatch(item.file.name, query)}</span>
                      <span className="truncate text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        {item.file.path}
                      </span>
                    </div>
                    {item.file.ragStatus && (
                      <span
                        className="shrink-0 ml-2 text-[9px] px-1.5 py-0.5 rounded uppercase"
                        style={{
                          background: 'var(--bg-elevated)',
                          color:
                            item.file.ragStatus === 'indexed'
                              ? 'var(--success)'
                              : item.file.ragStatus === 'stale'
                                ? 'var(--warn)'
                                : 'var(--text-muted)'
                        }}
                      >
                        {item.file.ragStatus}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Exact Content Matches Section */}
          {(filterMode === 'all' || filterMode === 'content') && query.trim().length >= 2 && (
            <div className="py-1">
              <div
                className="px-3.5 py-1 text-[10px] font-semibold uppercase tracking-wider flex items-center justify-between"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="flex items-center gap-1.5">
                  <TextSearch className="w-3 h-3" />
                  <span>Content Matches ({contentHits.length})</span>
                </span>
                {searchingContent && <Loader2 className="w-3 h-3 animate-spin" />}
              </div>
              {contentHits.length === 0 && !searchingContent ? (
                <div className="px-3.5 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  No exact text matches found.
                </div>
              ) : (
                contentHits.map((hit, hitIdx) => {
                  const idx = runningIdx++;
                  const active = idx === selectedIndex;
                  return (
                    <button
                      key={`content:${hit.path}:${hit.line}:${hitIdx}`}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => {
                        if (hit.entityKind && hit.entityName && onSelectBibleEntity) {
                          onSelectBibleEntity(hit.entityKind, hit.entityName);
                        } else {
                          onSelectFile(hit.path, {
                            line: hit.line,
                            beatNum: hit.beatNum ?? undefined
                          });
                        }
                        onClose();
                      }}
                      className="w-full px-3.5 py-1.5 text-left text-xs space-y-0.5 transition-colors"
                      style={{
                        background: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium truncate">
                          {hit.entityName ? `${hit.entityName} (${hit.name})` : hit.path}
                        </span>
                        <span className="flex items-center gap-1.5 text-[10px] shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {hit.beatNum && (
                            <span
                              className="px-1.5 py-0.2 rounded border"
                              style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
                            >
                              Beat {hit.beatNum}
                            </span>
                          )}
                          <span>L{hit.line}</span>
                        </span>
                      </div>
                      <div className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>
                        {highlightMatch(hit.snippet, query)}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {/* Semantic / Hybrid RAG Section */}
          {(filterMode === 'all' || filterMode === 'rag') && query.trim().length >= 2 && (
            <div className="py-1">
              <div
                className="px-3.5 py-1 text-[10px] font-semibold uppercase tracking-wider flex items-center justify-between"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="flex items-center gap-1.5">
                  <Database className="w-3 h-3" style={{ color: 'var(--success)' }} />
                  <span>Semantic / RAG Matches ({ragHits.length})</span>
                </span>
                {searchingRag && <Loader2 className="w-3 h-3 animate-spin" style={{ color: 'var(--cyan)' }} />}
              </div>
              {!ragAvailable && !searchingRag ? (
                <div className="px-3.5 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {ragError || 'RAG offline — showing file & exact text matches.'}
                </div>
              ) : ragHits.length === 0 && !searchingRag ? (
                <div className="px-3.5 py-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  No semantic matches yet.
                </div>
              ) : (
                ragHits.map((hit, hitIdx) => {
                  const idx = runningIdx++;
                  const active = idx === selectedIndex;
                  return (
                    <button
                      key={`rag:${hit.sourcePath}:${hit.sectionTitle}:${hitIdx}`}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => {
                        if (hit.entityKind && hit.entityName && onSelectBibleEntity) {
                          onSelectBibleEntity(hit.entityKind, hit.entityName);
                        } else {
                          onSelectFile(hit.sourcePath, {
                            beatNum: hit.beatNum ?? undefined
                          });
                        }
                        onClose();
                      }}
                      className="w-full px-3.5 py-2 text-left text-xs space-y-0.5 transition-colors"
                      style={{
                        background: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--text-primary)' : 'var(--text-secondary)'
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium truncate">
                          {hit.entityName || hit.name}{' '}
                          <span className="font-normal text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            · {hit.sectionTitle}
                          </span>
                        </span>
                        <span className="flex items-center gap-1 text-[10px] shrink-0" style={{ color: 'var(--text-muted)' }}>
                          {hit.authorityTier && (
                            <span
                              className="px-1.5 py-0.2 rounded border"
                              style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
                            >
                              T{hit.authorityTier}
                            </span>
                          )}
                          {hit.beatNum && (
                            <span
                              className="px-1.5 py-0.2 rounded border"
                              style={{ borderColor: 'var(--border)', background: 'var(--bg-elevated)' }}
                            >
                              Beat {hit.beatNum}
                            </span>
                          )}
                        </span>
                      </div>
                      <div className="text-[11px] line-clamp-2" style={{ color: 'var(--text-muted)' }}>
                        {hit.snippet}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          )}

          {visibleItems.length === 0 && !searchingContent && !searchingRag && (
            <div className="px-4 py-8 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
              {query.trim().length < 2
                ? 'Type at least 2 characters to search file contents and semantic RAG.'
                : 'No matching files, text, or semantic chunks found.'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
