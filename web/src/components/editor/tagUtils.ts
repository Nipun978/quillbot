export interface InlineTagMatch {
  raw: string;
  start: number;
  end: number;
  kind: 'entity' | 'file' | 'heading' | 'line';
  displayLabel: string;
  filePath?: string;
  line?: number;
}

function getFileBaseName(p: string): string {
  const clean = p.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/**
 * Matches inline Obsidian-style @ and # tags on a single line of text:
 * - @Varun, @[Young Man (Protagonist)]
 * - @story-bible/characters.md#12, @story-bible/characters.md/Varun#12
 * - @[story-bible/characters.md/Young Man (Protagonist)#12]
 * - Standalone same-file line reference: #12
 * Skips email addresses (foo@bar.com) and inline backtick spans.
 */
export function matchInlineTagsInLine(text: string): InlineTagMatch[] {
  if (!text || (!text.includes('@') && !text.includes('#'))) return [];

  const codeRanges: Array<[number, number]> = [];
  const codeRe = /`[^`\n]+`/g;
  let cm: RegExpExecArray | null;
  while ((cm = codeRe.exec(text)) !== null) {
    codeRanges.push([cm.index, cm.index + cm[0].length]);
  }

  const occupied: Array<[number, number]> = [];
  const overlaps = (s: number, e: number) =>
    codeRanges.some(([a, b]) => s < b && e > a) || occupied.some(([a, b]) => s < b && e > a);

  const out: InlineTagMatch[] = [];

  const parsePayload = (payload: string): Omit<InlineTagMatch, 'raw' | 'start' | 'end'> => {
    const trimmed = payload.trim();
    let main = trimmed;
    let line: number | undefined;
    const lm = trimmed.match(/#(\d{1,5})$/);
    if (lm) {
      line = parseInt(lm[1], 10);
      main = trimmed.slice(0, lm.index).trim();
    }
    const fm = main.match(/^([A-Za-z0-9_.\-/\\]+\.(?:md|txt))(?:\/(.+))?$/i);
    if (fm) {
      const fp = fm[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const heading = fm[2]?.trim() || '';
      if (line) {
        return {
          kind: 'line',
          filePath: fp,
          line,
          displayLabel: heading ? `${heading}:${line}` : `${getFileBaseName(fp)}:${line}`
        };
      }
      if (heading) {
        return { kind: 'heading', filePath: fp, displayLabel: heading };
      }
      return { kind: 'file', filePath: fp, displayLabel: getFileBaseName(fp) };
    }
    return {
      kind: 'entity',
      line,
      displayLabel: line ? `${main}:${line}` : main
    };
  };

  // 1. Bracketed tags: @[Young Man (Protagonist)] or @[file.md/Heading#12]
  const bracketRe = /(?<![A-Za-z0-9._%+-])@\[([^\]\n]+)\](?:#(\d{1,5}))?/g;
  let m: RegExpExecArray | null;
  while ((m = bracketRe.exec(text)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    occupied.push([start, end]);
    const payload = m[2] ? `${m[1]}#${m[2]}` : m[1];
    out.push({ raw: m[0], start, end, ...parsePayload(payload) });
  }

  // 2. Unbracketed file/heading/line refs: @story-bible/characters.md#12
  const fileRefRe = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_.\-/\\]+\.(?:md|txt)(?:\/[^\s#,;.)\]!?"']+)?(?:#(\d{1,5}))?)/gi;
  while ((m = fileRefRe.exec(text)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    occupied.push([start, end]);
    out.push({ raw: m[0], start, end, ...parsePayload(m[1]) });
  }

  // 3. Single-word entity tags: @Varun or @Varun#12 (ignoring email domains, full Unicode letters)
  const wordRe = /(?<![A-Za-z0-9._%+-])@([\p{L}\p{N}_-]+)(?:#(\d{1,5}))?(?![A-Za-z0-9_-]*\.[A-Za-z]{2,})/gu;
  while ((m = wordRe.exec(text)) !== null) {
    if (/^\d+$/.test(m[1])) continue;
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    occupied.push([start, end]);
    const line = m[2] ? parseInt(m[2], 10) : undefined;
    out.push({
      raw: m[0],
      start,
      end,
      kind: 'entity',
      line,
      displayLabel: line ? `${m[1]}:${line}` : m[1]
    });
  }

  // 4. Standalone same-file line refs: #12
  const lineRe = /(?<![A-Za-z0-9/_&#\-:])#(\d{1,5})(?![0-9A-Fa-f])/g;
  while ((m = lineRe.exec(text)) !== null) {
    const ln = parseInt(m[1], 10);
    if (!Number.isInteger(ln) || ln < 1) continue;
    const start = m.index;
    const end = m.index + m[0].length;
    if (overlaps(start, end)) continue;
    occupied.push([start, end]);
    out.push({
      raw: m[0],
      start,
      end,
      kind: 'line',
      line: ln,
      displayLabel: `L${ln}`
    });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

export function isManuscriptChapterPath(filePath = ''): boolean {
  const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  return /^project\/chapter-\d+\/chapter\.md$/i.test(norm);
}

export function isTagKnown(tag: InlineTagMatch, knownTagKeys?: ReadonlySet<string>): boolean {
  if (!knownTagKeys || knownTagKeys.size === 0) return true;
  if (tag.kind === 'line' && !tag.filePath) return true;
  if (tag.filePath) {
    const fp = tag.filePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (knownTagKeys.has(fp)) return true;
    const base = getFileBaseName(fp);
    return knownTagKeys.has(base);
  }
  const key = tag.displayLabel.replace(/:\d+$/, '').toLowerCase().trim();
  if (knownTagKeys.has(key)) return true;
  const baseKey = key.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return Boolean(baseKey && knownTagKeys.has(baseKey));
}
