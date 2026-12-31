import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  Loader2,
  Moon,
  Pencil,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  X
} from 'lucide-react';
import { ThemeSelect } from '../common/ThemeSelect';
import quillbotIcon from '../../assets/quillbot-icon.png';
import quillbotIconLight from '../../assets/quillbot-icon-light.png';
import {
  THEME_OPTIONS,
  isDarkTheme,
  type DesktopState,
  type LibraryProjectSummary,
  type ThemeMode
} from '../../types/ide';

interface LibraryHubViewProps {
  desktopState: DesktopState;
  ollamaBootStatus?: { ok: boolean; checking: boolean; phase?: string; message?: string } | null;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  onPickLibraryFolder: () => Promise<void>;
  onSelectLibraryFolder: (dir: string) => Promise<void>;
  onCreateProject: (payload: {
    title: string;
    writingStyle: string;
    reasoningEffort: 'low' | 'medium' | 'high';
    synopsis: string;
    autoLaunchInit: boolean;
  }) => Promise<void>;
  onImportProject: (payload: { sourceDir?: string; pickFolder?: boolean; copyIntoLibrary?: boolean }) => Promise<void>;
  onOpenProject: (projectDir: string) => Promise<void>;
  onRenameProject: (id: string, newTitle: string) => Promise<void>;
  onDeleteProject: (id: string, deleteFiles: boolean) => Promise<void>;
  onRevealPath: (targetPath: string) => Promise<void>;
  onOpenDependencySetup: () => void;
}

const STYLE_PRESETS = [
  'Close third-person limited, tactile realism, restrained dialogue with physical subtext',
  'First-person present tense, intimate interior voice, sharp pacing',
  'Epic third-person multi-POV, atmospheric worldbuilding, classic prose',
  'Noir mystery, crisp sentences, sardonic voice and sensory grit'
];

function previewSlug(title: string) {
  return (
    title
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'untitled-novel'
  );
}

function formatDate(iso: string) {
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  } catch {
    return '';
  }
}

export function LibraryHubView({
  desktopState,
  ollamaBootStatus = null,
  theme,
  onChangeTheme,
  onPickLibraryFolder,
  onSelectLibraryFolder,
  onCreateProject,
  onImportProject,
  onOpenProject,
  onRenameProject,
  onDeleteProject,
  onRevealPath,
  onOpenDependencySetup
}: LibraryHubViewProps) {
  const [search, setSearch] = useState('');
  const [manualLibInput, setManualLibInput] = useState('');
  const [showThemeMenu, setShowThemeMenu] = useState(false);
  const [showNewModal, setShowNewModal] = useState(false);
  const [renamingProject, setRenamingProject] = useState<LibraryProjectSummary | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deletingProject, setDeletingProject] = useState<LibraryProjectSummary | null>(null);
  const [deleteFilesOnDisk, setDeleteFilesOnDisk] = useState(false);

  // New project form
  const [newTitle, setNewTitle] = useState('');
  const [newStyle, setNewStyle] = useState(STYLE_PRESETS[0]);
  const [newEffort, setNewEffort] = useState<'low' | 'medium' | 'high'>('medium');
  const [newSynopsis, setNewSynopsis] = useState('');
  const [autoLaunchInit, setAutoLaunchInit] = useState(true);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isPaid = desktopState.apiTier === 'paid' || desktopState.apiTier === 'developer';
  const hasLibrary = Boolean(desktopState.activeLibraryDir);

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return desktopState.projects;
    return desktopState.projects.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.writingStyle.toLowerCase().includes(q)
    );
  }, [desktopState.projects, search]);

  const handlePickLibrary = async () => {
    setBusyAction('pick-lib');
    setError(null);
    try {
      await onPickLibraryFolder();
    } catch (err: any) {
      setError(err?.message || 'Could not select folder.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSelectManualLibrary = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualLibInput.trim()) return;
    setBusyAction('select-lib');
    setError(null);
    try {
      await onSelectLibraryFolder(manualLibInput.trim());
      setManualLibInput('');
    } catch (err: any) {
      setError(err?.message || 'Could not open library folder.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) {
      setError('Enter a novel title.');
      return;
    }
    setBusyAction('create');
    setError(null);
    try {
      await onCreateProject({
        title: newTitle.trim(),
        writingStyle: newStyle.trim(),
        reasoningEffort: isPaid ? newEffort : newEffort === 'high' ? 'medium' : newEffort,
        synopsis: newSynopsis.trim(),
        autoLaunchInit: Boolean(autoLaunchInit && newSynopsis.trim())
      });
      setShowNewModal(false);
      setNewTitle('');
      setNewSynopsis('');
    } catch (err: any) {
      setError(err?.message || 'Failed to create project.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleImport = async () => {
    setBusyAction('import');
    setError(null);
    try {
      await onImportProject({ pickFolder: desktopState.hasElectronBridge });
    } catch (err: any) {
      setError(err?.message || 'Failed to import project folder.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpen = async (proj: LibraryProjectSummary) => {
    setBusyAction(`open:${proj.id}`);
    setError(null);
    try {
      await onOpenProject(proj.dir);
    } catch (err: any) {
      setError(err?.message || 'Failed to open novel project.');
      setBusyAction(null);
    }
  };

  const handleConfirmRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingProject || !renameValue.trim()) return;
    setBusyAction('rename');
    try {
      await onRenameProject(renamingProject.id, renameValue.trim());
      setRenamingProject(null);
    } catch (err: any) {
      setError(err?.message || 'Rename failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingProject) return;
    setBusyAction('delete');
    try {
      await onDeleteProject(deletingProject.id, deleteFilesOnDisk);
      setDeletingProject(null);
      setDeleteFilesOnDisk(false);
    } catch (err: any) {
      setError(err?.message || 'Delete failed.');
    } finally {
      setBusyAction(null);
    }
  };

  const depsOk = desktopState.dependencyStatus?.allReady;

  return (
    <div
      className="h-screen w-screen flex flex-col overflow-hidden"
      style={{ background: 'var(--bg-app)', color: 'var(--text-primary)' }}
    >
      {/* Top Bar */}
      <header
        className="h-12 shrink-0 px-5 border-b flex items-center justify-between gap-4"
        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-2.5">
          <img
            src={isDarkTheme(theme) ? quillbotIcon : quillbotIconLight}
            alt="Quillbot Studio"
            className="w-7 h-7 rounded-lg shadow-sm object-cover shrink-0"
          />
          <div>
            <div className="text-sm font-semibold tracking-tight leading-none">Quillbot Studio</div>
            <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
              Workspace Library Hub
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenDependencySetup}
            title={
              ollamaBootStatus?.checking
                ? 'Starting Ollama…'
                : depsOk
                  ? 'Settings (System Ready)'
                  : 'Settings (Check Dependencies)'
            }
            aria-label="Settings"
            className="relative inline-flex items-center justify-center p-2 rounded-lg border transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderColor: depsOk ? 'var(--border)' : 'rgba(245, 158, 11, 0.45)',
              color: depsOk ? 'var(--text-secondary)' : 'var(--warn)'
            }}
          >
            {ollamaBootStatus?.checking ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Settings className="w-4 h-4" />
            )}
            <span
              className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full"
              style={{
                background: ollamaBootStatus?.checking
                  ? 'var(--accent)'
                  : depsOk
                    ? 'var(--success)'
                    : 'var(--warn)'
              }}
            />
          </button>

          {/* Theme Dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowThemeMenu((v) => !v)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border hover:bg-[var(--bg-hover)]"
              style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              {isDarkTheme(theme) ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
              <ChevronDown className="w-3 h-3" />
            </button>
            {showThemeMenu && (
              <div
                className="absolute right-0 mt-1.5 w-48 rounded-xl border shadow-xl p-1.5 z-50"
                style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
              >
                {THEME_OPTIONS.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      onChangeTheme(t.id);
                      setShowThemeMenu(false);
                    }}
                    className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <span>{t.label}</span>
                    {t.id === theme && <Check className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 overflow-y-auto p-6">
        <div className="max-w-6xl mx-auto space-y-6">
          {error && (
            <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-300 flex items-center justify-between">
              <span>{error}</span>
              <button type="button" onClick={() => setError(null)} className="opacity-70 hover:opacity-100">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {!hasLibrary ? (
            /* Empty First-Time Library Selection Screen */
            <div className="min-h-[65vh] flex items-center justify-center">
              <div
                className="w-full max-w-xl rounded-2xl border p-8 text-center space-y-5 shadow-xl"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
              >
                <div
                  className="w-14 h-14 mx-auto rounded-2xl flex items-center justify-center"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  <FolderOpen className="w-7 h-7" />
                </div>
                <div className="space-y-2">
                  <h1 className="text-xl font-semibold tracking-tight">
                    Choose Your Quillbot Workspace Library
                  </h1>
                  <p className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                    Select a folder in File Explorer where your novels will live. Each novel you create
                    inside this library gets its own self-contained Story Bible, chapters, local RAG index,
                    and exports folder.
                  </p>
                </div>

                {desktopState.hasElectronBridge ? (
                  <button
                    type="button"
                    onClick={handlePickLibrary}
                    disabled={busyAction === 'pick-lib'}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-semibold shadow-md transition-opacity disabled:opacity-60"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    {busyAction === 'pick-lib' ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <FolderOpen className="w-4 h-4" />
                    )}
                    Select Folder in File Explorer
                  </button>
                ) : (
                  <form onSubmit={handleSelectManualLibrary} className="flex gap-2">
                    <input
                      type="text"
                      value={manualLibInput}
                      onChange={(e) => setManualLibInput(e.target.value)}
                      placeholder="Enter folder path (e.g. F:\Writing\QuillbotLibrary)"
                      className="flex-1 px-3 py-2 rounded-lg border text-xs bg-transparent outline-none"
                      style={{ borderColor: 'var(--border-strong)' }}
                    />
                    <button
                      type="submit"
                      className="px-4 py-2 rounded-lg text-xs font-semibold"
                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      Set Library
                    </button>
                  </form>
                )}

                {desktopState.recentLibraries.length > 0 && (
                  <div className="pt-4 border-t text-left space-y-2" style={{ borderColor: 'var(--border)' }}>
                    <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      Recent Workspace Libraries
                    </div>
                    <div className="space-y-1">
                      {desktopState.recentLibraries.map((libPath) => (
                        <button
                          key={libPath}
                          type="button"
                          onClick={() => onSelectLibraryFolder(libPath)}
                          className="w-full text-left px-3 py-2 rounded-lg border text-xs truncate hover:bg-[var(--bg-hover)]"
                          style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                        >
                          {libPath}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* Active Library Dashboard */
            <>
              {/* Library Banner */}
              <div
                className="rounded-2xl border p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
                style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
              >
                <div className="min-w-0 space-y-1">
                  <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-muted)' }}>
                    Active Workspace Library
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <FolderOpen className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
                    <span className="font-mono text-xs sm:text-sm truncate">{desktopState.activeLibraryDir}</span>
                    {desktopState.hasElectronBridge && (
                      <button
                        type="button"
                        onClick={() => onRevealPath(desktopState.activeLibraryDir)}
                        title="Open library folder in File Explorer"
                        className="p-1 rounded hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {desktopState.hasElectronBridge && (
                    <button
                      type="button"
                      onClick={handlePickLibrary}
                      disabled={Boolean(busyAction)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-strong)' }}
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      Switch Library Folder
                    </button>
                  )}

                  {desktopState.hasElectronBridge && (
                    <button
                      type="button"
                      onClick={handleImport}
                      disabled={Boolean(busyAction)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                      style={{ borderColor: 'var(--border-strong)' }}
                    >
                      <FolderPlus className="w-3.5 h-3.5" />
                      Import Existing Novel
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setShowNewModal(true)}
                    disabled={Boolean(busyAction)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold shadow-sm"
                    style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                  >
                    <Plus className="w-4 h-4" />
                    New Novel Project
                  </button>
                </div>
              </div>

              {/* Search & Count */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <h2 className="text-sm font-semibold">
                  Your Projects ({filteredProjects.length})
                </h2>
                <div className="relative w-full sm:w-72">
                  <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2" style={{ color: 'var(--text-muted)' }} />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter projects..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border text-xs bg-transparent outline-none"
                    style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)' }}
                  />
                </div>
              </div>

              {/* Project Cards Grid */}
              {filteredProjects.length === 0 ? (
                <div
                  className="rounded-2xl border border-dashed p-12 text-center space-y-4"
                  style={{ borderColor: 'var(--border-strong)', background: 'var(--bg-panel)' }}
                >
                  <Sparkles className="w-8 h-8 mx-auto" style={{ color: 'var(--accent-hover)' }} />
                  <div className="space-y-1">
                    <div className="text-sm font-medium">
                      {desktopState.projects.length === 0
                        ? 'Your Workspace Library is ready for your first novel'
                        : 'No matching novel projects'}
                    </div>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      Create a new novel project inside this library to set up its Story Bible, chapter beats, and local RAG index.
                    </p>
                  </div>
                  {desktopState.projects.length === 0 && (
                    <button
                      type="button"
                      onClick={() => setShowNewModal(true)}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold"
                      style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                    >
                      <Plus className="w-4 h-4" />
                      Create First Novel
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {filteredProjects.map((proj) => {
                    const isOpening = busyAction === `open:${proj.id}`;
                    return (
                      <div
                        key={proj.id}
                        className="rounded-2xl border p-5 flex flex-col justify-between gap-4 transition-colors hover:border-[var(--accent)]"
                        style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <h3 className="text-base font-semibold truncate">{proj.title}</h3>
                              <div className="text-[11px] font-mono truncate" style={{ color: 'var(--text-muted)' }}>
                                {proj.slug}
                              </div>
                            </div>
                            <span
                              className="text-[10px] px-2 py-0.5 rounded-full border shrink-0"
                              style={{
                                borderColor: proj.hasStoryBible ? 'rgba(34,197,94,0.35)' : 'var(--border)',
                                color: proj.hasStoryBible ? '#4ade80' : 'var(--text-muted)'
                              }}
                            >
                              {proj.hasStoryBible ? 'Story Bible Ready' : 'Ready for /init'}
                            </span>
                          </div>

                          {proj.writingStyle && (
                            <p className="text-xs line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
                              {proj.writingStyle}
                            </p>
                          )}

                          <div className="grid grid-cols-3 gap-2 pt-1 text-center">
                            <div className="rounded-lg p-2" style={{ background: 'var(--bg-elevated)' }}>
                              <div className="text-xs font-semibold">{proj.chaptersCount}</div>
                              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Chapters</div>
                            </div>
                            <div className="rounded-lg p-2" style={{ background: 'var(--bg-elevated)' }}>
                              <div className="text-xs font-semibold">{proj.wordCount.toLocaleString()}</div>
                              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Words</div>
                            </div>
                            <div className="rounded-lg p-2" style={{ background: 'var(--bg-elevated)' }}>
                              <div className="text-xs font-semibold">Ch {proj.activeChapter}·B{proj.activeBeat}</div>
                              <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>Active</div>
                            </div>
                          </div>
                        </div>

                        <div className="pt-3 border-t flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            {formatDate(proj.updatedAt)}
                          </span>

                          <div className="flex items-center gap-1">
                            {desktopState.hasElectronBridge && (
                              <button
                                type="button"
                                onClick={() => onRevealPath(proj.dir)}
                                title="Reveal folder"
                                className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)]"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                <FolderOpen className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingProject(proj);
                                setRenameValue(proj.title);
                              }}
                              title="Rename project"
                              className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setDeletingProject(proj);
                                setDeleteFilesOnDisk(false);
                              }}
                              title="Remove project"
                              className="p-1.5 rounded-lg hover:bg-[var(--bg-hover)] hover:text-red-400"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOpen(proj)}
                              disabled={Boolean(busyAction)}
                              className="ml-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold disabled:opacity-60"
                              style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                            >
                              {isOpening && <Loader2 className="w-3 h-3 animate-spin" />}
                              Open & Write
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      {/* Create New Novel Modal */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            className="w-full max-w-lg rounded-2xl border shadow-2xl overflow-hidden"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
          >
            <div className="px-5 py-4 border-b flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
              <h3 className="text-sm font-semibold">Create New Novel Project</h3>
              <button type="button" onClick={() => setShowNewModal(false)} className="p-1 rounded hover:bg-[var(--bg-hover)]">
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="p-5 space-y-4">
              <label className="block space-y-1">
                <span className="text-xs font-medium">Novel Title</span>
                <input
                  type="text"
                  required
                  autoFocus
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="e.g. The Salt Cartographer"
                  className="w-full px-3 py-2 rounded-lg border text-xs bg-transparent outline-none"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
                <span className="text-[11px] font-mono block truncate" style={{ color: 'var(--text-muted)' }}>
                  Folder: {desktopState.activeLibraryDir}\{previewSlug(newTitle)}
                </span>
              </label>

              <div className="space-y-1.5">
                <span className="text-xs font-medium">Writing Style, POV & Tense</span>
                <textarea
                  rows={2}
                  value={newStyle}
                  onChange={(e) => setNewStyle(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border text-xs bg-transparent outline-none resize-none"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
                <div className="flex flex-wrap gap-1.5">
                  {STYLE_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setNewStyle(preset)}
                      className="text-[10px] px-2 py-1 rounded-md border hover:bg-[var(--bg-hover)] truncate max-w-[220px]"
                      style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1">
                <span className="text-xs font-medium">Default Reasoning Effort</span>
                <ThemeSelect
                  value={newEffort}
                  onChange={(v) => setNewEffort(v as 'low' | 'medium' | 'high')}
                  options={[
                    { value: 'low', label: 'Low — Fast drafting' },
                    { value: 'medium', label: 'Medium — Balanced planning & prose (Recommended)' },
                    ...(isPaid ? [{ value: 'high', label: 'High — Deepest reasoning (Paid Tier)' }] : [])
                  ]}
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium">Story Synopsis (Optional)</span>
                <textarea
                  rows={3}
                  value={newSynopsis}
                  onChange={(e) => setNewSynopsis(e.target.value)}
                  placeholder="Paste your premise or logline here to kick off /init Story Bible scaffolding immediately..."
                  className="w-full px-3 py-2 rounded-lg border text-xs bg-transparent outline-none resize-y"
                  style={{ borderColor: 'var(--border-strong)' }}
                />
                {newSynopsis.trim() && (
                  <label className="flex items-center gap-2 text-xs pt-0.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoLaunchInit}
                      onChange={(e) => setAutoLaunchInit(e.target.checked)}
                    />
                    <span>Immediately launch Story Bible generation (<code>/init</code>) when opening</span>
                  </label>
                )}
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewModal(false)}
                  className="px-3.5 py-2 rounded-lg text-xs border hover:bg-[var(--bg-hover)]"
                  style={{ borderColor: 'var(--border-strong)' }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyAction === 'create'}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold disabled:opacity-60"
                  style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
                >
                  {busyAction === 'create' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  Create & Begin Writing
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renamingProject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={handleConfirmRename}
            className="w-full max-w-sm rounded-2xl border p-5 space-y-4 shadow-2xl"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
          >
            <h3 className="text-sm font-semibold">Rename Novel Title</h3>
            <input
              type="text"
              autoFocus
              required
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full px-3 py-2 rounded-lg border text-xs bg-transparent outline-none"
              style={{ borderColor: 'var(--border-strong)' }}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenamingProject(null)}
                className="px-3 py-1.5 rounded-lg text-xs border"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold"
                style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
              >
                Save Title
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deletingProject && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div
            className="w-full max-w-md rounded-2xl border p-5 space-y-4 shadow-2xl"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border-strong)' }}
          >
            <h3 className="text-sm font-semibold">Remove “{deletingProject.title}”?</h3>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              Choose whether to only unlink this project from the Library Hub or permanently delete its folder from disk.
            </p>
            {!deletingProject.isExternal && (
              <label className="flex items-center gap-2 text-xs text-red-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteFilesOnDisk}
                  onChange={(e) => setDeleteFilesOnDisk(e.target.checked)}
                />
                <span>Also permanently delete folder ({deletingProject.slug}) from disk</span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeletingProject(null)}
                className="px-3 py-1.5 rounded-lg text-xs border"
                style={{ borderColor: 'var(--border-strong)' }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-500"
              >
                {deleteFilesOnDisk ? 'Delete Permanently' : 'Remove from Library'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
