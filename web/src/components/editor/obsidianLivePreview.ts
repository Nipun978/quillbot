import { type EditorState, Facet, Range, StateField } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType
} from '@codemirror/view';
import { isTagKnown, matchInlineTagsInLine, type InlineTagMatch } from './tagUtils';

export interface TagClickConfig {
  enabled: boolean;
  onOpenTag?: (rawTag: string) => void;
  knownTagKeys?: ReadonlySet<string>;
}

export const tagClickFacet = Facet.define<TagClickConfig, TagClickConfig>({
  combine: (values) => values[values.length - 1] || { enabled: false }
});

class InlineTagPillWidget extends WidgetType {
  constructor(private tag: InlineTagMatch, private known: boolean) {
    super();
  }
  eq(other: InlineTagPillWidget) {
    return this.tag.raw === other.tag.raw && this.tag.displayLabel === other.tag.displayLabel && this.known === other.known;
  }
  toDOM(view: EditorView) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const modifier = !this.known
      ? ' cm-live-tag-pill--missing'
      : (this.tag.kind !== 'entity' ? ` cm-live-tag-pill--${this.tag.kind}` : '');
    btn.className = `cm-live-tag-pill${modifier}`;
    btn.textContent = this.tag.kind === 'entity' ? `@${this.tag.displayLabel}` : this.tag.displayLabel;
    btn.title = this.known
      ? `Open ${this.tag.raw}`
      : `Unresolved tag (${this.tag.raw}) — not found in Story Bible`;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cfg = view.state.facet(tagClickFacet);
      cfg.onOpenTag?.(this.tag.raw);
    });
    return btn;
  }
  ignoreEvent() {
    return true;
  }
}

export interface BeatInlineActions {
  enabled: boolean;
  onCritic?: (beatNum: number) => void;
  onButterfly?: (beatNum: number) => void;
}

export const beatActionsFacet = Facet.define<BeatInlineActions, BeatInlineActions>({
  combine: (values) => values[values.length - 1] || { enabled: false }
});

function createBeatActionGroup(beatNum: number, actions: BeatInlineActions): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'cm-live-beat-actions';

  if (actions.onCritic) {
    const criticBtn = document.createElement('button');
    criticBtn.type = 'button';
    criticBtn.className = 'cm-live-beat-btn cm-live-beat-btn--critic';
    criticBtn.textContent = 'Critic';
    criticBtn.title = `Audit Beat ${beatNum} with Critic`;
    criticBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    criticBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      actions.onCritic?.(beatNum);
    });
    wrap.appendChild(criticBtn);
  }

  if (actions.onButterfly) {
    const bfBtn = document.createElement('button');
    bfBtn.type = 'button';
    bfBtn.className = 'cm-live-beat-btn cm-live-beat-btn--butterfly';
    bfBtn.textContent = 'Butterfly';
    bfBtn.title = `Run Butterfly Check from Beat ${beatNum}`;
    bfBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    bfBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      actions.onButterfly?.(beatNum);
    });
    wrap.appendChild(bfBtn);
  }

  return wrap;
}

class BeatHeadingActionsWidget extends WidgetType {
  constructor(private beatNum: number, private hasCritic: boolean, private hasButterfly: boolean) {
    super();
  }
  eq(other: BeatHeadingActionsWidget) {
    return this.beatNum === other.beatNum && this.hasCritic === other.hasCritic && this.hasButterfly === other.hasButterfly;
  }
  toDOM(view: EditorView) {
    const actions = view.state.facet(beatActionsFacet);
    return createBeatActionGroup(this.beatNum, actions);
  }
  ignoreEvent() {
    return true;
  }
}

class BulletWidget extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-live-bullet';
    span.textContent = '•';
    return span;
  }
}

class HrWidget extends WidgetType {
  toDOM() {
    const hr = document.createElement('div');
    hr.className = 'cm-live-hr';
    return hr;
  }
}

class BeatMarkerWidget extends WidgetType {
  constructor(private beatNum: string, private showActions: boolean, private hasCritic: boolean, private hasButterfly: boolean) {
    super();
  }
  eq(other: BeatMarkerWidget) {
    return (
      this.beatNum === other.beatNum &&
      this.showActions === other.showActions &&
      this.hasCritic === other.hasCritic &&
      this.hasButterfly === other.hasButterfly
    );
  }
  toDOM(view: EditorView) {
    const holder = document.createElement('span');
    holder.style.display = 'inline-flex';
    holder.style.alignItems = 'center';
    const badge = document.createElement('span');
    badge.className = 'cm-live-beat-pill';
    badge.textContent = `Beat ${this.beatNum}`;
    holder.appendChild(badge);
    if (this.showActions) {
      const actions = view.state.facet(beatActionsFacet);
      holder.appendChild(createBeatActionGroup(parseInt(this.beatNum, 10) || 1, actions));
    }
    return holder;
  }
  ignoreEvent() {
    return true;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(private checked: boolean, private bracketFrom: number) {
    super();
  }
  eq(other: TaskCheckboxWidget) {
    return this.checked === other.checked && this.bracketFrom === other.bracketFrom;
  }
  toDOM(view: EditorView) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.className = 'cm-live-checkbox';
    input.addEventListener('mousedown', (e) => {
      e.preventDefault();
      view.dispatch({
        changes: {
          from: this.bracketFrom,
          to: this.bracketFrom + 3,
          insert: this.checked ? '[ ]' : '[x]'
        }
      });
    });
    return input;
  }
  ignoreEvent() {
    return true;
  }
}

function getCursorActiveLines(view: EditorView): Set<number> {
  const lines = new Set<number>();
  for (const range of view.state.selection.ranges) {
    const startLine = view.state.doc.lineAt(range.from).number;
    const endLine = view.state.doc.lineAt(range.to).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      lines.add(ln);
    }
  }
  return lines;
}

function selectionOverlaps(view: EditorView, from: number, to: number): boolean {
  for (const range of view.state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

function decorateInlineMarkdown(
  view: EditorView,
  lineFrom: number,
  text: string,
  out: Range<Decoration>[]
) {
  const patterns: Array<{
    regex: RegExp;
    cls: string;
    openLen: number;
    closeLen: number;
    group?: number;
  }> = [
    { regex: /\*\*([^*\n]+?)\*\*/g, cls: 'cm-live-bold', openLen: 2, closeLen: 2 },
    { regex: /__([^_\n]+?)__/g, cls: 'cm-live-bold', openLen: 2, closeLen: 2 },
    { regex: /(^|[^*])\*([^*\n]+?)\*(?!\*)/g, cls: 'cm-live-italic', openLen: 1, closeLen: 1, group: 2 },
    { regex: /~~([^~\n]+?)~~/g, cls: 'cm-live-strike', openLen: 2, closeLen: 2 },
    { regex: /==([^=\n]+?)==/g, cls: 'cm-live-highlight', openLen: 2, closeLen: 2 },
    { regex: /<u>([^<\n]+?)<\/u>/gi, cls: 'cm-live-underline', openLen: 3, closeLen: 4 },
    { regex: /`([^`\n]+?)`/g, cls: 'cm-live-code', openLen: 1, closeLen: 1 }
  ];

  const occupied: Array<[number, number]> = [];
  const overlapsOccupied = (a: number, b: number) =>
    occupied.some(([s, e]) => a < e && b > s);

  for (const p of patterns) {
    let m: RegExpExecArray | null;
    while ((m = p.regex.exec(text)) !== null) {
      const leadOffset = p.group === 2 ? m[1].length : 0;
      const start = lineFrom + m.index + leadOffset;
      const fullLen = m[0].length - leadOffset;
      const end = start + fullLen;
      if (overlapsOccupied(start, end)) continue;
      occupied.push([start, end]);

      const contentStart = start + p.openLen;
      const contentEnd = end - p.closeLen;
      if (contentStart >= contentEnd) continue;

      out.push(Decoration.mark({ class: p.cls }).range(contentStart, contentEnd));
      if (!selectionOverlaps(view, start, end)) {
        out.push(Decoration.replace({}).range(start, contentStart));
        out.push(Decoration.replace({}).range(contentEnd, end));
      }
    }
  }

  // Links: [label](url)
  const linkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(text)) !== null) {
    const start = lineFrom + lm.index;
    const end = start + lm[0].length;
    if (overlapsOccupied(start, end)) continue;
    occupied.push([start, end]);
    const rawHref = lm[2].trim();
    let isSafeHref = false;
    if (rawHref.startsWith('#') || rawHref.startsWith('/') || rawHref.startsWith('./') || rawHref.startsWith('../')) {
      isSafeHref = true;
    } else {
      try {
        const parsed = new URL(rawHref);
        isSafeHref = parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
      } catch {
        isSafeHref = !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref);
      }
    }
    if (!isSafeHref) continue;
    const labelStart = start + 1;
    const labelEnd = labelStart + lm[1].length;
    out.push(Decoration.mark({ class: 'cm-live-link' }).range(labelStart, labelEnd));
    if (!selectionOverlaps(view, start, end)) {
      out.push(Decoration.replace({}).range(start, labelStart));
      out.push(Decoration.replace({}).range(labelEnd, end));
    }
  }

  // Inline Obsidian-style @entity, @file/Heading#line, and #line clickable pills
  // Track only code and markdown-link ranges (NOT bold/italic marks) so **@Varun** renders a bold clickable pill!
  const tagCfg = view.state.facet(tagClickFacet);
  if (tagCfg.enabled) {
    const tagSkipRanges: Array<[number, number]> = [];
    const codeRe = /`[^`\n]+`/g;
    let cm: RegExpExecArray | null;
    while ((cm = codeRe.exec(text)) !== null) {
      tagSkipRanges.push([lineFrom + cm.index, lineFrom + cm.index + cm[0].length]);
    }
    const mdLinkRe = /\[[^\]]+\]\([^)\s]+\)/g;
    let mlm: RegExpExecArray | null;
    while ((mlm = mdLinkRe.exec(text)) !== null) {
      tagSkipRanges.push([lineFrom + mlm.index, lineFrom + mlm.index + mlm[0].length]);
    }
    const inlineTags = matchInlineTagsInLine(text);
    for (const tag of inlineTags) {
      const start = lineFrom + tag.start;
      const end = lineFrom + tag.end;
      if (tagSkipRanges.some(([a, b]) => start < b && end > a)) continue;
      if (!selectionOverlaps(view, start, end)) {
        const known = isTagKnown(tag, tagCfg.knownTagKeys);
        out.push(
          Decoration.replace({
            widget: new InlineTagPillWidget(tag, known)
          }).range(start, end)
        );
      } else {
        out.push(Decoration.mark({ class: 'cm-live-tag-source' }).range(start, end));
      }
    }
  }
}

function buildDecorations(view: EditorView): DecorationSet {
  const activeLines = getCursorActiveLines(view);
  const doc = view.state.doc;
  const decos: Range<Decoration>[] = [];

  // Pre-scan fences cleanly up to viewport end
  const maxEnd = view.viewport.to;
  const maxLine = doc.lineAt(Math.min(doc.length, maxEnd)).number;
  let inFence = false;
  const fenceLines = new Set<number>();
  for (let ln = 1; ln <= maxLine; ln++) {
    const line = doc.line(ln);
    if (/^\s*```/.test(line.text)) {
      fenceLines.add(ln);
      inFence = !inFence;
    } else if (inFence) {
      fenceLines.add(ln);
    }
  }

  const processedLines = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (processedLines.has(line.number)) continue;
      processedLines.add(line.number);

      const isActiveLine = activeLines.has(line.number);
      const text = line.text;

      if (fenceLines.has(line.number)) {
        decos.push(Decoration.line({ class: 'cm-live-codeblock' }).range(line.from));
        continue;
      }

      // Quillbot beat marker: <!-- BEAT N -->
      const beatMatch = text.match(/^\s*<!--\s*BEAT\s+(\d+)\s*-->\s*$/i);
      if (beatMatch) {
        const actions = view.state.facet(beatActionsFacet);
        const showActs = Boolean(actions.enabled && (actions.onCritic || actions.onButterfly));
        if (!isActiveLine) {
          decos.push(
            Decoration.replace({
              widget: new BeatMarkerWidget(beatMatch[1], showActs, Boolean(actions.onCritic), Boolean(actions.onButterfly))
            }).range(line.from, line.to)
          );
        } else if (showActs) {
          decos.push(
            Decoration.widget({
              widget: new BeatHeadingActionsWidget(parseInt(beatMatch[1], 10) || 1, Boolean(actions.onCritic), Boolean(actions.onButterfly)),
              side: 1
            }).range(line.to)
          );
        }
        continue;
      }

      // Horizontal rule
      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(text)) {
        if (!isActiveLine) {
          decos.push(Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to));
        }
        continue;
      }

      // ATX Headings
      const headingMatch = text.match(/^(#{1,6})(\s+)/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const cls = level === 1 ? 'cm-live-h1' : level === 2 ? 'cm-live-h2' : level === 3 ? 'cm-live-h3' : 'cm-live-h4';
        decos.push(Decoration.line({ class: cls }).range(line.from));
        if (!isActiveLine) {
          decos.push(Decoration.replace({}).range(line.from, line.from + headingMatch[0].length));
        }
        decorateInlineMarkdown(view, line.from, text, decos);

        // Plan beat heading: ### Beat N: Title -> inline on-demand Critic & Butterfly buttons
        const planBeatMatch = text.match(/^#{2,3}\s+Beat\s+(\d+)\b/i);
        if (planBeatMatch) {
          const actions = view.state.facet(beatActionsFacet);
          if (actions.enabled && (actions.onCritic || actions.onButterfly)) {
            decos.push(
              Decoration.widget({
                widget: new BeatHeadingActionsWidget(parseInt(planBeatMatch[1], 10) || 1, Boolean(actions.onCritic), Boolean(actions.onButterfly)),
                side: 1
              }).range(line.to)
            );
          }
        }
        continue;
      }

      // Blockquote
      const quoteMatch = text.match(/^(\s*>\s?)/);
      if (quoteMatch) {
        decos.push(Decoration.line({ class: 'cm-live-quote' }).range(line.from));
        if (!isActiveLine) {
          decos.push(Decoration.replace({}).range(line.from, line.from + quoteMatch[0].length));
        }
        decorateInlineMarkdown(view, line.from, text, decos);
        continue;
      }

      // Task checkbox list: - [ ] or - [x]
      const taskMatch = text.match(/^(\s*[-*+]\s+)(\[[ xX]\])(\s+)/);
      if (taskMatch) {
        const prefixLen = taskMatch[1].length;
        const bracketFrom = line.from + prefixLen;
        const isChecked = /x/i.test(taskMatch[2]);
        if (!isActiveLine) {
          decos.push(Decoration.replace({}).range(line.from, bracketFrom));
          decos.push(
            Decoration.replace({
              widget: new TaskCheckboxWidget(isChecked, bracketFrom)
            }).range(bracketFrom, bracketFrom + 3)
          );
        }
        decorateInlineMarkdown(view, line.from, text, decos);
        continue;
      }

      // Bullet list: - item / * item
      const bulletMatch = text.match(/^(\s*)([-*+])(\s+)/);
      if (bulletMatch) {
        const markerFrom = line.from + bulletMatch[1].length;
        const markerTo = markerFrom + bulletMatch[2].length;
        if (!isActiveLine) {
          decos.push(
            Decoration.replace({ widget: new BulletWidget() }).range(markerFrom, markerTo)
          );
        }
        decorateInlineMarkdown(view, line.from, text, decos);
        continue;
      }

      decorateInlineMarkdown(view, line.from, text, decos);
    }
  }

  return Decoration.set(decos, true);
}

export function obsidianLivePreviewExtension() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorations(update.view);
        }
      }
    },
    {
      decorations: (v) => v.decorations
    }
  );
}

type TableAlign = 'left' | 'center' | 'right';

interface ParsedTableBlock {
  from: number;
  to: number;
  rawText: string;
  headers: string[];
  alignments: TableAlign[];
  rows: string[][];
  headerLineFrom: number;
  rowLineFroms: number[];
}

function splitTableCells(lineText: string): string[] {
  let trimmed = lineText.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableDelimiterLine(lineText: string): TableAlign[] | null {
  const trimmed = lineText.trim();
  if (!trimmed.includes('|')) return null;
  const cells = splitTableCells(trimmed);
  if (cells.length === 0) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) alignments.push('center');
    else if (cell.endsWith(':')) alignments.push('right');
    else alignments.push('left');
  }
  return alignments;
}

function appendFormattedCellContent(parent: HTMLElement, text: string) {
  const tokenRe = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|~~[^~]+~~|==[^=]+==|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, m.index)));
    }
    const tok = m[0];
    if (tok.startsWith('**') || tok.startsWith('__')) {
      const el = document.createElement('strong');
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('~~')) {
      const el = document.createElement('del');
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('==')) {
      const el = document.createElement('mark');
      el.className = 'cm-live-highlight';
      el.textContent = tok.slice(2, -2);
      parent.appendChild(el);
    } else if (tok.startsWith('`')) {
      const el = document.createElement('code');
      el.className = 'cm-live-code';
      el.textContent = tok.slice(1, -1);
      parent.appendChild(el);
    } else if (tok.startsWith('*')) {
      const el = document.createElement('em');
      el.textContent = tok.slice(1, -1);
      parent.appendChild(el);
    } else if (tok.startsWith('[')) {
      const linkMatch = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      if (linkMatch) {
        const rawHref = linkMatch[2].trim();
        let isSafeHref = false;
        if (rawHref.startsWith('#') || rawHref.startsWith('/') || rawHref.startsWith('./') || rawHref.startsWith('../')) {
          isSafeHref = true;
        } else {
          try {
            const parsed = new URL(rawHref);
            isSafeHref = parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
          } catch {
            isSafeHref = !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref);
          }
        }
        if (isSafeHref) {
          const a = document.createElement('a');
          a.className = 'cm-live-link';
          a.textContent = linkMatch[1];
          a.href = rawHref;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(linkMatch[1]));
        }
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    }
    lastIdx = m.index + tok.length;
  }
  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

class TableWidget extends WidgetType {
  constructor(private table: ParsedTableBlock) {
    super();
  }
  eq(other: TableWidget) {
    return (
      this.table.rawText === other.table.rawText &&
      this.table.from === other.table.from &&
      this.table.to === other.table.to
    );
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-table-wrap';
    wrap.title = 'Click any row to edit Markdown table';

    const tableEl = document.createElement('table');
    tableEl.className = 'cm-live-table';

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    headTr.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      view.dispatch({
        selection: { anchor: this.table.headerLineFrom },
        effects: EditorView.scrollIntoView(this.table.headerLineFrom, { y: 'nearest' })
      });
      view.focus();
    });

    const colCount = Math.max(this.table.headers.length, this.table.alignments.length);
    for (let c = 0; c < colCount; c++) {
      const th = document.createElement('th');
      th.style.textAlign = this.table.alignments[c] || 'left';
      appendFormattedCellContent(th, this.table.headers[c] || '');
      headTr.appendChild(th);
    }
    thead.appendChild(headTr);
    tableEl.appendChild(thead);

    if (this.table.rows.length > 0) {
      const tbody = document.createElement('tbody');
      this.table.rows.forEach((rowCells, rIdx) => {
        const tr = document.createElement('tr');
        const targetPos = this.table.rowLineFroms[rIdx] ?? this.table.headerLineFrom;
        tr.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          view.dispatch({
            selection: { anchor: targetPos },
            effects: EditorView.scrollIntoView(targetPos, { y: 'nearest' })
          });
          view.focus();
        });
        for (let c = 0; c < colCount; c++) {
          const td = document.createElement('td');
          td.style.textAlign = this.table.alignments[c] || 'left';
          appendFormattedCellContent(td, rowCells[c] || '');
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      });
      tableEl.appendChild(tbody);
    }

    wrap.appendChild(tableEl);
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

function buildTableDecorations(state: EditorState): DecorationSet {
  const doc = state.doc;
  const totalLines = doc.lines;
  const decos: Range<Decoration>[] = [];
  let inFence = false;

  const selectionOverlapsRange = (from: number, to: number) => {
    for (const range of state.selection.ranges) {
      if (range.from <= to && range.to >= from) return true;
    }
    return false;
  };

  let ln = 1;
  while (ln <= totalLines) {
    const line = doc.line(ln);
    if (/^\s*```/.test(line.text)) {
      inFence = !inFence;
      ln++;
      continue;
    }
    if (inFence) {
      ln++;
      continue;
    }

    if (ln + 1 <= totalLines && line.text.includes('|')) {
      const nextLine = doc.line(ln + 1);
      const alignments = isTableDelimiterLine(nextLine.text);
      if (alignments) {
        const headers = splitTableCells(line.text);
        if (headers.length >= 1 && (headers.length === alignments.length || line.text.trim().startsWith('|'))) {
          const rows: string[][] = [];
          const rowLineFroms: number[] = [];
          let endLine = nextLine;
          let scan = ln + 2;
          while (scan <= totalLines) {
            const rowLine = doc.line(scan);
            if (!rowLine.text.trim() || !rowLine.text.includes('|') || /^\s*```/.test(rowLine.text)) {
              break;
            }
            rows.push(splitTableCells(rowLine.text));
            rowLineFroms.push(rowLine.from);
            endLine = rowLine;
            scan++;
          }

          const from = line.from;
          const to = endLine.to;
          if (!selectionOverlapsRange(from, to)) {
            const rawText = doc.sliceString(from, to);
            decos.push(
              Decoration.replace({
                widget: new TableWidget({
                  from,
                  to,
                  rawText,
                  headers,
                  alignments,
                  rows,
                  headerLineFrom: line.from,
                  rowLineFroms
                }),
                block: true
              }).range(from, to)
            );
          }

          ln = scan;
          continue;
        }
      }
    }

    ln++;
  }

  return Decoration.set(decos, true);
}

export const markdownTableField = StateField.define<DecorationSet>({
  create(state) {
    return buildTableDecorations(state);
  },
  update(decorations, tr) {
    if (tr.docChanged || tr.selection) {
      return buildTableDecorations(tr.state);
    }
    return decorations;
  },
  provide: (f) => EditorView.decorations.from(f)
});
