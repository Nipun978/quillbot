import { useEffect, useRef } from 'react';
import { MergeView } from '@codemirror/merge';
import { EditorState } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { isDarkTheme, type ThemeMode } from '../../types/ide';

interface DiffMergeViewProps {
  original: string;
  modified: string;
  theme?: ThemeMode;
  editableModified?: boolean;
  onChangeModified?: (nextVal: string) => void;
}

export function DiffMergeView({
  original,
  modified,
  theme = 'quillbot-dark',
  editableModified = true,
  onChangeModified
}: DiffMergeViewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mergeRef = useRef<MergeView | null>(null);
  const onChangeRef = useRef(onChangeModified);
  onChangeRef.current = onChangeModified;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const fontClass = 'cm-mono-prose';
    const cursorTheme = EditorView.theme(
      {
        '.cm-content': { caretColor: 'var(--cm-cursor)' },
        '.cm-cursorLayer .cm-cursor, .cm-cursor': { borderLeft: '2px solid var(--cm-cursor) !important' }
      },
      { dark: isDarkTheme(theme) }
    );
    const mergeView = new MergeView({
      a: {
        doc: original,
        extensions: [
          lineNumbers(),
          markdown(),
          EditorView.lineWrapping,
          cursorTheme,
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.editorAttributes.of({ class: fontClass })
        ]
      },
      b: {
        doc: modified,
        extensions: [
          lineNumbers(),
          markdown(),
          EditorView.lineWrapping,
          cursorTheme,
          EditorState.readOnly.of(!editableModified),
          EditorView.editorAttributes.of({ class: fontClass }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && onChangeRef.current) {
              onChangeRef.current(update.state.doc.toString());
            }
          })
        ]
      },
      parent: container
    });

    mergeRef.current = mergeView;
    return () => {
      mergeView.destroy();
      mergeRef.current = null;
    };
  }, [original, theme, editableModified]);

  useEffect(() => {
    const bView = mergeRef.current?.b;
    if (!bView) return;
    const current = bView.state.doc.toString();
    if (current !== modified) {
      bView.dispatch({
        changes: { from: 0, to: current.length, insert: modified }
      });
    }
  }, [modified]);

  return <div ref={containerRef} className="h-full w-full overflow-auto" />;
}
