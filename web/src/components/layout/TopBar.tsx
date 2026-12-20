import { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronDown,
  Download,
  FileSearch,
  FolderKanban,
  Moon,
  PanelLeft,
  PanelRight,
  Settings,
  Sun
} from 'lucide-react';
import { THEME_OPTIONS, isDarkTheme, type LibraryProjectSummary, type ThemeMode } from '../../types/ide';

interface TopBarProps {
  projectTitle: string;
  theme: ThemeMode;
  onChangeTheme: (theme: ThemeMode) => void;
  leftOpen: boolean;
  rightOpen: boolean;
  onToggleLeft: () => void;
  onToggleRight: () => void;
  onOpenQuickOpen: () => void;
  onOpenExport: () => void;
  onOpenSettings: () => void;
  isDesktop?: boolean;
  projects?: LibraryProjectSummary[];
  activeProjectDir?: string | null;
  onBackToLibrary?: () => void;
  onSwitchProject?: (projectDir: string) => void;
}

export function TopBar({
  projectTitle,
  theme,
  onChangeTheme,
  leftOpen,
  rightOpen,
  onToggleLeft,
  onToggleRight,
  onOpenQuickOpen,
  onOpenExport,
  onOpenSettings,
  isDesktop = false,
  projects = [],
  activeProjectDir = null,
  onBackToLibrary,
  onSwitchProject
}: TopBarProps) {
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!themeMenuOpen && !projectMenuOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handleClickOutside);
    return () => window.removeEventListener('mousedown', handleClickOutside);
  }, [themeMenuOpen, projectMenuOpen]);

  const activeMeta = THEME_OPTIONS.find((t) => t.id === theme) || THEME_OPTIONS[0];
  const darkThemes = THEME_OPTIONS.filter((t) => t.group === 'dark');
  const lightThemes = THEME_OPTIONS.filter((t) => t.group === 'light');

  return (
    <header
      className="h-11 shrink-0 px-3 grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 border-b select-none"
      style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)' }}
    >
      {/* Left: Sidebar Toggle & Brand */}
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={onToggleLeft}
          title="Toggle Files Sidebar (Ctrl+B)"
          className="p-1.5 rounded-md transition-colors hover:bg-[var(--bg-hover)] shrink-0"
          style={{ color: leftOpen ? 'var(--accent-hover)' : 'var(--text-muted)' }}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-2 min-w-0">
          {isDesktop && onBackToLibrary && (
            <button
              type="button"
              onClick={onBackToLibrary}
              title="Back to Workspace Library Hub"
              className="p-1.5 rounded-md transition-colors hover:bg-[var(--bg-hover)] shrink-0"
              style={{ color: 'var(--text-secondary)' }}
            >
              <FolderKanban className="w-4 h-4" />
            </button>
          )}
          <span
            className="w-6 h-6 rounded-md flex items-center justify-center font-bold text-xs shadow-sm shrink-0"
            style={{ background: 'var(--accent)', color: 'var(--accent-fg)' }}
          >
            <BookOpen className="w-3.5 h-3.5" />
          </span>
          {isDesktop && onSwitchProject && projects.length > 0 ? (
            <div className="relative min-w-0" ref={projectMenuRef}>
              <button
                type="button"
                onClick={() => setProjectMenuOpen((v) => !v)}
                className="flex items-center gap-1.5 px-1.5 py-1 rounded-md hover:bg-[var(--bg-hover)] min-w-0"
                title="Switch novel project"
              >
                <span className="font-semibold text-sm tracking-tight truncate">
                  {projectTitle || 'Untitled Novel'}
                </span>
                <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-70" />
              </button>
              {projectMenuOpen && (
                <div
                  className="absolute left-0 mt-1.5 w-64 rounded-xl border shadow-xl p-1.5 z-50"
                  style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
                >
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
                    Workspace Library Novels
                  </div>
                  <div className="max-h-60 overflow-y-auto space-y-0.5">
                    {projects.map((p) => {
                      const isCurrent = activeProjectDir && p.dir === activeProjectDir;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => {
                            setProjectMenuOpen(false);
                            if (!isCurrent) onSwitchProject(p.dir);
                          }}
                          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-xs text-left hover:bg-[var(--bg-hover)]"
                        >
                          <span className="truncate">{p.title}</span>
                          {isCurrent && <Check className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent-hover)' }} />}
                        </button>
                      );
                    })}
                  </div>
                  {onBackToLibrary && (
                    <div className="mt-1 pt-1 border-t" style={{ borderColor: 'var(--border)' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setProjectMenuOpen(false);
                          onBackToLibrary();
                        }}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium hover:bg-[var(--bg-hover)]"
                        style={{ color: 'var(--accent-hover)' }}
                      >
                        <FolderKanban className="w-3.5 h-3.5" />
                        Open Workspace Library Hub
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <span className="font-semibold text-sm tracking-tight truncate">
              {projectTitle || 'Untitled Novel'}
            </span>
          )}
        </div>
      </div>

      {/* Center: Larger Horizontally Centered Quick Open */}
      <div className="flex items-center justify-center">
        <button
          type="button"
          onClick={onOpenQuickOpen}
          title="Quick Open File (Ctrl+P)"
          className="flex items-center justify-between gap-4 w-56 sm:w-80 md:w-96 px-3.5 py-1.5 rounded-md text-[13px] border transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            background: 'var(--bg-elevated)',
            borderColor: 'var(--border-strong)',
            color: 'var(--text-secondary)'
          }}
        >
          <span className="flex items-center gap-2 truncate">
            <FileSearch className="w-4 h-4 shrink-0" style={{ color: 'var(--accent-hover)' }} />
            <span className="truncate">Quick Open file…</span>
          </span>
          <kbd
            className="text-[11px] px-1.5 py-0.5 rounded border font-mono shrink-0"
            style={{ background: 'var(--bg-panel)', borderColor: 'var(--border)', color: 'var(--text-muted)' }}
          >
            Ctrl+P
          </kbd>
        </button>
      </div>

      {/* Right: 8-Theme Selector, Export, Settings, Right Panel Toggle */}
      <div className="flex items-center justify-end gap-1.5">
        <div className="relative" ref={menuRef}>
          <button
            type="button"
            onClick={() => setThemeMenuOpen((v) => !v)}
            title={`Theme: ${activeMeta.label} (click to choose Dark or Light theme)`}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs border transition-colors hover:bg-[var(--bg-hover)]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
          >
            {isDarkTheme(theme) ? (
              <Moon className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />
            ) : (
              <Sun className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />
            )}
            <span className="hidden sm:inline">{activeMeta.label}</span>
            <ChevronDown className="w-3 h-3 opacity-70" />
          </button>

          {themeMenuOpen && (
            <div
              className="absolute right-0 top-9 w-60 rounded-lg border shadow-2xl p-1.5 z-50 text-xs space-y-2"
              style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border-strong)' }}
            >
              <div>
                <div
                  className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Dark Themes
                </div>
                <div className="space-y-0.5">
                  {darkThemes.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        onChangeTheme(opt.id);
                        setThemeMenuOpen(false);
                      }}
                      className="w-full px-2 py-1.5 rounded flex items-center justify-between text-left hover:bg-[var(--bg-hover)]"
                      style={{
                        background: theme === opt.id ? 'var(--accent-soft)' : 'transparent',
                        color: 'var(--text-primary)'
                      }}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex items-center -space-x-1">
                          {opt.swatches.map((hex, i) => (
                            <span
                              key={i}
                              className="w-2.5 h-2.5 rounded-full border border-black/30"
                              style={{ background: hex }}
                            />
                          ))}
                        </span>
                        <span>{opt.label}</span>
                      </span>
                      {theme === opt.id && <Check className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t pt-1.5" style={{ borderColor: 'var(--border)' }}>
                <div
                  className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Light Themes
                </div>
                <div className="space-y-0.5">
                  {lightThemes.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        onChangeTheme(opt.id);
                        setThemeMenuOpen(false);
                      }}
                      className="w-full px-2 py-1.5 rounded flex items-center justify-between text-left hover:bg-[var(--bg-hover)]"
                      style={{
                        background: theme === opt.id ? 'var(--accent-soft)' : 'transparent',
                        color: 'var(--text-primary)'
                      }}
                    >
                      <span className="flex items-center gap-2">
                        <span className="flex items-center -space-x-1">
                          {opt.swatches.map((hex, i) => (
                            <span
                              key={i}
                              className="w-2.5 h-2.5 rounded-full border border-black/20"
                              style={{ background: hex }}
                            />
                          ))}
                        </span>
                        <span>{opt.label}</span>
                      </span>
                      {theme === opt.id && <Check className="w-3.5 h-3.5" style={{ color: 'var(--accent-hover)' }} />}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onOpenExport}
          title="Export Clean Manuscript (/export)"
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors hover:bg-[var(--bg-hover)]"
          style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
        >
          <Download className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Export</span>
        </button>

        <button
          type="button"
          onClick={onOpenSettings}
          title="Settings & API Configuration (/config)"
          className="p-1.5 rounded-md transition-colors hover:bg-[var(--bg-hover)]"
          style={{ color: 'var(--text-secondary)' }}
        >
          <Settings className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={onToggleRight}
          title="Toggle Assistant Sidebar (Ctrl+J)"
          className="p-1.5 rounded-md transition-colors hover:bg-[var(--bg-hover)]"
          style={{ color: rightOpen ? 'var(--accent-hover)' : 'var(--text-muted)' }}
        >
          <PanelRight className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
}
