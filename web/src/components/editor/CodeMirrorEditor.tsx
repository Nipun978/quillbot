import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { EditorState, Compartment, StateEffect, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, undo } from '@codemirror/commands';
import { search, searchKeymap, highlightSelectionMatches, openSearchPanel } from '@codemirror/search';
import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { isDarkTheme, type EditorContextSelection, type SelectionAnchorCoords, type TagSuggestion, type ThemeMode } from '../../types/ide';
import { beatActionsFacet, markdownTableField, obsidianLivePreviewExtension, tagClickFacet } from './obsidianLivePreview';
import { isManuscriptChapterPath, matchInlineTagsInLine } from './tagUtils';

export interface CodeMirrorEditorHandle {
  scrollToPattern: (regex: RegExp) => void;
  scrollToLine: (lineNum: number) => void;
  focus: () => void;
  undo: () => void;
  redo: () => void;
  openSearch: () => void;
  wrapSelection: (open: string, close?: string, placeholder?: string) => void;
  toggleHeading: (level: 1 | 2 | 3) => void;
  toggleLinePrefix: (prefix: string) => void;
  insertBlock: (snippet: string) => void;
  clearFormatting: () => void;
  replaceRange: (from: number, to: number, insertText: string) => void;
  triggerQuickWriteAtCursor: () => void;
}

class QuickWriteGhostWidget extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-quick-write-ghost';
    span.textContent = 'Ctrl+I for AI';
    span.setAttribute('aria-hidden', 'true');
    return span;
  }
  eq() {
    return true;
  }
  ignoreEvent() {
    return true;
  }
}

const setQuickWriteGhostEffect = StateEffect.define<number | null>();

const quickWriteGhostField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setQuickWriteGhostEffect)) {
        if (effect.value === null) return Decoration.none;
        const pos = Math.max(0, Math.min(tr.state.doc.length, effect.value));
        return Decoration.set([
          Decoration.widget({
            widget: new QuickWriteGhostWidget(),
            side: 1
          }).range(pos)
        ]);
      }
    }
    if (tr.docChanged || tr.selection) {
      return Decoration.none;
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f)
});

interface CodeMirrorEditorProps {
  value: string;
  filePath: string;
  theme?: ThemeMode;
  inlineMode?: boolean;
  readOnly?: boolean;
  showQuickWriteHint?: boolean;
  onChange: (nextVal: string) => void;
  onSelectionChange?: (selection: EditorContextSelection | null) => void;
  onSelectionCoords?: (coords: SelectionAnchorCoords | null) => void;
  onQuickWrite?: (coords: SelectionAnchorCoords) => void;
  onSave?: () => void;
  onBeatCritic?: (beatNum: number) => void;
  onBeatButterfly?: (beatNum: number) => void;
  onOpenTag?: (rawTag: string) => void;
  knownTagKeys?: ReadonlySet<string>;
  onSuggestTags?: (params: { q: string; mode: 'at' | 'hash'; file?: string; targetFile?: string }) => Promise<{ items: TagSuggestion[] }>;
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
    {
      value,
      filePath,
      theme = 'quillbot-dark',
      inlineMode = false,
      readOnly = false,
      showQuickWriteHint = false,
      onChange,
      onSelectionChange,
      onSelectionCoords,
      onQuickWrite,
      onSave,
      onBeatCritic,
      onBeatButterfly,
      onOpenTag,
      knownTagKeys,
      onSuggestTags
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const themeCompRef = useRef(new Compartment());
    const inlineCompRef = useRef(new Compartment());
    const readOnlyCompRef = useRef(new Compartment());
    const beatActionsCompRef = useRef(new Compartment());
    const onChangeRef = useRef(onChange);
    const onSelectionRef = useRef(onSelectionChange);
    const onSelectionCoordsRef = useRef(onSelectionCoords);
    const onQuickWriteRef = useRef(onQuickWrite);
    const onSaveRef = useRef(onSave);
    const onBeatCriticRef = useRef(onBeatCritic);
    const onBeatButterflyRef = useRef(onBeatButterfly);
    const onOpenTagRef = useRef(onOpenTag);
    const knownTagKeysRef = useRef<ReadonlySet<string> | undefined>(knownTagKeys);
    const onSuggestTagsRef = useRef(onSuggestTags);
    const tagClickCompRef = useRef(new Compartment());
    const showHintRef = useRef(showQuickWriteHint);
    const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const filePathRef = useRef(filePath);
    const suppressNextChangeRef = useRef(false);

    onChangeRef.current = onChange;
    onSelectionRef.current = onSelectionChange;
    onSelectionCoordsRef.current = onSelectionCoords;
    onQuickWriteRef.current = onQuickWrite;
    onSaveRef.current = onSave;
    onBeatCriticRef.current = onBeatCritic;
    onBeatButterflyRef.current = onBeatButterfly;
    onOpenTagRef.current = onOpenTag;
    knownTagKeysRef.current = knownTagKeys;
    onSuggestTagsRef.current = onSuggestTags;
    showHintRef.current = showQuickWriteHint;
    filePathRef.current = filePath;

    const clearIdleHint = (view?: EditorView | null) => {
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (view && (view.state.field(quickWriteGhostField, false)?.size ?? 0) > 0) {
        view.dispatch({ effects: setQuickWriteGhostEffect.of(null) });
      }
    };

    const scheduleIdleHint = (view: EditorView) => {
      if (idleTimerRef.current) {
        clearTimeout(idleTimerRef.current);
        idleTimerRef.current = null;
      }
      if (!showHintRef.current || view.state.readOnly || !view.hasFocus) return;
      const sel = view.state.selection.main;
      if (!sel.empty) return;
      const line = view.state.doc.lineAt(sel.head);
      // Show only at end of a line (empty or end of prose line)
      if (sel.head !== line.to) return;
      const targetPos = sel.head;
      idleTimerRef.current = setTimeout(() => {
        if (!showHintRef.current || !viewRef.current || viewRef.current !== view) return;
        if (!view.hasFocus || view.state.readOnly) return;
        const currSel = view.state.selection.main;
        if (!currSel.empty || currSel.head !== targetPos) return;
        view.dispatch({ effects: setQuickWriteGhostEffect.of(targetPos) });
      }, 1500);
    };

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
      scrollToLine(lineNum: number) {
        const view = viewRef.current;
        if (!view) return;
        const clamped = Math.max(1, Math.min(view.state.doc.lines, Math.floor(lineNum || 1)));
        const line = view.state.doc.line(clamped);
        view.dispatch({
          selection: { anchor: line.from, head: line.to },
          effects: EditorView.scrollIntoView(line.from, { y: 'center' })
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
      },
      replaceRange(from: number, to: number, insertText: string) {
        const view = viewRef.current;
        if (!view) return;
        const safeFrom = Math.max(0, Math.min(view.state.doc.length, from));
        const safeTo = Math.max(safeFrom, Math.min(view.state.doc.length, to));
        suppressNextChangeRef.current = true;
        view.dispatch({
          changes: { from: safeFrom, to: safeTo, insert: insertText },
          selection: { anchor: safeFrom + insertText.length }
        });
        view.focus();
      },
      triggerQuickWriteAtCursor() {
        const view = viewRef.current;
        if (!view || !onQuickWriteRef.current || view.state.readOnly) return;
        clearIdleHint(view);
        const sel = view.state.selection.main;
        const startRect = view.coordsAtPos(sel.from);
        const endRect = view.coordsAtPos(sel.to);
        const fallback = view.dom.getBoundingClientRect();
        onQuickWriteRef.current({
          from: sel.from,
          to: sel.to,
          text: view.state.sliceDoc(sel.from, sel.to),
          top: startRect?.top ?? fallback.top + 80,
          bottom: endRect?.bottom ?? startRect?.bottom ?? fallback.top + 100,
          left: startRect?.left ?? fallback.left + 40
        });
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
        },
        {
          key: 'Mod-i',
          run: (view) => {
            if (!onQuickWriteRef.current || view.state.readOnly) return false;
            const sel = view.state.selection.main;
            const startRect = view.coordsAtPos(sel.from);
            const endRect = view.coordsAtPos(sel.to);
            const fallback = view.dom.getBoundingClientRect();
            onQuickWriteRef.current({
              from: sel.from,
              to: sel.to,
              text: view.state.sliceDoc(sel.from, sel.to),
              top: startRect?.top ?? fallback.top + 80,
              bottom: endRect?.bottom ?? startRect?.bottom ?? fallback.top + 100,
              left: startRect?.left ?? fallback.left + 40
            });
            return true;
          }
        }
      ]);

      const tagCompletionSource = async (context: CompletionContext): Promise<CompletionResult | null> => {
        const suggestFn = onSuggestTagsRef.current;
        if (!suggestFn || isManuscriptChapterPath(filePathRef.current)) return null;

        // Pattern 1: @path/to/file.md#<query>
        const fileHashMatch = context.matchBefore(/@([A-Za-z0-9_.\-/\\]+\.(?:md|txt))#[A-Za-z0-9_\s-]*$/i);
        if (fileHashMatch) {
          const hashIdx = fileHashMatch.text.lastIndexOf('#');
          const targetFile = fileHashMatch.text.slice(1, hashIdx);
          const q = fileHashMatch.text.slice(hashIdx + 1).trim();
          try {
            const res = await suggestFn({ q, mode: 'hash', file: filePathRef.current, targetFile });
            if (!res.items.length) return null;
            return {
              from: fileHashMatch.from + hashIdx + 1,
              options: res.items.map((it) => ({
                label: it.label,
                apply: it.insertText,
                detail: it.detail,
                type: 'constant'
              })),
              filter: false
            };
          } catch {
            return null;
          }
        }

        // Pattern 2: @<entity or file query> (avoid popping up while typing normal prose sentences after an unresolved @word)
        const atMatch = context.matchBefore(/(?<![A-Za-z0-9._%+-])@(?:\[[^\]\n]*|[\p{L}\p{N}_.\-/\\]+(?:\s+[\p{L}\p{N}_-]*)?)?$/u);
        if (atMatch) {
          const q = atMatch.text.slice(1).replace(/^\[/, '').trim();
          try {
            const res = await suggestFn({ q, mode: 'at', file: filePathRef.current });
            if (!res.items.length) return null;
            return {
              from: atMatch.from,
              options: res.items.map((it) => ({
                label: it.label,
                apply: it.insertText,
                detail: it.detail,
                type: it.kind === 'character' ? 'variable' : it.kind === 'location' ? 'class' : 'text'
              })),
              filter: false
            };
          } catch {
            return null;
          }
        }

        // Pattern 3: standalone #<line query>
        const lineHashMatch = context.matchBefore(/(?<![A-Za-z0-9/_&#\-:])#[A-Za-z0-9_-]*$/);
        if (lineHashMatch) {
          const q = lineHashMatch.text.slice(1).trim();
          try {
            const res = await suggestFn({ q, mode: 'hash', file: filePathRef.current, targetFile: filePathRef.current });
            if (!res.items.length) return null;
            return {
              from: lineHashMatch.from + 1,
              options: res.items.map((it) => ({
                label: it.label,
                apply: it.insertText,
                detail: it.detail,
                type: 'constant'
              })),
              filter: false
            };
          } catch {
            return null;
          }
        }

        return null;
      };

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
          beatActionsCompRef.current.of(
            beatActionsFacet.of({
              enabled: Boolean(onBeatCriticRef.current || onBeatButterflyRef.current),
              onCritic: onBeatCriticRef.current ? (b) => onBeatCriticRef.current?.(b) : undefined,
              onButterfly: onBeatButterflyRef.current ? (b) => onBeatButterflyRef.current?.(b) : undefined
            })
          ),
          tagClickCompRef.current.of(
            tagClickFacet.of({
              enabled: Boolean(onOpenTagRef.current) && !isManuscriptChapterPath(filePathRef.current),
              onOpenTag: (raw) => onOpenTagRef.current?.(raw),
              knownTagKeys: knownTagKeysRef.current
            })
          ),
          autocompletion({
            override: [tagCompletionSource],
            activateOnTyping: true,
            maxRenderedOptions: 20
          }),
          inlineCompRef.current.of(inlineMode ? [obsidianLivePreviewExtension(), markdownTableField] : []),
          quickWriteGhostField,
          saveKeymap,
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          EditorView.editorAttributes.of({ class: 'cm-mono-prose' }),
          readOnlyCompRef.current.of(EditorState.readOnly.of(readOnly)),
          EditorView.domEventHandlers({
            mousedown: (event, view) => {
              if ((event.ctrlKey || event.metaKey) && onOpenTagRef.current) {
                const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
                if (pos !== null) {
                  const line = view.state.doc.lineAt(pos);
                  const col = pos - line.from;
                  const tagsInLine = matchInlineTagsInLine(line.text);
                  const hit = tagsInLine.find((t) => col >= t.start && col <= t.end);
                  if (hit) {
                    event.preventDefault();
                    onOpenTagRef.current(hit.raw);
                    return true;
                  }
                }
              }
              return false;
            },
            blur: (_event, view) => {
              clearIdleHint(view);
            },
            scroll: (_event, view) => {
              clearIdleHint(view);
            }
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged || update.selectionSet || update.focusChanged) {
              if (update.focusChanged && !update.view.hasFocus) {
                clearIdleHint(update.view);
              } else {
                scheduleIdleHint(update.view);
              }
            }
            if (update.docChanged) {
              if (suppressNextChangeRef.current) {
                suppressNextChangeRef.current = false;
              } else {
                onChangeRef.current(update.state.doc.toString());
              }
            }
            if (update.selectionSet && (onSelectionRef.current || onSelectionCoordsRef.current)) {
              const sel = update.state.selection.main;
              if (sel.empty) {
                onSelectionRef.current?.(null);
                onSelectionCoordsRef.current?.(null);
              } else {
                const selectedText = update.state.sliceDoc(sel.from, sel.to);
                const startLine = update.state.doc.lineAt(sel.from).number;
                const endLine = update.state.doc.lineAt(sel.to).number;
                onSelectionRef.current?.({
                  filePath: filePathRef.current,
                  text: selectedText,
                  startLine,
                  endLine
                });
                if (onSelectionCoordsRef.current) {
                  const startRect = update.view.coordsAtPos(sel.from);
                  const endRect = update.view.coordsAtPos(sel.to);
                  if (startRect && endRect) {
                    onSelectionCoordsRef.current({
                      from: sel.from,
                      to: sel.to,
                      text: selectedText,
                      top: Math.min(startRect.top, endRect.top),
                      bottom: Math.max(startRect.bottom, endRect.bottom),
                      left: startRect.left
                    });
                  }
                }
              }
            }
          })
        ]
      });

      const view = new EditorView({ state, parent: container });
      viewRef.current = view;

      return () => {
        if (idleTimerRef.current) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }
        view.destroy();
        viewRef.current = null;
      };
    }, []);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (!showQuickWriteHint) {
        clearIdleHint(view);
      } else {
        scheduleIdleHint(view);
      }
    }, [showQuickWriteHint]);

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

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: beatActionsCompRef.current.reconfigure(
          beatActionsFacet.of({
            enabled: Boolean(onBeatCritic || onBeatButterfly),
            onCritic: onBeatCritic ? (b) => onBeatCriticRef.current?.(b) : undefined,
            onButterfly: onBeatButterfly ? (b) => onBeatButterflyRef.current?.(b) : undefined
          })
        )
      });
    }, [Boolean(onBeatCritic), Boolean(onBeatButterfly)]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: tagClickCompRef.current.reconfigure(
          tagClickFacet.of({
            enabled: Boolean(onOpenTag) && !isManuscriptChapterPath(filePath),
            onOpenTag: (raw) => onOpenTagRef.current?.(raw),
            knownTagKeys
          })
        )
      });
    }, [Boolean(onOpenTag), filePath, knownTagKeys]);

    return <div ref={containerRef} className="h-full w-full overflow-hidden" />;
  }
);
