import {
  Bold,
  CheckSquare,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  Italic,
  Link,
  List,
  ListOrdered,
  Maximize2,
  Minimize2,
  Minus,
  Quote,
  Redo2,
  RemoveFormatting,
  Search,
  Strikethrough,
  Table,
  Underline,
  Undo2
} from 'lucide-react';
import type { CodeMirrorEditorHandle } from './CodeMirrorEditor';

interface MarkdownToolbarProps {
  editorRef: React.RefObject<CodeMirrorEditorHandle | null>;
  focusMode?: boolean;
  onToggleFocusMode?: () => void;
}

interface ToolbarBtnProps {
  title: string;
  onClick: () => void;
  active?: boolean;
  children: React.ReactNode;
}

function ToolbarBtn({ title, onClick, active = false, children }: ToolbarBtnProps) {
  return (
    <button
      type="button"
      title={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className="p-1.5 rounded transition-colors hover:bg-[var(--bg-hover)]"
      style={{
        background: active ? 'var(--accent-soft)' : 'transparent',
        color: active ? 'var(--accent-hover)' : 'var(--text-secondary)'
      }}
    >
      {children}
    </button>
  );
}

function Divider() {
  return <span className="w-px h-4 mx-0.5 shrink-0" style={{ background: 'var(--border)' }} />;
}

export function MarkdownToolbar({
  editorRef,
  focusMode = false,
  onToggleFocusMode
}: MarkdownToolbarProps) {
  const ed = () => editorRef.current;

  return (
    <div
      className="px-2.5 py-1 border-b flex flex-wrap items-center gap-0.5 shrink-0 select-none"
      style={{ background: 'var(--bg-elevated)', borderColor: 'var(--border)' }}
    >
      <ToolbarBtn title="Undo (Ctrl+Z)" onClick={() => ed()?.undo()}>
        <Undo2 className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Redo (Ctrl+Y)" onClick={() => ed()?.redo()}>
        <Redo2 className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Clear Formatting" onClick={() => ed()?.clearFormatting()}>
        <RemoveFormatting className="w-3.5 h-3.5" />
      </ToolbarBtn>

      <Divider />

      <ToolbarBtn title="Heading 1" onClick={() => ed()?.toggleHeading(1)}>
        <Heading1 className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Heading 2" onClick={() => ed()?.toggleHeading(2)}>
        <Heading2 className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Heading 3" onClick={() => ed()?.toggleHeading(3)}>
        <Heading3 className="w-3.5 h-3.5" />
      </ToolbarBtn>

      <Divider />

      <ToolbarBtn title="Bold (**text**)" onClick={() => ed()?.wrapSelection('**', '**', 'bold text')}>
        <Bold className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Italic (*text*)" onClick={() => ed()?.wrapSelection('*', '*', 'italic text')}>
        <Italic className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Strikethrough (~~text~~)" onClick={() => ed()?.wrapSelection('~~', '~~', 'strikethrough')}>
        <Strikethrough className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Underline (<u>text</u>)" onClick={() => ed()?.wrapSelection('<u>', '</u>', 'underlined')}>
        <Underline className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Highlight (==text==)" onClick={() => ed()?.wrapSelection('==', '==', 'highlighted')}>
        <Highlighter className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Inline Code (`code`)" onClick={() => ed()?.wrapSelection('`', '`', 'code')}>
        <Code className="w-3.5 h-3.5" />
      </ToolbarBtn>

      <Divider />

      <ToolbarBtn title="Insert Link" onClick={() => ed()?.wrapSelection('[', '](https://)', 'link text')}>
        <Link className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn
        title="Insert Table"
        onClick={() =>
          ed()?.insertBlock('\n| Column 1 | Column 2 |\n| --- | --- |\n| Cell 1 | Cell 2 |\n')
        }
      >
        <Table className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Checklist (- [ ])" onClick={() => ed()?.toggleLinePrefix('- [ ] ')}>
        <CheckSquare className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Blockquote (>)" onClick={() => ed()?.toggleLinePrefix('> ')}>
        <Quote className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Code Block" onClick={() => ed()?.insertBlock('\n```\n\n```\n')}>
        <FileCode2 className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Bullet List (-)" onClick={() => ed()?.toggleLinePrefix('- ')}>
        <List className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Numbered List (1.)" onClick={() => ed()?.toggleLinePrefix('1. ')}>
        <ListOrdered className="w-3.5 h-3.5" />
      </ToolbarBtn>
      <ToolbarBtn title="Horizontal Divider (---)" onClick={() => ed()?.insertBlock('\n---\n')}>
        <Minus className="w-3.5 h-3.5" />
      </ToolbarBtn>

      <div className="ml-auto flex items-center gap-0.5">
        <ToolbarBtn title="Find in File (Ctrl+F)" onClick={() => ed()?.openSearch()}>
          <Search className="w-3.5 h-3.5" />
        </ToolbarBtn>
        {onToggleFocusMode && (
          <ToolbarBtn
            title={focusMode ? 'Restore Sidebars' : 'Distraction-Free Focus Mode'}
            active={focusMode}
            onClick={onToggleFocusMode}
          >
            {focusMode ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </ToolbarBtn>
        )}
      </div>
    </div>
  );
}
