import { useMemo, useRef, useState } from 'react';
import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  Database,
  Download,
  Feather,
  FilePlus,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  MapPin,
  Maximize2,
  Network,
  Pencil,
  Plus,
  Route,
  Trash2,
  Upload,
  User,
  Wand2
} from 'lucide-react';
import type { BibleEntityKind, ChapterEntry, RagStatus, WorkspaceFileNode, WorkspaceTree } from '../../types/ide';

interface FileExplorerProps {
  tree: WorkspaceTree | null;
  activeFilePath: string | null;
  isPaid: boolean;
  onOpenFile: (relPath: string, jumpBeatNum?: number) => void;
  onOpenMemory?: () => void;
  onOpenBibleGraph?: () => void;
  onOpenBibleEntity?: (kind: BibleEntityKind, name: string) => void;
  onOpenBibleDirectory?: (kind: BibleEntityKind) => void;
  onCreateBibleEntity?: (kind: BibleEntityKind) => void;
  onDeleteBibleEntity?: (kind: BibleEntityKind, name: string) => Promise<void>;
  onCreateFile: (relPath: string) => Promise<void>;
  onCreateChapter: (chapterNum: number) => Promise<void>;
  onOpenChapterWizard?: (chapterNum: number, mode: 'new' | 'resume') => void;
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

export function FileExplorer({
  tree,
  activeFilePath,
  isPaid,
  onOpenFile,
  onOpenMemory,
  onOpenBibleGraph,
  onOpenBibleEntity,
  onOpenBibleDirectory,
  onCreateBibleEntity,
  onDeleteBibleEntity,
  onCreateFile,
  onCreateChapter,
  onOpenChapterWizard,
  onRenameChapter,
  onRenameEntry,
  onDeleteEntry,
  onUploadReference,
  onExportChapter,
  onTriggerCommand
}: FileExplorerProps) {
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({
    directives: true
  });
  const [expandedBibleTile, setExpandedBibleTile] = useState<string | null>(null);
  const [bottomMaxPx, setBottomMaxPx] = useState<number | null>(null);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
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

  const filteredBible = useMemo(
    () =>
      (tree?.storyBible || []).filter(
        (n) => !(n.type === 'file' && (n.path === 'story-bible/characters.md' || n.path === 'story-bible/locations.md'))
      ),
    [tree?.storyBible]
  );

  const filteredCharacters = useMemo(() => tree?.characters?.entries || [], [tree?.characters?.entries]);
  const filteredLocations = useMemo(() => tree?.locations?.entries || [], [tree?.locations?.entries]);
  const filteredExports = useMemo(() => tree?.exports || [], [tree?.exports]);
  const filteredDirectives = useMemo(
    () => [
      ...(tree?.instructionsFile ? [tree.instructionsFile] : []),
      ...(tree?.authorTasteFile ? [tree.authorTasteFile] : [])
    ],
    [tree?.instructionsFile, tree?.authorTasteFile]
  );
  const filteredChapters = useMemo(() => tree?.chapters || [], [tree?.chapters]);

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
    if (onOpenChapterWizard) {
      onOpenChapterWizard(nextNum, 'new');
      setExpandedChapters((prev) => ({ ...prev, [nextNum]: true }));
      return;
    }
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
        const isOpen = expandedDirs[node.path] ?? depth === 0;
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
    const isExpanded = expandedChapters[ch.num] ?? ch.num === tree?.activeChapter;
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
              {onOpenChapterWizard && (
                <button
                  type="button"
                  title={`Open Chapter ${ch.num} in Wizard`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenChapterWizard(ch.num, 'resume');
                  }}
                  className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-hover)]"
                >
                  <Wand2 className="w-3 h-3" />
                </button>
              )}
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

  const startBottomResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const minPx = 72;
    const maxPx = Math.max(minPx, Math.min(Math.floor(rect.height * 0.48), 385));

    const onMove = (moveEvent: MouseEvent) => {
      const nextHeight = Math.max(minPx, Math.min(maxPx, Math.round(rect.bottom - moveEvent.clientY)));
      setBottomMaxPx(nextHeight);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <aside
      className="h-full flex flex-col select-none border-r"
      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
    >
      {/* Explorer Header */}
      <div className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0" style={{ borderColor: 'var(--border)' }}>
        <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
          Novel Explorer
        </span>
      </div>

      {/* Auto-Fit Bottom-Pinned Split: Manuscript fills space, Bottom Dock hugs content at bottom */}
      <div ref={splitContainerRef} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto px-1.5 py-2 space-y-3">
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
                ) : (
                  <div className="px-3 py-1.5 text-xs" style={{ color: 'var(--text-muted)' }}>
                    No chapters yet. Click + or run <code>/plan 1</code>.
                  </div>
                )}
              </div>
            )}
          </div>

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

        {/* Drag handle (double-click resets to auto-fit height) */}
        <div
          onMouseDown={startBottomResize}
          onDoubleClick={() => setBottomMaxPx(null)}
          className="h-1.5 shrink-0 cursor-row-resize flex items-center justify-center transition-colors hover:bg-[var(--accent)]"
          style={{ background: 'var(--border)' }}
          title="Drag to resize (double-click to auto-fit content)"
        >
          <span className="w-8 h-0.5 rounded-full opacity-50" style={{ background: 'var(--text-muted)' }} />
        </div>

        {/* Bottom Dock: Hugs visible content snugly at the bottom, capped at ~48% / 385px */}
        <div
          className="shrink-0 overflow-y-auto px-1.5 py-2 space-y-2"
          style={{
            background: 'var(--bg-panel)',
            maxHeight: bottomMaxPx !== null ? `min(${bottomMaxPx}px, 48%, 385px)` : 'min(48%, 385px)'
          }}
        >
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
              {onOpenBibleGraph && (
                <button
                  type="button"
                  onClick={onOpenBibleGraph}
                  title="Open Story Bible Graph (characters, locations & relationships)"
                  className="p-0.5 rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: activeFilePath === 'story-bible#graph' ? 'var(--accent)' : 'var(--text-muted)' }}
                >
                  <Network className="w-3 h-3" />
                </button>
              )}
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
            <div className="mt-1 space-y-1.5 px-1">
              {creatingIn === 'story-bible' && (
                <div className="py-0.5">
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
                    className="w-full px-1.5 py-1 text-xs rounded border outline-none"
                    style={{ background: 'var(--bg-input)', borderColor: 'var(--accent)' }}
                  />
                </div>
              )}

              {/* Compact 2x2 Grid (Single sleek row per tile) */}
              <div className="grid grid-cols-2 gap-1">
                {/* Characters Tile */}
                <div
                  onClick={() => setExpandedBibleTile((prev) => (prev === 'characters' ? null : 'characters'))}
                  title="Characters (click to expand list)"
                  className="group flex items-center justify-between gap-1 px-2 py-1.5 rounded-md border cursor-pointer transition-colors hover:bg-[var(--bg-hover)] min-w-0"
                  style={{
                    background: expandedBibleTile === 'characters' ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                    borderColor: expandedBibleTile === 'characters' ? 'var(--accent)' : 'var(--border)'
                  }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <User className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                    <span className="text-[11px] font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                      Characters
                    </span>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {tree?.characters?.entries?.length || 0}
                    </span>
                    {onCreateBibleEntity && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCreateBibleEntity('characters');
                        }}
                        title="Create New Character"
                        className="p-0.5 rounded hover:bg-[var(--bg-panel)]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    )}
                    <RagBadge status={tree?.characters?.ragStatus} />
                  </div>
                </div>

                {/* Locations Tile */}
                <div
                  onClick={() => setExpandedBibleTile((prev) => (prev === 'locations' ? null : 'locations'))}
                  title="Locations (click to expand list)"
                  className="group flex items-center justify-between gap-1 px-2 py-1.5 rounded-md border cursor-pointer transition-colors hover:bg-[var(--bg-hover)] min-w-0"
                  style={{
                    background: expandedBibleTile === 'locations' ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                    borderColor: expandedBibleTile === 'locations' ? 'var(--accent)' : 'var(--border)'
                  }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <MapPin className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--cyan)' }} />
                    <span className="text-[11px] font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                      Locations
                    </span>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {tree?.locations?.entries?.length || 0}
                    </span>
                    {onCreateBibleEntity && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onCreateBibleEntity('locations');
                        }}
                        title="Create New Location"
                        className="p-0.5 rounded hover:bg-[var(--bg-panel)]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    )}
                    <RagBadge status={tree?.locations?.ragStatus} />
                  </div>
                </div>

                {/* Plot Overview, World & Lore, and any extra Story Bible files/folders */}
                {[...filteredBible]
                  .sort((a, b) => {
                    const rank = (n: WorkspaceFileNode) => {
                      if (n.path === 'story-bible/plot-overview.md') return 0;
                      if (n.path === 'story-bible/world-and-lore.md') return 1;
                      return n.type === 'file' ? 2 : 3;
                    };
                    return rank(a) - rank(b);
                  })
                  .map((node) => {
                    const isPlot = node.path === 'story-bible/plot-overview.md';
                    const isWorld = node.path === 'story-bible/world-and-lore.md';
                    const isDir = node.type === 'dir';
                    const isActive = isDir
                      ? expandedBibleTile === node.path
                      : activeFilePath === node.path;

                    const displayLabel = isPlot
                      ? 'Plot Overview'
                      : isWorld
                        ? 'World & Lore'
                        : node.name
                            .replace(/\.(md|txt)$/i, '')
                            .replace(/[-_]+/g, ' ')
                            .replace(/\b\w/g, (c) => c.toUpperCase());

                    const TileIcon = isPlot
                      ? Route
                      : isWorld
                        ? Globe
                        : isDir
                          ? (isActive ? FolderOpen : Folder)
                          : FileText;
                    const iconColor = isPlot
                      ? 'var(--success)'
                      : isWorld
                        ? 'var(--accent-hover)'
                        : isDir
                          ? '#fbbf24'
                          : 'var(--text-secondary)';

  return (
                      <div
                        key={node.path}
                        onClick={() => {
                          if (isDir) {
                            setExpandedBibleTile((prev) => (prev === node.path ? null : node.path));
                          } else {
                            onOpenFile(node.path);
                          }
                        }}
                        title={`${displayLabel} (${node.path}${node.wordCount ? ` · ${node.wordCount}w` : ''})`}
                        className="group flex items-center justify-between gap-1 px-2 py-1.5 rounded-md border cursor-pointer transition-colors hover:bg-[var(--bg-hover)] min-w-0"
                        style={{
                          background: isActive ? 'var(--accent-soft)' : 'var(--bg-elevated)',
                          borderColor: isActive ? 'var(--accent)' : 'var(--border)'
                        }}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <TileIcon className="w-3.5 h-3.5 shrink-0" style={{ color: iconColor }} />
                          <span className="text-[11px] font-medium truncate" style={{ color: 'var(--text-primary)' }}>
                            {displayLabel}
                          </span>
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          {isDir ? (
                            <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>
                              {node.children?.length || 0}
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                title={`Delete ${node.name} (with backup)`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDelete(node.path);
                                }}
                                className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-panel)] hover:text-red-400"
                              >
                                <Trash2 className="w-2.5 h-2.5" />
                              </button>
                              <RagBadge status={node.ragStatus} />
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })}
              </div>

              {/* Expanded Drawer for Characters / Locations / Story Bible Folder */}
              {expandedBibleTile === 'characters' && (
                <div
                  className="rounded-lg border p-1 space-y-0.5"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center justify-between px-1.5 py-0.5">
                    <span className="text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                      {filteredCharacters.length} Character{filteredCharacters.length === 1 ? '' : 's'}
                    </span>
                    {onOpenBibleDirectory && (
                      <button
                        type="button"
                        onClick={() => onOpenBibleDirectory('characters')}
                        title="Expanded view — open all characters in center pane"
                        aria-label="Open all characters in center pane"
                        className="p-1 rounded-md hover:bg-[var(--bg-hover)] transition-colors"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Maximize2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  <div className="space-y-0.5 max-h-[84px] overflow-y-auto">
                  {filteredCharacters.length > 0 ? (
                    filteredCharacters.map((entry) => {
                      const entityKey = `story-bible/characters.md#${entry.name}`;
                      const isActive = activeFilePath === entityKey;
  return (
                        <div
                          key={entry.id}
                          onClick={() => onOpenBibleEntity?.('characters', entry.name)}
                          className="group flex items-center justify-between px-2 py-1 rounded cursor-pointer text-xs transition-colors"
                          style={{
                            background: isActive ? 'var(--accent-soft)' : 'transparent',
                            color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)'
                          }}
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            <User className="w-3 h-3 shrink-0" style={{ color: isActive ? 'var(--accent-hover)' : 'var(--text-muted)' }} />
                            <span className="truncate">{entry.name}</span>
                          </div>
                          <div className="flex items-center gap-1.5 ml-1 shrink-0">
                            <span className="text-[10px] tabular-nums group-hover:hidden" style={{ color: 'var(--text-muted)' }}>
                              {entry.wordCount}w
                            </span>
                            {onDeleteBibleEntity && (
                              <button
                                type="button"
                                title={`Delete ${entry.name} (with backup)`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (window.confirm(`Delete character "${entry.name}" from characters.md?\nA safety backup will be saved first.`)) {
                                    onDeleteBibleEntity('characters', entry.name).catch((err) =>
                                      window.alert(err?.message || 'Delete failed')
                                    );
                                  }
                                }}
                                className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-red-400"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      No characters yet — click + on Characters.
                    </div>
                  )}
                  </div>
                </div>
              )}

              {expandedBibleTile === 'locations' && (
                <div
                  className="rounded-lg border p-1 space-y-0.5"
                  style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                >
                  <div className="flex items-center justify-between px-1.5 py-0.5">
                    <span className="text-[10px] font-medium uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                      {filteredLocations.length} Location{filteredLocations.length === 1 ? '' : 's'}
                    </span>
                    {onOpenBibleDirectory && (
                      <button
                        type="button"
                        onClick={() => onOpenBibleDirectory('locations')}
                        title="Expanded view — open all locations in center pane"
                        aria-label="Open all locations in center pane"
                        className="p-1 rounded-md hover:bg-[var(--bg-hover)] transition-colors"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <Maximize2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  <div className="space-y-0.5 max-h-[84px] overflow-y-auto">
                  {filteredLocations.length > 0 ? (
                    filteredLocations.map((entry) => {
                      const entityKey = `story-bible/locations.md#${entry.name}`;
                      const isActive = activeFilePath === entityKey;
  return (
                        <div
                          key={entry.id}
                          onClick={() => onOpenBibleEntity?.('locations', entry.name)}
                          className="group flex items-center justify-between px-2 py-1 rounded cursor-pointer text-xs transition-colors"
                          style={{
                            background: isActive ? 'var(--accent-soft)' : 'transparent',
                            color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)'
                          }}
                        >
                          <div className="flex items-center gap-1.5 min-w-0 flex-1">
                            <MapPin className="w-3 h-3 shrink-0" style={{ color: isActive ? 'var(--cyan)' : 'var(--text-muted)' }} />
                            <span className="truncate">{entry.name}</span>
                          </div>
                          <div className="flex items-center gap-1.5 ml-1 shrink-0">
                            <span className="text-[10px] tabular-nums group-hover:hidden" style={{ color: 'var(--text-muted)' }}>
                              {entry.wordCount}w
                            </span>
                            {onDeleteBibleEntity && (
                              <button
                                type="button"
                                title={`Delete ${entry.name} (with backup)`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (window.confirm(`Delete location "${entry.name}" from locations.md?\nA safety backup will be saved first.`)) {
                                    onDeleteBibleEntity('locations', entry.name).catch((err) =>
                                      window.alert(err?.message || 'Delete failed')
                                    );
                                  }
                                }}
                                className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--bg-hover)] hover:text-red-400"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  ) : (
                    <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      No locations yet — click + on Locations.
                    </div>
                  )}
                  </div>
                </div>
              )}

              {expandedBibleTile &&
                expandedBibleTile !== 'characters' &&
                expandedBibleTile !== 'locations' && (() => {
                  const dirNode = filteredBible.find((n) => n.type === 'dir' && n.path === expandedBibleTile);
                  if (!dirNode) return null;
  return (
                    <div
                      className="rounded-lg border p-1 space-y-0.5 max-h-40 overflow-y-auto"
                      style={{ background: 'var(--bg-input)', borderColor: 'var(--border)' }}
                    >
                      {dirNode.children && dirNode.children.length > 0 ? (
                        renderFileNodes(dirNode.children, 0)
                      ) : (
                        <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          Empty folder.
                        </div>
                      )}
                    </div>
                  );
                })()}

              {!(tree?.characters?.exists || tree?.locations?.exists) && filteredBible.length === 0 && (
                <div className="px-1 pt-0.5 text-xs">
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

        {/* Prose Directives */}
        {filteredDirectives.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => toggleSection('directives')}
              className="w-full flex items-center gap-1 px-1.5 py-1 text-[11px] font-semibold uppercase tracking-wider"
              style={{ color: 'var(--text-secondary)' }}
            >
              {collapsedSections.directives ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              <Feather className="w-3 h-3" style={{ color: 'var(--accent-hover)' }} />
              <span>Prose Directives</span>
            </button>
            {!collapsedSections.directives && (
              <div className="mt-0.5">{renderFileNodes(filteredDirectives)}</div>
            )}
          </div>
        )}

        {/* Memory — opens interactive visual Memory Mindmap tab in the center pane */}
        <div>
          <button
            type="button"
            onClick={() => onOpenMemory?.()}
            className="w-full flex items-center gap-1 px-1.5 py-1 rounded text-[11px] font-semibold uppercase tracking-wider hover:bg-[var(--bg-hover)] transition-colors"
            style={{
              background: activeFilePath === '.condensed' ? 'var(--accent-soft)' : 'transparent',
              color: activeFilePath === '.condensed' ? 'var(--text-primary)' : 'var(--text-secondary)'
            }}
            title="Open visual Story Memory mindmap"
          >
            <span className="w-3 h-3 shrink-0" aria-hidden="true" />
            <Database className="w-3 h-3" style={{ color: 'var(--accent)' }} />
            <span>Memory</span>
          </button>
        </div>
        </div>
      </div>
    </aside>
  );
}
