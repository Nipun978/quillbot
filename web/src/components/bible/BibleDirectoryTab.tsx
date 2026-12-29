import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  MapPin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  User,
  X
} from 'lucide-react';
import type { BibleEntityKind, BibleEntitySummary, IgnoredEntitiesState } from '../../types/ide';

interface BibleDirectoryTabProps {
  kind: BibleEntityKind;
  entries: BibleEntitySummary[];
  onReadFile: (relPath: string) => Promise<{ content: string }>;
  onOpenEntity: (kind: BibleEntityKind, name: string) => void;
  onCreateEntity: (kind: BibleEntityKind) => void;
  onDeleteEntity: (kind: BibleEntityKind, name: string) => Promise<void>;
  onOpenFullFile: (relPath: string) => void;
  onFetchIgnored?: () => Promise<{ ignored: IgnoredEntitiesState }>;
  onRestoreIgnored?: (kind: BibleEntityKind, name: string) => Promise<{ ignored: IgnoredEntitiesState }>;
}

interface ParsedSnippetMap {
  [lowerName: string]: string;
}

function extractEntrySnippets(markdown: string): ParsedSnippetMap {
  const map: ParsedSnippetMap = {};
  const lines = String(markdown || '').split(/\r?\n/);
  let currentName = '';
  let buffer: string[] = [];

  const flush = () => {
    if (!currentName) return;
    const cleaned = buffer
      .map((l) =>
        l
          .replace(/^\s*[-*+]\s+/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/__([^_]+)__/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim()
      )
      .filter((l) => l && !/^not specified by author\.?$/i.test(l))
      .slice(0, 3)
      .join(' · ');
    map[currentName.toLowerCase()] = cleaned;
  };

  for (const line of lines) {
    const heading = line.match(/^(#{2,3})\s+(.+?)\s*$/);
    if (heading) {
      flush();
      currentName = heading[2].trim();
      buffer = [];
    } else if (currentName) {
      buffer.push(line);
    }
  }
  flush();
  return map;
}

export function BibleDirectoryTab({
  kind,
  entries,
  onReadFile,
  onOpenEntity,
  onCreateEntity,
  onDeleteEntity,
  onOpenFullFile,
  onFetchIgnored,
  onRestoreIgnored
}: BibleDirectoryTabProps) {
  const [query, setQuery] = useState('');
  const [snippets, setSnippets] = useState<ParsedSnippetMap>({});
  const [loading, setLoading] = useState(false);
  const [ignoredList, setIgnoredList] = useState<Array<{ name: string; key: string }>>([]);
  const [ignoredOpen, setIgnoredOpen] = useState(false);

  const loadIgnored = useCallback(async () => {
    if (!onFetchIgnored) return;
    try {
      const res = await onFetchIgnored();
      setIgnoredList(res?.ignored?.[kind] || []);
    } catch {
      setIgnoredList([]);
    }
  }, [onFetchIgnored, kind]);

  useEffect(() => {
    void loadIgnored();
  }, [loadIgnored]);

  const isCharacters = kind === 'characters';
  const filePath = isCharacters ? 'story-bible/characters.md' : 'story-bible/locations.md';
  const title = isCharacters ? 'Characters' : 'Locations';
  const singular = isCharacters ? 'Character' : 'Location';
  const Icon = isCharacters ? User : MapPin;
  const iconColor = isCharacters ? 'var(--accent-hover)' : 'var(--cyan)';

  const loadSnippets = useCallback(async () => {
    setLoading(true);
    try {
      const res = await onReadFile(filePath);
      setSnippets(extractEntrySnippets(res?.content || ''));
    } catch {
      setSnippets({});
    } finally {
      setLoading(false);
    }
  }, [onReadFile, filePath]);

  const entriesSignature = useMemo(
    () => entries.map((e) => `${e.name}:${e.wordCount}`).join('|'),
    [entries]
  );

  useEffect(() => {
    void loadSnippets();
  }, [loadSnippets, entriesSignature]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => {
      const snippet = snippets[entry.name.toLowerCase()] || '';
      return entry.name.toLowerCase().includes(q) || snippet.toLowerCase().includes(q);
    });
  }, [entries, query, snippets]);

  return (
    <div
      className="h-full w-full flex flex-col min-w-0"
      style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
    >
      {/* Toolbar */}
      <div
        className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2.5 shrink-0"
        style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-4 h-4 shrink-0" style={{ color: iconColor }} />
          <h2 className="text-sm font-semibold">{title}</h2>
          <span
            className="text-[11px] tabular-nums px-1.5 py-0.5 rounded-full border"
            style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            {entries.length}
          </span>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search
              className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{ color: 'var(--text-muted)' }}
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Filter ${title.toLowerCase()}…`}
              className="pl-7 pr-6 py-1 rounded-md border text-xs outline-none w-44 sm:w-52 focus:border-[var(--accent)]"
              style={{
                background: 'var(--bg-input)',
                borderColor: 'var(--border-strong)',
                color: 'var(--text-primary)'
              }}
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 opacity-60 hover:opacity-100"
                aria-label="Clear filter"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void loadSnippets()}
            title="Refresh entries"
            className="p-1.5 rounded-md border hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            onClick={() => onOpenFullFile(filePath)}
            title={`Open full ${filePath}`}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-xs hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border-strong)', color: 'var(--text-secondary)' }}
          >
            <FileText className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Open full file</span>
          </button>

          <button
            type="button"
            onClick={() => onCreateEntity(kind)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New {singular}</span>
          </button>
        </div>
      </div>

      {/* Cards Grid */}
      <div className="flex-1 min-h-0 overflow-y-auto p-5">
        {loading && entries.length === 0 ? (
          <div className="h-40 flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading {title.toLowerCase()}…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="max-w-md mx-auto py-16 text-center space-y-3">
            <Icon className="w-10 h-10 mx-auto opacity-35" style={{ color: iconColor }} />
            <div className="text-sm font-semibold">
              {entries.length === 0 ? `No ${title.toLowerCase()} yet` : `No matching ${title.toLowerCase()}`}
            </div>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {entries.length === 0
                ? `Create your first ${singular.toLowerCase()} to start building your Story Bible.`
                : `Try clearing your search filter "${query}".`}
            </p>
            {entries.length === 0 && (
              <button
                type="button"
                onClick={() => onCreateEntity(kind)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md text-xs font-medium"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New {singular}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 max-w-6xl mx-auto">
            {filtered.map((entry) => {
              const snippet = snippets[entry.name.toLowerCase()] || '';
              return (
                <div
                  key={entry.id}
                  onClick={() => onOpenEntity(kind, entry.name)}
                  className="group rounded-xl border p-3.5 cursor-pointer transition-all hover:border-[var(--accent)] hover:bg-[var(--bg-elevated)] flex flex-col gap-2 min-h-[108px]"
                  style={{
                    background: 'var(--bg-panel)',
                    borderColor: 'var(--border)'
                  }}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Icon className="w-4 h-4 shrink-0" style={{ color: iconColor }} />
                      <span className="text-xs font-semibold truncate">{entry.name}</span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className="text-[10px] tabular-nums group-hover:hidden"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {entry.wordCount}w
                      </span>
                      <button
                        type="button"
                        title={`Delete ${entry.name} (with backup)`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (
                            window.confirm(
                              `Delete ${singular.toLowerCase()} "${entry.name}" from ${filePath}?\nA safety backup will be saved first.`
                            )
                          ) {
                            onDeleteEntity(kind, entry.name).catch((err) =>
                              window.alert(err?.message || 'Delete failed')
                            );
                          }
                        }}
                        className="hidden group-hover:inline-flex p-1 rounded hover:bg-[var(--bg-hover)] hover:text-red-400"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                  <p
                    className="text-[11px] leading-relaxed line-clamp-3 flex-1"
                    style={{ color: snippet ? 'var(--text-secondary)' : 'var(--text-muted)' }}
                  >
                    {snippet || `Click to view or edit ${entry.name}.`}
                  </p>
                </div>
              );
            })}
          </div>
        )}

        {ignoredList.length > 0 && (
          <div
            className="max-w-6xl mx-auto mt-6 rounded-xl border overflow-hidden"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
          >
            <button
              type="button"
              onClick={() => setIgnoredOpen((v) => !v)}
              className="w-full px-3.5 py-2 flex items-center justify-between text-xs hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                {ignoredOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                Dismissed {title} ({ignoredList.length})
              </span>
              <span className="text-[10px] opacity-70">Hidden from planning Quick-Add flags</span>
            </button>
            {ignoredOpen && (
              <div className="px-3.5 pb-3 pt-1 flex flex-wrap gap-1.5 border-t" style={{ borderColor: 'var(--border)' }}>
                {ignoredList.map((item) => (
                  <span
                    key={item.key}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px]"
                    style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
                  >
                    <span>{item.name}</span>
                    {onRestoreIgnored && (
                      <button
                        type="button"
                        title={`Restore ${item.name} to planning Quick-Add checks`}
                        onClick={async () => {
                          const res = await onRestoreIgnored(kind, item.name);
                          setIgnoredList(res?.ignored?.[kind] || []);
                        }}
                        className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--accent-hover)' }}
                      >
                        <RotateCcw className="w-3 h-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
