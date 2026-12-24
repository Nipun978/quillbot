import { useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Layers,
  Pencil,
  Search,
  Trash2,
  Upload
} from 'lucide-react';
import type { ChapterEntry, RagStatus, WorkspaceFileNode, WorkspaceTree } from '../../types/ide';

interface FileExplorerProps {
  tree: WorkspaceTree | null;
  activeFilePath: string | null;
  isPaid: boolean;
  onOpenFile: (relPath: string, jumpBeatNum?: number) => void;
  onCreateFile: (relPath: string) => Promise<void>;
  onCreateChapter: (chapterNum: number) => Promise<void>;
  onRenameChapter?: (chapterNum: number, newTitle: string) => Promise<void>;
  onRenameEntry: (oldPath: string, newPath: string) => Promise<void>;
  onDeleteEntry: (relPath: string) => Promise<void>;
  onUploadReference: (filename: string, content: string) => Promise<void>;
  onExportChapter: (chapterNum: number) => void;
  onTriggerCommand: (cmd: string) => void;
}

function RagBadge({ status }: { status?: RagStatus }) {
  if (!status || status === 'untracked') return null;
  if (status === 'indexed') {
    return (
      <span
        title="Indexed in LanceDB Hybrid RAG"
        className="w-1.5 h-1.5 rounded-full shrink-0"
        style={{ background: 'var(--success)' }}
      />
    );
  }
  if (status === 'omitted-free-tier') {
    return (
      <span
        title="Omitted from RAG on Free Tier (upgrade to Paid tier for custom lore & references)"
        className="text-[9px] px-1 rounded shrink-0 border"
        style={{
          background: 'var(--warn-bg)',
          borderColor: 'var(--warn-border)',
          color: 'var(--warn-text)'
        }}
      >
        Paid
      </span>
    );
  }
  return (
    <span
      title="Modified / pending LanceDB sync"
      className="w-1.5 h-1.5 rounded-full shrink-0 bg-amber-400"
    />
  );
}

function filterNodes(nodes: WorkspaceFileNode[], query: string): WorkspaceFileNode[] {
  if (!query) return nodes;
  const q = query.toLowerCase();
  const out: WorkspaceFileNode[] = [];
  for (const node of nodes) {
    if (node.type === 'file') {
      if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
        out.push(node);
      }
    } else {
      const children = filterNodes(node.children || [], query);
      if (children.length > 0 || node.name.toLowerCase().includes(q)) {
        out.push({ ...node, children });
      }
    }
  }
  return out;
}

export function FileExplorer({
  tree,
  activeFilePath,
  isPaid,
  onOpenFile,
  onCreateFile,
  onCreateChapter,
  onRenameChapter,
  onRenameEntry,
  onDeleteEntry,
  onUploadReference,
  onExportChapter,
  onTriggerCommand
}: FileExplorerProps) {
  const [search, setSearch] = useState('');
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [expandedChapters, setExpandedChapters] = useState<Record<number, boolean>>({ 1: true });
  const [creatingIn, setCreatingIn] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renamingChapterNum, setRenamingChapterNum] = useState<number | null>(null);
  const [chapterTitleDraft, setChapterTitleDraft] = useState('');
  const submittingChapterRenameRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const submittingCreateRef = useRef(false);
  const submittingRenameRef = useRef(false);

  const toggleSection = (key: string) =>
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  const toggleDir = (p: string) =>
    setExpandedDirs((prev) => ({ ...prev, [p]: !prev[p] }));

  const filteredBible = useMemo(() => filterNodes(tree?.storyBible || [], search), [tree?.storyBible, search]);
  const filteredCondensed = useMemo(() => filterNodes(tree?.condensed || [], search), [tree?.condensed, search]);
  const filteredExports = useMemo(() => filterNodes(tree?.exports || [], search), [tree?.exports, search]);

  const filteredDirectives = useMemo(() => {
    const items = [
      ...(tree?.instructionsFile ? [tree.instructionsFile] : []),
      ...(tree?.authorTasteFile ? [tree.authorTasteFile] : [])
    ];
    return filterNodes(items, search);
  }, [tree?.instructionsFile, tree?.authorTasteFile, search]);

  const filteredChapters = useMemo(() => {
    const chs = tree?.chapters || [];
    if (!search.trim()) return chs;
    const q = search.toLowerCase();
    return chs.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        c.dirName.toLowerCase().includes(q) ||
        c.files.some((f) => f.name.toLowerCase().includes(q))
    );
  }, [tree?.chapters, search]);

  const handleConfirmCreate = async () => {
    if (submittingCreateRef.current) return;
    const trimmed = newName.trim();
    if (!trimmed || !creatingIn) {
      setCreatingIn(null);
      setNewName('');
      return;
    }
    submittingCreateRef.current = true;
    const targetName = /\.(md|txt)$/i.test(trimmed) ? trimmed : `${trimmed}.md`;
    const fullRel = creatingIn === '.' ? targetName : `${creatingIn}/${targetName}`;
    try {
      await onCreateFile(fullRel);
      setCreatingIn(null);
      setNewName('');
    } catch (err: any) {
      window.alert(err?.message || 'Failed to create file');
    } finally {
      submittingCreateRef.current = false;
    }
  };

  const handleConfirmRename = async () => {
    if (submittingRenameRef.current) return;
    const trimmed = renameValue.trim();
    if (!trimmed || !renamingPath) {
      setRenamingPath(null);
      return;
    }
    const parent = renamingPath.includes('/') ? renamingPath.slice(0, renamingPath.lastIndexOf('/')) : '';
    const newRel = parent ? `${parent}/${trimmed}` : trimmed;
    if (newRel === renamingPath) {
      setRenamingPath(null);
      return;
    }
    submittingRenameRef.current = true;
    try {
      await onRenameEntry(renamingPath, newRel);
      setRenamingPath(null);
    } catch (err: any) {
      window.alert(err?.message || 'Failed to rename');
    } finally {
      submittingRenameRef.current = false;
    }
  };

  const handleDelete = async (relPath: string) => {
    const confirmed = window.confirm(
      `Delete "${relPath}"?\nA timestamped safety backup will be saved in .quillbot/backups/ before deletion.`
    );
    if (!confirmed) return;
    try {
      await onDeleteEntry(relPath);
    } catch (err: any) {
      window.alert(err?.message || 'Delete failed');
    }
  };

  const handleAddChapter = async () => {
    const existingNums = (tree?.chapters || []).map((c) => c.num);
    const nextNum = existingNums.length > 0 ? Math.max(...existingNums) + 1 : 1;
    try {
      await onCreateChapter(nextNum);
      setExpandedChapters((prev) => ({ ...prev, [nextNum]: true }));
    } catch (err: any) {
      window.alert(err?.message || 'Failed to create chapter');
    }
  };

  const handleRefUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      const text = await file.text();
      try {
        await onUploadReference(file.name, text);
      } catch (err: any) {
        window.alert(err?.message || `Failed to upload ${file.name}`);
      }
    }
    e.target.value = '';
  };

  const renderFileNodes = (nodes: WorkspaceFileNode[], depth = 0) => {
    return nodes.map((node) => {
      if (node.type === 'dir') {
        const isOpen = search.trim() ? true : (expandedDirs[node.path] ?? depth === 0);
        return (
          <div key={node.path}>
            <div
              className="group flex items-center justify-between px-2 py-1 rounded cursor-pointer text-xs hover:bg-[var(--bg-hover)]"
              style={{ paddingLeft: `${8 + depth * 12}px`, color: 'var(--text-secondary)' }}
              onClick={() => toggleDir(node.path)}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {isOpen ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                {isOpen ? <FolderOpen className="w-3.5 h-3.5 shrink-0 text-amber-400/80" /> : <Folder className="w-3.5 h-3.5 shrink-0 text-amber-400/80" />}
                <span className="truncate font-medium">{node.name}</span>
              </div>
              <div className="hidden group-hover:flex items-center gap-0.5">
                <button
                  type="button"
                  title="New file inside folder"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedDirs((prev) => ({ ...prev, [node.path]: true }));
                    setCreatingIn(node.path);
                    setNewName('');
                  }}
                  className="p-0.5 rounded hover:bg-[var(--bg-elevated)]"
                >
                  <FilePlus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  title="Delete folder (backs up contained files)"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDelete(node.path);
                  }}
                  className="p-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-red-400"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            </div>
            {isOpen && (
              <div>
                {creatingIn === node.path && (
                  <div className="px-2 py-1" style={{ paddingLeft: `${20 + depth * 12}px` }}>
                    <input
                      autoFocus
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleConfirmCreate();
                        if (e.key === 'Escape') setCreatingIn(null);
                      }}
                      onBlur={handleConfirmCreate}
                      placeholder="filename.md"
                      className="w-full px-1.5 py-0.5 text-xs rounded border outline-none"
                      style={{
                        background: 'var(--bg-input)',
                        borderColor: 'var(--accent)',
                        color: 'var(--text-primary)'
                      }}
                    />
                  </div>
                )}
                {renderFileNodes(node.children || [], depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const isActive = activeFilePath === node.path;
      const isRenaming = renamingPath === node.path;

      return (
        <div
          key={node.path}
          onClick={() => !isRenaming && onOpenFile(node.path)}
          className="group flex items-center justify-between px-2 py-1 rounded cursor-pointer text-xs transition-colors"
          style={{
            paddingLeft: `${12 + depth * 12}px`,
            background: isActive ? 'var(--accent-soft)' : 'transparent',
            color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)'
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: isActive ? 'var(--accent-hover)' : 'var(--text-muted)' }} />
            {isRenaming ? (
              <input
                autoFocus
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConfirmRename();
                  if (e.key === 'Escape') setRenamingPath(null);
                }}
                onBlur={handleConfirmRename}
                className="w-full px-1 py-0.2 text-xs rounded border outline-none"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--accent)' }}
              />
            ) : (
              <span className="truncate">{node.name}</span>
            )}
          </div>

          <div className="flex items-center gap-1.5 ml-1 shrink-0">
            {Boolean(node.wordCount) && (
              <span className="text-[10px] tabular-nums group-hover:hidden" style={{ color: 'var(--text-muted)' }}>
                {node.wordCount} {node.wordCount === 1 ? 'word' : 'words'}
              </span>
            )}
            <RagBadge status={node.ragStatus} />
            <div className="hidden group-hover:flex items-center gap-0.5">
              <button
                type="button"
                title="Rename"
                onClick={(e) => {
                  e.stopPropagation();
                  setRenamingPath(node.path);
                  setRenameValue(node.name);
                }}
                className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
              >
                <Pencil className="w-3 h-3" />
              </button>
              <button
                type="button"
                title="Delete (with backup)"
                onClick={(e) => {
                  e.stopPropagation();
                  handleDelete(node.path);
                }}
                className="p-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-red-400"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          </div>
        </div>
      );
    });
  };

  const handleConfirmChapterRename = async () => {
    if (submittingChapterRenameRef.current) return;
    const chNum = renamingChapterNum;
    const trimmed = chapterTitleDraft.trim();
    if (!chNum || !trimmed || !onRenameChapter) {
      setRenamingChapterNum(null);
      return;
    }
    submittingChapterRenameRef.current = true;
    try {
      await onRenameChapter(chNum, trimmed);
      setRenamingChapterNum(null);
    } catch (err: any) {
      window.alert(err?.message || 'Failed to rename chapter');
    } finally {
      submittingChapterRenameRef.current = false;
    }
  };

  const renderChapterCard = (ch: ChapterEntry) => {
    const isExpanded = search.trim() ? true : (expandedChapters[ch.num] ?? ch.num === tree?.activeChapter);
    const isRenamingCh = renamingChapterNum === ch.num;

    return (
      <div key={ch.dirName} className="mb-1">
        <div
          onClick={() => {
            if (isRenamingCh) return;
            setExpandedChapters((prev) => ({ ...prev, [ch.num]: !isExpanded }));
          }}
          className="group flex items-center justify-between px-2 py-1 rounded cursor-pointer text-xs hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-primary)' }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {isExpanded ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
            {isRenamingCh ? (
              <input
                autoFocus
                value={chapterTitleDraft}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setChapterTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleConfirmChapterRename();
                  if (e.key === 'Escape') setRenamingChapterNum(null);
                }}
                onBlur={handleConfirmChapterRename}
                className="w-full min-w-0 px-1.5 py-0.5 rounded border text-xs outline-none"
                style={{ background: 'var(--bg-input)', borderColor: 'var(--accent)', color: 'var(--text-primary)' }}
              />
            ) : (
              <span className="font-medium truncate">
                Ch {ch.num}: {ch.title !== `Chapter ${ch.num}` ? ch.title : ch.dirName}
              </span>
            )}
          </div>
          {!isRenamingCh && (
            <div className="flex items-center gap-1 ml-1 shrink-0">
              <span className="text-[10px] tabular-nums shrink-0 group-hover:hidden" style={{ color: 'var(--text-muted)' }}>
                {ch.proseWords > 0
                  ? `${ch.proseWords} ${ch.proseWords === 1 ? 'word' : 'words'}`
                  : `${ch.plannedBeats.length} ${ch.plannedBeats.length === 1 ? 'beat' : 'beats'}`}
              </span>
              {onRenameChapter && (
                <button
                  type="button"
                  title={`Rename Chapter ${ch.num}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenamingChapterNum(ch.num);
                    setChapterTitleDraft(ch.title !== `Chapter ${ch.num}` ? ch.title : '');
                  }}
                  className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-hover)]"
                >
                  <Pencil className="w-3 h-3" />
                </button>
              )}
              <button
                type="button"
                title={`Export Chapter ${ch.num}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onExportChapter(ch.num);
                }}
                className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-[var(--cyan)]"
              >
                <Download className="w-3 h-3" />
              </button>
              <button
                type="button"
                title={`Delete ${ch.dirName} folder (backs up files)`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDelete(ch.path);
                }}
                className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-red-400"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          )}
        </div>

        {isExpanded && (
          <div className="pl-3 space-y-0.5 mt-0.5">
            {renderFileNodes(ch.files, 1)}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      className="h-full flex flex-col select-none border-r"
      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
    >
      {/* Explorer Header */}
      <div className="px-3 py-2 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
        <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
          Novel Explorer
        </span>
      </div>

      {/* Search */}
      <div className="px-2 py-1.5 border-b" style={{ borderColor: 'var(--border)' }}>
        <div
          className="flex items-center gap-1.5 px-2 py-1 rounded border"
          style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
        >
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter files & chapters…"
            className="w-full bg-transparent text-xs outline-none"
            style={{ color: 'var(--text-primary)' }}
          />
        </div>
      </div>

      {/* Tree Content */}
      <div className="flex-1 overflow-y-auto px-1.5 py-2 space-y-3">
        {/* Manuscript Chapters */}
        <div>
          <div className="flex items-center justify-between px-1.5 py-1">
            <button
              type="button"
              onClick={() => toggleSection('chapters')}
              className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {collapsedSections.chapters ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              <Layers className="w-3 h-3" style={{ color: 'var(--cyan)' }} />
              <span>Manuscript</span>
            </button>
            <button
              type="button"
              onClick={handleAddChapter}
              title="Create Next Chapter"
              className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-muted)' }}
            >
              <FolderPlus className="w-3 h-3" />
            </button>
          </div>
          {!collapsedSections.chapters && (
            <div className="mt-0.5">
              {filteredChapters.length > 0 ? (
                filteredChapters.map(renderChapterCard)
              ) : search.trim() ? (
                <div className="px-3 py-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No matching chapters.
                </div>
              ) : (
                <div className="px-3 py-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No chapters yet. Click + or run <code>/plan 1</code>.
                </div>
              )}
            </div>
          )}
        </div>

        {/* Story Bible */}
        <div>
          <div className="flex items-center justify-between px-1.5 py-1">
            <button
              type="button"
              onClick={() => toggleSection('bible')}
              className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {collapsedSections.bible ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              <BookMarked className="w-3 h-3" style={{ color: 'var(--accent)' }} />
              <span>Story Bible</span>
            </button>
            <div className="flex items-center gap-1">
              {isPaid && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".md,.txt"
                    multiple
                    className="hidden"
                    onChange={handleRefUploadChange}
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    title="Upload reference file to story-bible/references/"
                    className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Upload className="w-3 h-3" />
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  setCollapsedSections((p) => ({ ...p, bible: false }));
                  setCreatingIn('story-bible');
                  setNewName('');
                }}
                title="New Story Bible File"
                className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <FilePlus className="w-3 h-3" />
              </button>
            </div>
          </div>

          {!collapsedSections.bible && (
            <div className="mt-0.5">
              {creatingIn === 'story-bible' && (
                <div className="px-3 py-1">
                  <input
                    autoFocus
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleConfirmCreate();
                      if (e.key === 'Escape') setCreatingIn(null);
                    }}
                    onBlur={handleConfirmCreate}
                    placeholder="e.g. magic-system.md"
                    className="w-full px-1.5 py-0.5 text-xs rounded border outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--accent)' }}
                  />
                </div>
              )}
              {filteredBible.length > 0 ? (
                renderFileNodes(filteredBible)
              ) : search.trim() ? (
                <div className="px-3 py-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No matching Story Bible files.
                </div>
              ) : (
                <div className="px-3 py-2 text-xs space-y-1.5" style={{ color: 'var(--text-muted)' }}>
                  <div>No Story Bible files yet.</div>
                  <button
                    type="button"
                    onClick={() => onTriggerCommand('/init')}
                    className="text-xs font-medium underline"
                    style={{ color: 'var(--accent-hover)' }}
                  >
                    Run /init Story Bible Generator
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Condensed Horizon */}
        <div>
          <button
            type="button"
            onClick={() => toggleSection('condensed')}
            className="w-full flex items-center gap-1 px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider"
            style={{ color: 'var(--text-secondary)' }}
          >
            {collapsedSections.condensed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            <Database className="w-3 h-3" style={{ color: 'var(--success)' }} />
            <span>Condensed Horizon</span>
          </button>
          {!collapsedSections.condensed && (
            <div className="mt-0.5">
              {filteredCondensed.length > 0 ? (
                renderFileNodes(filteredCondensed)
              ) : search.trim() ? (
                <div className="px-3 py-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                  No matching condensed files.
                </div>
              ) : (
                <div className="px-3 py-1 text-xs" style={{ color: 'var(--text-muted)' }}>
                  Generated automatically during /plan and /write.
                </div>
              )}
            </div>
          )}
        </div>

        {/* Prose Directives */}
        {filteredDirectives.length > 0 && (
          <div>
            <div className="px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
              Prose Directives
            </div>
            {renderFileNodes(filteredDirectives)}
          </div>
        )}

        {/* Exports */}
        {filteredExports.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => toggleSection('exports')}
              className="w-full flex items-center gap-1 px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {collapsedSections.exports ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              <span>Exports</span>
            </button>
            {!collapsedSections.exports && <div className="mt-0.5">{renderFileNodes(filteredExports)}</div>}
          </div>
        )}
      </div>
    </aside>
  );
}
