import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, undo } from '@codemirror/commands';
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { isDarkTheme, type EditorContextSelection, type ThemeMode } from '../../types/ide';
import { markdownTableField, obsidianLivePreviewExtension } from './obsidianLivePreview';

export interface CodeMirrorEditorHandle {
  scrollToPattern: (regex: RegExp) => void;
  focus: () => void;
  undo: () => void;
  redo: () => void;
  openSearch: () => void;
  wrapSelection: (open: string, close?: string, placeholder?: string) => void;
  toggleHeading: (level: 1 | 2 | 3) => void;
  toggleLinePrefix: (prefix: string) => void;
  insertBlock: (snippet: string) => void;
  clearFormatting: () => void;
}

interface CodeMirrorEditorProps {
  value: string;
  filePath: string;
  theme?: ThemeMode;
  inlineMode?: boolean;
  readOnly?: boolean;
  onChange: (nextVal: string) => void;
  onSelectionChange?: (selection: EditorContextSelection | null) => void;
  onSave?: () => void;
}

const markdownHighlight = HighlightStyle.define([
  { tag: tags.heading1, fontWeight: '700', fontSize: '1.28em', color: 'var(--md-h1)' },
  { tag: tags.heading2, fontWeight: '700', fontSize: '1.14em', color: 'var(--md-h2)' },
  { tag: tags.heading3, fontWeight: '650', color: 'var(--md-h3)' },
  { tag: tags.heading4, fontWeight: '600', color: 'var(--md-h4)' },
  { tag: tags.strong, fontWeight: '700', color: 'var(--md-bold)' },
  { tag: tags.emphasis, fontStyle: 'italic', color: 'var(--md-italic)' },
  { tag: tags.link, color: 'var(--md-link)', textDecoration: 'underline' },
  { tag: tags.quote, color: 'var(--md-quote)', fontStyle: 'italic' },
  { tag: tags.monospace, color: 'var(--md-code)' },
  { tag: tags.comment, color: 'var(--text-muted)' }
]);

function buildCursorTheme(isDark: boolean) {
  return EditorView.theme(
    {
      '&': {
        backgroundColor: 'var(--bg-panel)',
        color: 'var(--text-primary)'
      },
      '.cm-content': {
        caretColor: 'var(--cm-cursor)'
      },
      '.cm-cursorLayer .cm-cursor, .cm-cursor, .cm-dropCursor': {
        borderLeft: '2px solid var(--cm-cursor) !important'
      },
      '&.cm-focused .cm-cursorLayer .cm-cursor, &.cm-focused .cm-cursor': {
        borderLeft: '2px solid var(--cm-cursor) !important'
      }
    },
    { dark: isDark }
  );
}

export const CodeMirrorEditor = forwardRef<CodeMirrorEditorHandle, CodeMirrorEditorProps>(
  function CodeMirrorEditor(
    { value, filePath, theme = 'vesper', inlineMode = false, readOnly = false, onChange, onSelectionChange, onSave },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const themeCompRef = useRef(new Compartment());
    const inlineCompRef = useRef(new Compartment());
    const readOnlyCompRef = useRef(new Compartment());
    const onChangeRef = useRef(onChange);
    const onSelectionRef = useRef(onSelectionChange);
    const onSaveRef = useRef(onSave);
    const filePathRef = useRef(filePath);
    const suppressNextChangeRef = useRef(false);

    onChangeRef.current = onChange;
    onSelectionRef.current = onSelectionChange;
    onSaveRef.current = onSave;
    filePathRef.current = filePath;

    useImperativeHandle(ref, () => ({
      scrollToPattern(regex: RegExp) {
        const view = viewRef.current;
        if (!view) return;
        const text = view.state.doc.toString();
        const match = text.match(regex);
        if (!match || match.index === undefined) return;
        const pos = match.index;
        view.dispatch({
          selection: { anchor: pos },
          effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 40 })
        });
        view.focus();
      },
      focus() {
        viewRef.current?.focus();
      },
      undo() {
        const view = viewRef.current;
        if (!view) return;
        undo(view);
        view.focus();
      },
      redo() {
        const view = viewRef.current;
        if (!view) return;
        redo(view);
        view.focus();
      },
      openSearch() {
        const view = viewRef.current;
        if (!view) return;
        openSearchPanel(view);
      },
      wrapSelection(open: string, close = open, placeholder = 'text') {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        const selected = view.state.sliceDoc(from, to);

        if (selected.startsWith(open) && selected.endsWith(close) && selected.length >= open.length + close.length) {
          const inner = selected.slice(open.length, selected.length - close.length);
          view.dispatch({
            changes: { from, to, insert: inner },
            selection: { anchor: from, head: from + inner.length }
          });
          view.focus();
          return;
        }

        const beforeFrom = Math.max(0, from - open.length);
        const afterTo = Math.min(view.state.doc.length, to + close.length);
        if (
          view.state.sliceDoc(beforeFrom, from) === open &&
          view.state.sliceDoc(to, afterTo) === close
        ) {
          view.dispatch({
            changes: [
              { from: to, to: afterTo, insert: '' },
              { from: beforeFrom, to: from, insert: '' }
            ],
            selection: { anchor: beforeFrom, head: beforeFrom + selected.length }
          });
          view.focus();
          return;
        }

        const inner = selected || placeholder;
        view.dispatch({
          changes: { from, to, insert: `${open}${inner}${close}` },
          selection: { anchor: from + open.length, head: from + open.length + inner.length }
        });
        view.focus();
      },
      toggleHeading(level: 1 | 2 | 3) {
        const view = viewRef.current;
        if (!view) return;
        const targetPrefix = `${'#'.repeat(level)} `;
        const { from, to } = view.state.selection.main;
        const startLine = view.state.doc.lineAt(from).number;
        const endLine = view.state.doc.lineAt(to).number;
        const changes: Array<{ from: number; to: number; insert: string }> = [];

        for (let ln = startLine; ln <= endLine; ln++) {
          const line = view.state.doc.line(ln);
          const m = line.text.match(/^(#{1,6}\s+)/);
          if (m) {
            if (m[1] === targetPrefix) {
              changes.push({ from: line.from, to: line.from + m[1].length, insert: '' });
            } else {
              changes.push({ from: line.from, to: line.from + m[1].length, insert: targetPrefix });
            }
          } else {
            changes.push({ from: line.from, to: line.from, insert: targetPrefix });
          }
        }
        view.dispatch({ changes });
        view.focus();
      },
      toggleLinePrefix(prefix: string) {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        const startLine = view.state.doc.lineAt(from).number;
        const endLine = view.state.doc.lineAt(to).number;
        const changes: Array<{ from: number; to: number; insert: string }> = [];

        for (let ln = startLine; ln <= endLine; ln++) {
          const line = view.state.doc.line(ln);
          if (line.text.startsWith(prefix)) {
            changes.push({ from: line.from, to: line.from + prefix.length, insert: '' });
          } else {
            const actualPrefix = prefix === '1. ' ? `${ln - startLine + 1}. ` : prefix;
            changes.push({ from: line.from, to: line.from, insert: actualPrefix });
          }
        }
        view.dispatch({ changes });
        view.focus();
      },
      insertBlock(snippet: string) {
        const view = viewRef.current;
        if (!view) return;
        const { from, to } = view.state.selection.main;
        view.dispatch({
          changes: { from, to, insert: snippet },
          selection: { anchor: from + snippet.length }
        });
        view.focus();
      },
      clearFormatting() {
        const view = viewRef.current;
        if (!view) return;
        const { from, to, empty } = view.state.selection.main;
        if (empty) {
          const line = view.state.doc.lineAt(from);
          const cleaned = line.text
            .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+\.\s+)/, '')
            .replace(/(\*\*|__|~~|==|`)/g, '')
            .replace(/<\/?u>/gi, '')
            .replace(/\*([^*\n]+)\*/g, '$1');
          view.dispatch({
            changes: { from: line.from, to: line.to, insert: cleaned }
          });
        } else {
          const sel = view.state.sliceDoc(from, to);
          const cleaned = sel
            .replace(/^(\s{0,3})(?:#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+\.\s+)/gm, '$1')
            .replace(/(\*\*|__|~~|==|`)/g, '')
            .replace(/<\/?u>/gi, '')
            .replace(/\*([^*\n]+)\*/g, '$1');
          view.dispatch({
            changes: { from, to, insert: cleaned },
            selection: { anchor: from, head: from + cleaned.length }
          });
        }
        view.focus();
      }
    }));

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const saveKeymap = keymap.of([
        {
          key: 'Mod-s',
          run: () => {
            onSaveRef.current?.();
            return true;
          }
        }
      ]);

      const state = EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          highlightSelectionMatches(),
          search({ top: true }),
          history(),
          markdown(),
          syntaxHighlighting(markdownHighlight),
          EditorView.lineWrapping,
          themeCompRef.current.of(buildCursorTheme(isDarkTheme(theme))),
          inlineCompRef.current.of(inlineMode ? [obsidianLivePreviewExtension(), markdownTableField] : []),
          saveKeymap,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          EditorView.editorAttributes.of({ class: 'cm-mono-prose' }),
          readOnlyCompRef.current.of(EditorState.readOnly.of(readOnly)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              if (suppressNextChangeRef.current) {
                suppressNextChangeRef.current = false;
              } else {
                onChangeRef.current(update.state.doc.toString());
              }
            }
            if (update.selectionSet && onSelectionRef.current) {
              const sel = update.state.selection.main;
              if (sel.empty) {
                onSelectionRef.current(null);
              } else {
                const selectedText = update.state.sliceDoc(sel.from, sel.to);
                const startLine = update.state.doc.lineAt(sel.from).number;
                const endLine = update.state.doc.lineAt(sel.to).number;
                onSelectionRef.current({
                  filePath: filePathRef.current,
                  text: selectedText,
                  startLine,
                  endLine
                });
              }
            }
          })
        ]
      });

      const view = new EditorView({ state, parent: container });
      viewRef.current = view;

      return () => {
        view.destroy();
        viewRef.current = null;
      };
    }, []);

    // Sync external value changes (e.g. tab switch or disk reload)
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (current !== value) {
        suppressNextChangeRef.current = true;
        view.dispatch({
          changes: { from: 0, to: current.length, insert: value }
        });
      }
    }, [value, filePath]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: themeCompRef.current.reconfigure(buildCursorTheme(isDarkTheme(theme)))
      });
    }, [theme]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: inlineCompRef.current.reconfigure(inlineMode ? [obsidianLivePreviewExtension(), markdownTableField] : [])
      });
    }, [inlineMode]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: readOnlyCompRef.current.reconfigure(EditorState.readOnly.of(readOnly))
      });
    }, [readOnly]);

    return <div ref={containerRef} className="h-full w-full overflow-hidden" />;
  }
);
