import fs from 'node:fs/promises';
import path from 'node:path';
import { parseBibleSections } from './biblePatcher.js';

const KIND_PREFIX = {
  characters: 'char',
  character: 'char',
  locations: 'loc',
  location: 'loc',
  plot: 'plot',
  lore: 'lore',
  world: 'lore',
  custom: 'doc'
};

const KIND_TYPE_LABEL = {
  characters: 'character',
  character: 'character',
  locations: 'location',
  location: 'location',
  plot: 'plot',
  lore: 'lore',
  world: 'lore',
  custom: 'lore'
};

function slugify(value = '') {
  return String(value || '')
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[*_`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'entry';
}

export function normalizeLookupKey(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/^@\[?/, '')
    .replace(/\]$/, '')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeEntityId(kind = 'custom', name = '') {
  const prefix = KIND_PREFIX[String(kind || '').toLowerCase()] || 'doc';
  return `${prefix}-${slugify(name)}`;
}

// Keep alias export during transition so nothing relying on id shape breaks
export const makeOkfId = makeEntityId;

export function inferKindFromFilePath(filePath = '') {
  const lower = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  if (lower.endsWith('/characters.md') || lower === 'characters.md' || lower.endsWith('/characters.txt')) return 'characters';
  if (lower.endsWith('/locations.md') || lower === 'locations.md' || lower.endsWith('/locations.txt')) return 'locations';
  if (lower.includes('plot-overview') || lower.includes('/plot')) return 'plot';
  if (lower.includes('world-and-lore') || lower.includes('lore') || lower.includes('world')) return 'lore';
  return 'custom';
}

function normalizeNodeKind(rawType = '', filePath = '') {
  const lower = String(rawType || '').toLowerCase().trim();
  if (lower === 'character' || lower === 'characters') return 'characters';
  if (lower === 'location' || lower === 'locations') return 'locations';
  if (lower === 'plot' || lower === 'arc' || lower === 'event') return 'plot';
  if (lower === 'lore' || lower === 'world' || lower === 'faction' || lower === 'system') return 'lore';
  return inferKindFromFilePath(filePath);
}

/**
 * Formats an entity name as a clean Obsidian-style inline @tag:
 * - Single clean word -> @Varun
 * - Multi-word or punctuation/parentheses -> @[Young Man (Protagonist)]
 */
export function formatEntityTag(name = '', line = null) {
  const clean = String(name || '').trim().replace(/^@\[?/, '').replace(/\]$/, '');
  if (!clean) return '';
  const suffix = Number.isInteger(line) && line > 0 ? `#${line}` : '';
  if (/^[\p{L}\p{N}_-]+$/u.test(clean)) {
    return `@${clean}${suffix}`;
  }
  return `@[${clean}]${suffix}`;
}

export function formatFileTag(filePath = '', heading = '', line = null) {
  const cleanPath = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleanPath) return '';
  const cleanHeading = String(heading || '').trim();
  const suffix = Number.isInteger(line) && line > 0 ? `#${line}` : '';
  const combined = cleanHeading ? `${cleanPath}/${cleanHeading}${suffix}` : `${cleanPath}${suffix}`;
  if (/\s|[()]/.test(combined)) {
    return `@[${combined}]`;
  }
  return `@${combined}`;
}

function parseRefPayload(payload = '') {
  const raw = String(payload || '').trim();
  let main = raw;
  let line = null;
  const lineMatch = raw.match(/#(\d{1,5})$/);
  if (lineMatch) {
    line = parseInt(lineMatch[1], 10);
    main = raw.slice(0, lineMatch.index).trim();
  }
  const fileExtMatch = main.match(/^([A-Za-z0-9_.\-/\\]+\.(?:md|txt))(?:\/(.+))?$/i);
  if (fileExtMatch) {
    const filePath = fileExtMatch[1].replace(/\\/g, '/').replace(/^\.\//, '');
    const heading = fileExtMatch[2] ? fileExtMatch[2].trim() : '';
    return {
      kind: line ? 'line' : (heading ? 'heading' : 'file'),
      filePath,
      heading,
      line,
      target: heading || filePath
    };
  }
  return {
    kind: 'entity',
    filePath: '',
    heading: '',
    line,
    target: main
  };
}

/**
 * Returns [start, end) ranges of fenced code blocks and inline backtick spans
 * so we never treat code literals or regex examples as clickable @/# tags.
 */
function findCodeRanges(text = '') {
  const ranges = [];
  const src = String(text || '');
  const fenceRe = /```[\s\S]*?```/g;
  let m;
  while ((m = fenceRe.exec(src)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  const inlineRe = /`[^`\n]+`/g;
  while ((m = inlineRe.exec(src)) !== null) {
    const insideFence = ranges.some(([s, e]) => m.index >= s && m.index < e);
    if (!insideFence) ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function overlapsRange(start, end, ranges) {
  return ranges.some(([s, e]) => start < e && end > s);
}

/**
 * Extracts all inline Obsidian-style @ and # tags from markdown text:
 * - @Varun, @[Young Man (Protagonist)]
 * - @story-bible/characters.md, @story-bible/characters.md#12, @story-bible/characters.md/Varun#12
 * - @[story-bible/characters.md/Young Man (Protagonist)#12]
 * - Standalone same-file line reference: #12
 * Skips email addresses (foo@bar.com) and code spans.
 */
export function extractInlineTags(text = '', { includeStandaloneLines = true, skipCode = true } = {}) {
  const src = String(text || '');
  if (!src || (!src.includes('@') && !(includeStandaloneLines && src.includes('#')))) {
    return [];
  }

  const codeRanges = skipCode ? findCodeRanges(src) : [];
  const tags = [];
  const covered = [];

  const pushTag = (start, end, raw, parsed) => {
    if (overlapsRange(start, end, codeRanges)) return;
    if (overlapsRange(start, end, covered)) return;
    covered.push([start, end]);
    const displayLabel = parsed.kind === 'line'
      ? (parsed.heading
          ? `${parsed.heading}:${parsed.line}`
          : (parsed.filePath ? `${path.posix.basename(parsed.filePath)}:${parsed.line}` : `L${parsed.line}`))
      : parsed.kind === 'heading'
        ? parsed.heading
        : parsed.kind === 'file'
          ? path.posix.basename(parsed.filePath)
          : parsed.target;
    tags.push({
      raw,
      start,
      end,
      ...parsed,
      displayLabel
    });
  };

  // 1. Bracketed tags: @[Young Man (Protagonist)] or @[story-bible/characters.md/Young Man#12]
  const bracketRe = /(?<![A-Za-z0-9._%+-])@\[([^\]\n]+)\](?:#(\d{1,5}))?/g;
  let m;
  while ((m = bracketRe.exec(src)) !== null) {
    const inner = m[1].trim();
    if (!inner) continue;
    const payload = m[2] ? `${inner}#${m[2]}` : inner;
    pushTag(m.index, m.index + m[0].length, m[0], parseRefPayload(payload));
  }

  // 2. Unbracketed file/heading/line refs: @story-bible/characters.md#12 or @plan.md/Beat1
  const fileRefRe = /(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_.\-/\\]+\.(?:md|txt)(?:\/[^\s#,;.)\]!?"']+(?:\s+(?=[A-Z])[^\s#,;.)\]!?"']+)?)?(?:#(\d{1,5}))?)/gi;
  while ((m = fileRefRe.exec(src)) !== null) {
    const payload = m[1].trim();
    if (!payload) continue;
    pushTag(m.index, m.index + m[0].length, m[0], parseRefPayload(payload));
  }

  // 3. Single-word entity tags: @Varun or @Varun#12 (skipping email domains like @gmail.com)
  const wordTagRe = /(?<![A-Za-z0-9._%+-])@([\p{L}\p{N}_-]+)(?:#(\d{1,5}))?(?![A-Za-z0-9_-]*\.[A-Za-z]{2,})/gu;
  while ((m = wordTagRe.exec(src)) !== null) {
    const target = m[1].trim();
    if (!target || /^\d+$/.test(target)) continue;
    const line = m[2] ? parseInt(m[2], 10) : null;
    pushTag(m.index, m.index + m[0].length, m[0], {
      kind: 'entity',
      filePath: '',
      heading: '',
      line,
      target
    });
  }

  // 4. Standalone same-file line refs: #12
  if (includeStandaloneLines) {
    const lineOnlyRe = /(?<![A-Za-z0-9/_&#\-:])#(\d{1,5})(?![0-9A-Fa-f])/g;
    while ((m = lineOnlyRe.exec(src)) !== null) {
      const lineNum = parseInt(m[1], 10);
      if (!Number.isInteger(lineNum) || lineNum < 1) continue;
      pushTag(m.index, m.index + m[0].length, m[0], {
        kind: 'line',
        filePath: '',
        heading: '',
        line: lineNum,
        target: `#${lineNum}`
      });
    }
  }

  tags.sort((a, b) => a.start - b.start);
  return tags;
}

/**
 * Legacy helper retained strictly for opt-in conversion of old [[Target|relation]] links
 * and safe delete ripple cleanup of unmigrated files.
 */
export function extractLegacyWikiLinks(text = '') {
  const src = String(text || '');
  const out = [];
  const regex = /\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g;
  let m;
  while ((m = regex.exec(src)) !== null) {
    const target = String(m[1] || '').trim();
    const relation = String(m[2] || '').trim() || 'related to';
    if (!target) continue;
    out.push({
      raw: m[0],
      target,
      relation,
      explicitRelation: Boolean(m[2] && String(m[2]).trim())
    });
  }
  return out;
}

/**
 * Legacy helper retained strictly for opt-in migration of old "- **OKF:**" lines.
 */
export function parseLegacyOkfMetaLine(block = '') {
  const src = String(block || '');
  const lineMatch = src.match(/^\s*(?:[-*]\s*)?\*\*OKF:\*\*\s*(.+)$/im);
  if (!lineMatch) {
    return { hasOkfMeta: false, id: '', type: '', status: '', aliases: [], tags: [] };
  }
  const fields = {};
  for (const rawPart of lineMatch[1].trim().split('|')) {
    const cleaned = rawPart.trim().replace(/^`+|`+$/g, '').trim();
    const kv = cleaned.match(/^([a-zA-Z_-]+)\s*:\s*(.*)$/);
    if (kv) fields[kv[1].toLowerCase()] = kv[2].trim();
  }
  const splitList = (val = '') =>
    String(val || '')
      .replace(/^\[|\]$/g, '')
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter((s) => s && !/^none$/i.test(s) && !/^n\/a$/i.test(s));

  return {
    hasOkfMeta: true,
    id: fields.id || '',
    type: fields.type || '',
    status: fields.status || 'active',
    aliases: splitList(fields.aliases),
    tags: splitList(fields.tags)
  };
}

/**
 * Checks whether a Story Bible file still contains legacy OKF / wiki-link boilerplate.
 */
export function hasLegacyOkfBoilerplate(text = '') {
  const src = String(text || '');
  return /^\s*(?:[-*]\s*)?\*\*OKF:\*\*/im.test(src)
    || /^\s*(?:[-*]\s*)?\*\*Links:\*\*/im.test(src)
    || /\[\[[^\]\n]+\]\]/.test(src);
}

/**
 * Strips inline @tag, #line, and legacy [[Target|relation]] syntax to plain readable text.
 */
export function stripInlineTagSyntax(text = '') {
  let out = String(text || '');
  out = out.replace(/\[\[([^\]|\n]+)(?:\|[^\]]*)?\]\]/g, (_, target) => String(target || '').trim());
  const tags = extractInlineTags(out, { includeStandaloneLines: false, skipCode: false });
  if (tags.length === 0) return out;
  for (let i = tags.length - 1; i >= 0; i--) {
    const t = tags[i];
    const replacement = t.kind === 'entity'
      ? t.target
      : t.kind === 'heading'
        ? t.heading
        : t.kind === 'line'
          ? (t.heading || (t.filePath ? `${path.posix.basename(t.filePath)}:${t.line}` : `line ${t.line}`))
          : path.posix.basename(t.filePath);
    out = `${out.slice(0, t.start)}${replacement}${out.slice(t.end)}`;
  }
  return out;
}

export function stripLegacyBoilerplateLines(text = '') {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      if (/^(?:[-*]\s*)?\*\*OKF:\*\*/i.test(t)) return false;
      if (/^(?:[-*]\s*)?\*\*Links:\*\*/i.test(t)) return false;
      if (/^\s*[-*]\s*\[\[[^\]\n]+\]\]\s*$/.test(line)) return false;
      return true;
    })
    .join('\n');
}

function countWords(text = '') {
  return stripInlineTagSyntax(text).trim().split(/\s+/).filter(Boolean).length;
}

function extractCompactSummary(rawBlock = '') {
  const lines = stripLegacyBoilerplateLines(rawBlock)
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.replace(/^\s*[-*]\s+/, '').replace(/\*\*([^*]+)\*\*/g, '$1').trim())
    .filter((l) => l && !/^not specified by author\.?$/i.test(l));
  return lines.slice(0, 2).join(' · ').slice(0, 240);
}

function escapeRegExp(s = '') {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanRelationPhrase(raw = '', fallback = 'related to') {
  let s = String(raw || '')
    .replace(/^\s*(?:[-*]\s+)?\*\*[^*]+:\*\*\s*/i, '')
    .replace(/^\s*[-*]\s+/, '')
    .replace(/[*_`]/g, '')
    .replace(/^[,;:.\-–—\s]+|[,;:.\-–—\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;
  // Strip leading pronoun/conjunction fillers
  s = s.replace(/^(?:and|but|while|who|which|that|he|she|they|it|also|then|later|currently)\s+/i, '').trim();
  // Trim trailing prepositional fluff only if phrase is too long
  if (s.length > 44) {
    s = s.slice(0, 44).replace(/\s+\S*$/, '').trim();
  }
  if (!s || s.length < 2) return fallback;
  return s.toLowerCase();
}

/**
 * Builds a deterministic resolver index across Story Bible files (and optional extra project files).
 */
export function buildEntityTagIndex(files = []) {
  const nodes = [];
  const usedIds = new Set();
  const filesByPath = new Map();

  const GENERIC_PAREN_ALIASES = new Set([
    'protagonist', 'antagonist', 'narrator', 'character', 'hero', 'villain',
    'lead', 'main', 'minor', 'major', 'supporting', 'secondary', 'side',
    'primary', 'companion', 'mentor', 'rival', 'location', 'setting', 'place'
  ]);

  for (const file of files) {
    const filePath = String(file?.filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const content = String(file?.content || '');
    if (!filePath) continue;

    const lines = content.split(/\r?\n/);
    const sections = parseBibleSections(content);
    filesByPath.set(filePath.toLowerCase(), {
      filePath,
      lineCount: lines.length,
      lines,
      headings: sections.map((s) => ({
        heading: s.heading,
        level: s.level,
        startLine: s.startLine,
        endLine: s.endLine,
        rawBlock: s.rawBlock
      }))
    });

    if (!filePath.toLowerCase().startsWith('story-bible/') || !content.trim()) continue;
    const chosen = sections.filter((s) => s.level === 2);
    const effectiveSections = chosen.length > 0 ? chosen : sections.filter((s) => s.level === 3);

    for (const sec of effectiveSections) {
      const lowerHeading = sec.heading.toLowerCase().trim();
      if (/^(notes|overview|summary|minor|major|supporting|settings|places|characters|locations|links)$/i.test(lowerHeading)) {
        continue;
      }

      const legacyMeta = parseLegacyOkfMetaLine(sec.rawBlock);
      const kind = normalizeNodeKind(legacyMeta.type, filePath);
      const baseId = legacyMeta.id || makeEntityId(kind, sec.heading);
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id.toLowerCase())) {
        id = `${baseId}-${suffix++}`;
      }
      usedIds.add(id.toLowerCase());

      const parenMatch = sec.heading.match(/\(([^)]+)\)/);
      const rawParen = parenMatch ? parenMatch[1].trim() : '';
      const implicitAliases = rawParen && rawParen.length >= 4 && !GENERIC_PAREN_ALIASES.has(rawParen.toLowerCase())
        ? [rawParen]
        : [];
      const allAliases = Array.from(new Set([...(legacyMeta.aliases || []), ...implicitAliases].filter(Boolean)));
      const inlineTags = extractInlineTags(sec.rawBlock, { includeStandaloneLines: true });
      const legacyLinks = extractLegacyWikiLinks(sec.rawBlock);

      nodes.push({
        id,
        okfId: id, // legacy field retained for UI backward-compat where read
        kind,
        type: legacyMeta.type || KIND_TYPE_LABEL[kind] || 'lore',
        name: sec.heading,
        tag: formatEntityTag(sec.heading),
        filePath,
        startLine: sec.startLine,
        endLine: sec.endLine,
        status: legacyMeta.status || 'active',
        aliases: allAliases,
        tags: legacyMeta.tags || [],
        hasTags: inlineTags.length > 0,
        hasLegacyBoilerplate: hasLegacyOkfBoilerplate(sec.rawBlock),
        hasOkfMeta: legacyMeta.hasOkfMeta,
        wordCount: countWords(stripLegacyBoilerplateLines(sec.rawBlock)),
        summary: extractCompactSummary(sec.rawBlock),
        headingLevel: sec.level,
        _rawBlock: sec.rawBlock,
        _inlineTags: inlineTags,
        _legacyLinks: legacyLinks
      });
    }
  }

  const byId = new Map();
  const byExactName = new Map();
  const byBaseName = new Map();
  const bySlug = new Map();
  const byAlias = new Map();

  for (const node of nodes) {
    byId.set(node.id.toLowerCase(), node);
    byExactName.set(node.name.toLowerCase().trim(), node);
    bySlug.set(slugify(node.name), node);
    const base = normalizeLookupKey(node.name);
    if (base && !byBaseName.has(base)) byBaseName.set(base, node);
    for (const alias of node.aliases || []) {
      const aLower = String(alias || '').toLowerCase().trim();
      if (aLower && !byAlias.has(aLower)) byAlias.set(aLower, node);
      const aBase = normalizeLookupKey(alias);
      if (aBase && !byAlias.has(aBase)) byAlias.set(aBase, node);
      if (aBase && !bySlug.has(slugify(aBase))) bySlug.set(slugify(aBase), node);
    }
  }

  function resolveEntity(rawTarget = '') {
    const clean = String(rawTarget || '').trim().replace(/^@\[?/, '').replace(/\]$/, '');
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const base = normalizeLookupKey(clean);
    const sl = slugify(clean);
    return (
      byExactName.get(lower) ||
      byId.get(lower) ||
      byBaseName.get(base) ||
      bySlug.get(sl) ||
      byAlias.get(lower) ||
      byAlias.get(base) ||
      null
    );
  }

  function resolveTag(rawTag = '', { currentFilePath = '' } = {}) {
    const raw = String(rawTag || '').trim();
    if (!raw) return { kind: 'missing', raw, exists: false };
    const parsedTags = extractInlineTags(raw, { includeStandaloneLines: true, skipCode: false });
    const t = parsedTags[0] || parseRefPayload(raw.replace(/^@\[?/, '').replace(/\]$/, ''));

    // Standalone #line inside current file
    if (t.kind === 'line' && !t.filePath) {
      const normCurrent = String(currentFilePath || '').replace(/\\/g, '/').toLowerCase();
      const fileRec = filesByPath.get(normCurrent);
      if (fileRec) {
        const clamped = Math.max(1, Math.min(t.line, Math.max(1, fileRec.lineCount)));
        return {
          kind: 'line',
          raw,
          filePath: fileRec.filePath,
          line: clamped,
          exists: t.line >= 1 && t.line <= fileRec.lineCount
        };
      }
      return { kind: 'line', raw, filePath: currentFilePath, line: t.line, exists: Boolean(currentFilePath) };
    }

    // Explicit file / heading / line reference
    if (t.filePath) {
      const normPath = t.filePath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      let fileRec = filesByPath.get(normPath);
      if (!fileRec) {
        // Allow short filename match like @characters.md
        const suffix = `/${normPath}`;
        for (const [k, rec] of filesByPath.entries()) {
          if (k.endsWith(suffix)) {
            fileRec = rec;
            break;
          }
        }
      }
      if (!fileRec) {
        return { kind: 'missing', raw, filePath: t.filePath, heading: t.heading, line: t.line, exists: false };
      }
      if (t.heading) {
        const hLower = t.heading.toLowerCase();
        const hBase = normalizeLookupKey(t.heading);
        const partialHits = fileRec.headings.filter((h) => h.heading.toLowerCase().includes(hLower));
        const hRec = fileRec.headings.find((h) => h.heading.toLowerCase() === hLower)
          || fileRec.headings.find((h) => normalizeLookupKey(h.heading) === hBase)
          || (partialHits.length === 1 ? partialHits[0] : null);
        if (hRec) {
          const line = t.line || hRec.startLine;
          return {
            kind: t.line ? 'line' : 'heading',
            raw,
            targetKind: inferKindFromFilePath(fileRec.filePath),
            name: hRec.heading,
            heading: hRec.heading,
            filePath: fileRec.filePath,
            line,
            endLine: hRec.endLine,
            exists: true
          };
        }
      }
      return {
        kind: t.line ? 'line' : 'file',
        raw,
        targetKind: inferKindFromFilePath(fileRec.filePath),
        filePath: fileRec.filePath,
        line: t.line || 1,
        exists: true
      };
    }

    // Entity lookup (@Varun, @[Young Man (Protagonist)])
    const node = resolveEntity(t.target);
    if (node) {
      return {
        kind: 'bible_entry',
        raw,
        targetKind: node.kind === 'characters' || node.kind === 'locations' ? node.kind : undefined,
        name: node.name,
        heading: node.name,
        filePath: node.filePath,
        line: t.line || node.startLine,
        endLine: node.endLine,
        exists: true
      };
    }

    return { kind: 'missing', raw, name: t.target, exists: false };
  }

  return { nodes, filesByPath, resolveEntity, resolveTag };
}

/**
 * Extracts typed directed edges from natural prose & bullet lines containing inline @tags:
 * - "@Varun is mother of @Mira" -> Varun -> Mira ("is mother of")
 * - Under "## Young Man": "Forms a nightly friendship with @[Elderly Passenger]" -> Young Man -> Elderly Passenger ("nightly friendship with")
 */
export function extractInlineRelationsFromBlock(sourceNode, resolveEntity) {
  const results = [];
  const body = stripLegacyBoilerplateLines(sourceNode?._rawBlock || '')
    .split(/\r?\n/)
    .slice(1) // drop heading line
    .join('\n');
  if (!body.trim()) return results;

  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Extract optional bold field label (e.g. "Relationships")
    const labelMatch = trimmed.match(/^(?:[-*]\s+)?\*\*([^*:]+):?\*\*:?\s*/);
    const fieldLabel = labelMatch ? labelMatch[1].trim() : '';
    const isRelationshipField = /relationship|allies|family|bond|connect/i.test(fieldLabel);
    const contentLine = labelMatch ? trimmed.slice(labelMatch[0].length) : trimmed.replace(/^[-*]\s+/, '');

    // Split on semicolons and sentence boundaries while preserving offsets
    const clauses = contentLine.split(/\s*;\s*|\.(?:\s+|$)/).map((c) => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      const tags = extractInlineTags(clause, { includeStandaloneLines: false });
      const resolvedTags = tags
        .map((t) => {
          const target = t.kind === 'entity'
            ? resolveEntity(t.target)
            : (t.heading ? resolveEntity(t.heading) : null);
          return target ? { ...t, node: target } : null;
        })
        .filter(Boolean);

      if (resolvedTags.length === 0) continue;

      // Pattern A: Two or more tags in the same clause -> "@A <relation verb> @B"
      let emittedTriple = false;
      for (let i = 0; i < resolvedTags.length - 1; i++) {
        const left = resolvedTags[i];
        const right = resolvedTags[i + 1];
        if (left.node.id === right.node.id) continue;
        const between = clause.slice(left.end, right.start).trim();
        // Skip plain comma/conjunction lists like "@A, @B" or "@A and @B"
        if (!between || /^[,&/]+$/.test(between) || /^(?:and|or|with)$/i.test(between)) {
          continue;
        }
        const rel = cleanRelationPhrase(between, isRelationshipField ? 'connected to' : 'related to');
        results.push({
          source: left.node.id,
          target: right.node.id,
          relation: rel,
          sourceKind: 'explicit',
          priority: isRelationshipField ? 3 : 2,
          rawLink: clause.slice(left.start, right.end)
        });
        emittedTriple = true;
      }

      // Pattern B: Owning section heading -> single/listed @targets in clause
      if (!emittedTriple) {
        for (let ri = 0; ri < resolvedTags.length; ri++) {
          const rt = resolvedTags[ri];
          if (rt.node.id === sourceNode.id) continue;
          const prevEnd = ri > 0 ? resolvedTags[ri - 1].end : 0;
          const segmentBefore = clause.slice(prevEnd, rt.start).trim()
            .replace(/^(?:,|&|and|or)\s+/i, '')
            .trim();
          const rawBefore = ri === 0
            ? segmentBefore
            : (segmentBefore && !/^(?:,|&|and|or|with)$/i.test(segmentBefore)
                ? segmentBefore
                : stripInlineTagSyntax(clause.slice(0, resolvedTags[0].start).trim()));
          const beforeClean = rawBefore
            .replace(/^(?:forms|has|shares|develops|learns|keeps|works|lives|travels|serves|protects)\s+(?:a|an|the)?\s*/i, '')
            .trim();
          const relCandidate = beforeClean && !/^[,&/]+$/.test(beforeClean)
            ? beforeClean
            : (fieldLabel ? fieldLabel : 'related to');
          const rel = cleanRelationPhrase(relCandidate, isRelationshipField ? 'connected to' : 'related to');
          results.push({
            source: sourceNode.id,
            target: rt.node.id,
            relation: rel,
            sourceKind: 'explicit',
            priority: isRelationshipField ? 3 : 1,
            rawLink: rt.raw
          });
        }
      }
    }
  }

  return results;
}

/**
 * Deterministically builds the Story Bible Knowledge Graph powered by inline @tags
 * and extracted natural-language relationship phrases (with graceful fallback for
 * legacy [[...]] files and untagged plain-text mentions).
 */
export function buildStoryBibleGraph(files = []) {
  const index = buildEntityTagIndex(files);
  const { nodes, resolveEntity } = index;

  const edges = [];
  const unresolvedLinks = [];
  const bestEdgeByPair = new Map();

  const recordEdge = (edge) => {
    const key = `${edge.source}=>${edge.target}`;
    const existing = bestEdgeByPair.get(key);
    if (!existing || (edge.priority || 0) > (existing.priority || 0)) {
      bestEdgeByPair.set(key, edge);
    }
  };

  // Pass 1: Inline @tag relationships (preferred canonical source)
  for (const node of nodes) {
    // Report unresolved inline entity tags inside this entry
    for (const t of node._inlineTags || []) {
      if (t.kind === 'entity') {
        const resolved = resolveEntity(t.target);
        if (!resolved) {
          unresolvedLinks.push({
            sourceId: node.id,
            sourceName: node.name,
            filePath: node.filePath,
            rawTarget: t.raw,
            relation: 'tag'
          });
        }
      } else if (t.kind === 'file' || t.kind === 'heading' || t.kind === 'line') {
        const r = index.resolveTag(t.raw, { currentFilePath: node.filePath });
        if (!r.exists) {
          unresolvedLinks.push({
            sourceId: node.id,
            sourceName: node.name,
            filePath: node.filePath,
            rawTarget: t.raw,
            relation: t.kind
          });
        }
      }
    }

    const inlineEdges = extractInlineRelationsFromBlock(node, resolveEntity);
    for (const e of inlineEdges) {
      recordEdge(e);
    }

    // Legacy [[Target|relation]] compatibility for unmigrated files only
    for (const link of node._legacyLinks || []) {
      const target = resolveEntity(link.target);
      if (!target) {
        unresolvedLinks.push({
          sourceId: node.id,
          sourceName: node.name,
          filePath: node.filePath,
          rawTarget: link.target,
          relation: link.relation
        });
        continue;
      }
      if (target.id === node.id) continue;
      recordEdge({
        source: node.id,
        target: target.id,
        relation: link.relation,
        sourceKind: 'explicit',
        priority: 1,
        rawLink: link.raw
      });
    }
  }

  for (const edge of bestEdgeByPair.values()) {
    const { priority: _p, ...publicEdge } = edge;
    edges.push({
      id: `e-exp-${edges.length + 1}`,
      ...publicEdge
    });
  }

  const pairSet = new Set(edges.flatMap((e) => [`${e.source}=>${e.target}`, `${e.target}=>${e.source}`]));

  // Pass 2: Inferred fallback edges for plain-text mentions in unmigrated sections
  for (const source of nodes) {
    const bodyPlain = stripInlineTagSyntax(stripLegacyBoilerplateLines(source._rawBlock)).replace(/^#{1,4}\s+[^\n]*\n?/, '');
    for (const target of nodes) {
      if (target.id === source.id) continue;
      if (pairSet.has(`${source.id}=>${target.id}`)) continue;

      const candidates = [target.name];
      const baseTarget = normalizeLookupKey(target.name);
      if (baseTarget && baseTarget.length >= 4 && !/^(the|old|new)\s/i.test(baseTarget)) {
        candidates.push(baseTarget);
      }

      const matched = candidates.some((cand) => {
        if (!cand || cand.length < 4) return false;
        const re = new RegExp(`\\b${escapeRegExp(cand)}\\b`, 'i');
        return re.test(bodyPlain);
      });

      if (matched) {
        pairSet.add(`${source.id}=>${target.id}`);
        edges.push({
          id: `e-inf-${edges.length + 1}`,
          source: source.id,
          target: target.id,
          relation: 'mentioned',
          sourceKind: 'inferred',
          rawLink: ''
        });
      }
    }
  }

  const publicNodes = nodes.map(({ _rawBlock, _inlineTags, _legacyLinks, ...rest }) => rest);
  const legacyCount = publicNodes.filter((n) => n.hasLegacyBoilerplate).length;
  const untaggedNodes = publicNodes.filter((n) => n.hasLegacyBoilerplate || !n.hasTags);
  const untaggedFiles = Array.from(new Set(untaggedNodes.map((n) => n.filePath)));

  return {
    nodes: publicNodes,
    edges,
    unresolvedLinks,
    stats: {
      nodeCount: publicNodes.length,
      edgeCount: edges.length,
      explicitEdgeCount: edges.filter((e) => e.sourceKind === 'explicit').length,
      inferredEdgeCount: edges.filter((e) => e.sourceKind === 'inferred').length,
      unresolvedCount: unresolvedLinks.length,
      untaggedCount: untaggedNodes.length,
      legacyCount,
      untaggedFiles
    }
  };
}

/**
 * Formats a compact deterministic 1-hop <entity_knowledge_graph> XML context block
 * using natural inline @tags (zero OKF IDs or [[...]] syntax).
 */
export function buildOneHopKnowledgeGraphXml(graph, seedTexts = [], maxChars = 1800) {
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) return '';

  const seedBlob = (Array.isArray(seedTexts) ? seedTexts : [seedTexts]).filter(Boolean).join('\n').toLowerCase();
  let matchedNodes = [];

  if (seedBlob.trim()) {
    for (const n of graph.nodes) {
      const checks = [
        n.name.toLowerCase(),
        formatEntityTag(n.name).toLowerCase(),
        normalizeLookupKey(n.name),
        ...(n.aliases || []).map((a) => a.toLowerCase())
      ].filter((s) => s && s.length >= 3);
      if (checks.some((c) => seedBlob.includes(c))) {
        matchedNodes.push(n);
      }
    }
  }

  if (matchedNodes.length === 0) {
    matchedNodes = graph.nodes.filter((n) => n.kind === 'characters' || n.kind === 'locations').slice(0, 8);
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const includedIds = new Set(matchedNodes.map((n) => n.id));
  for (const e of graph.edges || []) {
    if (includedIds.has(e.source) && nodeById.has(e.target)) includedIds.add(e.target);
    if (includedIds.has(e.target) && nodeById.has(e.source)) includedIds.add(e.source);
  }

  const lines = [];
  let used = 0;

  for (const id of includedIds) {
    const n = nodeById.get(id);
    if (!n) continue;
    const outEdges = (graph.edges || []).filter((e) => e.source === id);
    const relStr = outEdges
      .slice(0, 6)
      .map((e) => {
        const tgt = nodeById.get(e.target);
        return tgt ? `${e.relation} ${formatEntityTag(tgt.name)}` : '';
      })
      .filter(Boolean)
      .join('; ');
    const aliasPart = n.aliases?.length ? ` (aliases: ${n.aliases.join(', ')})` : '';
    const refPart = n.filePath ? ` [${n.filePath}#${n.startLine || 1}]` : '';
    const entry = `- ${formatEntityTag(n.name)}${aliasPart}${refPart}${relStr ? `: ${relStr}` : ''}`;
    if (used + entry.length + 1 > maxChars) break;
    lines.push(entry);
    used += entry.length + 1;
  }

  if (lines.length === 0) return '';
  return `<entity_knowledge_graph>\nCanonical Story Bible @tags & relationships (use @Name or @[Multi Word] inline in plan.md, summary.md, .condensed/, and story-bible/ — NEVER emit @tags in chapter.md narrative prose):\n${lines.join('\n')}\n</entity_knowledge_graph>`;
}

export function buildInlineRelationSentence(sourceName = '', relation = 'related to', targetName = '') {
  const srcTag = formatEntityTag(sourceName);
  const tgtTag = formatEntityTag(targetName);
  const rel = String(relation || 'related to').trim() || 'related to';
  return `${srcTag} ${rel} ${tgtTag}.`;
}

/**
 * Deterministic 0-token patch builder to add a natural inline @Source <relation> @Target bullet
 * inside a specific ## Entry section.
 */
export function buildLinkAddPatch(fileContent = '', { sourceHeading = '', targetName = '', relation = 'related to' } = {}) {
  const sections = parseBibleSections(fileContent);
  const srcKey = normalizeLookupKey(sourceHeading);
  const section = sections.find((s) => s.heading.toLowerCase().trim() === sourceHeading.toLowerCase().trim())
    || sections.find((s) => normalizeLookupKey(s.heading) === srcKey);

  if (!section) {
    throw new Error(`Section "${sourceHeading}" not found in file.`);
  }

  const relLine = `  - ${buildInlineRelationSentence(section.heading, relation, targetName)}`;
  const lines = section.rawBlock.split(/\r?\n/);
  const targetKey = normalizeLookupKey(targetName);

  // If an explicit sub-bullet already links source -> target, replace it cleanly
  const existingSubIdx = lines.findIndex((l) => {
    if (!/^\s+[-*]\s+/.test(l)) return false;
    const inlineTags = extractInlineTags(l, { includeStandaloneLines: false });
    const legacyLinks = extractLegacyWikiLinks(l);
    return inlineTags.some((t) => normalizeLookupKey(t.target) === targetKey)
      || legacyLinks.some((lk) => normalizeLookupKey(lk.target) === targetKey);
  });
  if (existingSubIdx !== -1) {
    return {
      targetHeading: section.heading,
      operation: 'replace_line',
      before: lines[existingSubIdx],
      after: relLine,
      rationale: `Update relationship between "${section.heading}" and "${targetName}" (${relation}).`
    };
  }

  const relHeaderLine = lines.find((l) => /^\s*[-*]\s*\*\*Relationships?:\*\*/i.test(l));
  if (relHeaderLine) {
    if (/not specified by author\.?$/i.test(relHeaderLine.trim())) {
      return {
        targetHeading: section.heading,
        operation: 'replace_line',
        before: relHeaderLine,
        after: `- **Relationships:** ${buildInlineRelationSentence(section.heading, relation, targetName)}`,
        rationale: `Add inline @tag relationship between "${section.heading}" and "${targetName}" (${relation}).`
      };
    }
    return {
      targetHeading: section.heading,
      operation: 'insert_after',
      before: relHeaderLine,
      after: relLine,
      rationale: `Add inline @tag relationship between "${section.heading}" and "${targetName}" (${relation}).`
    };
  }

  return {
    targetHeading: section.heading,
    operation: 'append_bullet',
    before: '',
    after: `- **Relationships:** ${buildInlineRelationSentence(section.heading, relation, targetName)}`,
    rationale: `Add Relationships bullet linking "${section.heading}" to "${targetName}" (${relation}).`
  };
}

/**
 * Deterministic 0-token patch builder to remove an inline @tag (or legacy [[...]]) relation line
 * from a specific ## Entry section.
 */
export function buildLinkRemovePatch(fileContent = '', { sourceHeading = '', targetName = '', relation = '' } = {}) {
  const sections = parseBibleSections(fileContent);
  const srcKey = normalizeLookupKey(sourceHeading);
  const section = sections.find((s) => s.heading.toLowerCase().trim() === sourceHeading.toLowerCase().trim())
    || sections.find((s) => normalizeLookupKey(s.heading) === srcKey);

  if (!section) {
    throw new Error(`Section "${sourceHeading}" not found in file.`);
  }

  const lines = section.rawBlock.split(/\r?\n/);
  const targetKey = normalizeLookupKey(targetName);
  const relLower = String(relation || '').toLowerCase().trim();

  const matchesTarget = (line) => {
    const inlineTags = extractInlineTags(line, { includeStandaloneLines: false });
    const legacyLinks = extractLegacyWikiLinks(line);
    const hitInline = inlineTags.some((t) =>
      t.kind === 'entity' && (normalizeLookupKey(t.target) === targetKey || t.target.toLowerCase() === String(targetName || '').toLowerCase().trim())
    );
    const hitLegacy = legacyLinks.some((lk) =>
      normalizeLookupKey(lk.target) === targetKey || lk.target.toLowerCase().trim() === String(targetName || '').toLowerCase().trim()
    );
    if (!hitInline && !hitLegacy) return false;
    if (!relLower || relLower === 'related to' || relLower === 'mentioned') return true;
    return line.toLowerCase().includes(relLower);
  };

  // Prefer standalone sub-bullet first, then any bullet mentioning the target
  const hitLine = lines.find((l) => /^\s+[-*]\s+/.test(l) && matchesTarget(l))
    || lines.find((l) => /^\s*[-*]\s+/.test(l) && !/^\s*[-*]\s*\*\*Relationships?:\*\*/i.test(l) && matchesTarget(l))
    || lines.find((l) => matchesTarget(l));

  if (!hitLine) {
    return null;
  }

  return {
    targetHeading: section.heading,
    operation: 'remove_line',
    before: hitLine,
    after: '',
    rationale: `Remove relationship referencing "${targetName}"${relation ? ` (${relation})` : ''} from "${section.heading}".`
  };
}

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

async function readWorkspaceFilesForTagIndex(cwd, config = {}) {
  const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
  const files = [];
  const bibleDir = path.join(cwd, 'story-bible');
  const walk = async (dir) => {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!isPaid && e.name.toLowerCase() === 'references' && path.resolve(dir) === path.resolve(bibleDir)) {
          continue;
        }
        await walk(full);
      } else if (e.isFile() && /\.(md|txt)$/i.test(e.name)) {
        const rel = path.relative(cwd, full).replace(/\\/g, '/');
        if (!isPaid && rel.toLowerCase().startsWith('story-bible/references/')) continue;
        try {
          const content = await fs.readFile(full, 'utf8');
          files.push({ filePath: rel, content });
        } catch {}
      }
    }
  };
  await walk(bibleDir);
  return files;
}

/**
 * Resolves @tags and @file#line references inside a query (0 LLM/embedding tokens) to:
 * 1. Expand the Hybrid RAG query with canonical entity names & aliases
 * 2. Directly inject exact Story Bible sections / referenced #line windows
 */
export async function expandTagReferencesForRag({
  queryText = '',
  cwd = process.cwd(),
  config = {},
  maxDirectChunks = 4,
  allowedSourceTypes = null
} = {}) {
  const tags = extractInlineTags(queryText, { includeStandaloneLines: false });
  if (tags.length === 0) {
    return { expandedQuery: String(queryText || '').trim(), directChunks: [], resolvedTags: [] };
  }

  const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
  const bibleFiles = await readWorkspaceFilesForTagIndex(cwd, config);
  const index = buildEntityTagIndex(bibleFiles);

  const extraTerms = new Set();
  const directChunks = [];
  const seenChunkKeys = new Set();
  const resolvedTags = [];

  for (const tag of tags) {
    if (tag.filePath) {
      const normRel = tag.filePath.replace(/\\/g, '/').replace(/^\.\//, '');
      const fullPath = path.resolve(cwd, normRel);
      if (!isInsideRoot(cwd, fullPath)) continue;
      if (!isPaid && normRel.toLowerCase().startsWith('story-bible/references/')) continue;

      const isBible = normRel.toLowerCase().startsWith('story-bible/');
      const isRef = normRel.toLowerCase().startsWith('story-bible/references/');
      const sourceType = isRef ? 'story-bible-reference' : (isBible ? 'story-bible' : (normRel.startsWith('.condensed/') ? 'condensed' : 'chapter'));
      if (Array.isArray(allowedSourceTypes) && !allowedSourceTypes.includes(sourceType)) continue;

      try {
        const raw = await fs.readFile(fullPath, 'utf8');
        const lines = raw.split(/\r?\n/);
        let snippet = '';
        let sectionTitle = tag.heading || normRel;
        if (tag.heading) {
          const sections = parseBibleSections(raw);
          const hSec = sections.find((s) => s.heading.toLowerCase() === tag.heading.toLowerCase())
            || sections.find((s) => normalizeLookupKey(s.heading) === normalizeLookupKey(tag.heading));
          if (hSec) {
            snippet = hSec.rawBlock;
            sectionTitle = hSec.heading;
            extraTerms.add(hSec.heading);
          }
        }
        if (!snippet && tag.line) {
          const start = Math.max(0, tag.line - 9);
          const end = Math.min(lines.length, tag.line + 8);
          snippet = lines.slice(start, end).map((l, idx) => `${start + idx + 1}: ${l}`).join('\n');
          sectionTitle = `Lines ${start + 1}-${end}`;
        }
        if (!snippet) {
          snippet = raw.slice(0, 1400);
        }
        const key = `${normRel}::${sectionTitle}`;
        if (!seenChunkKeys.has(key) && directChunks.length < maxDirectChunks) {
          seenChunkKeys.add(key);
          directChunks.push({
            id: `tag-direct-${directChunks.length + 1}`,
            source_path: normRel,
            source_type: sourceType,
            authority_tier: isBible ? 1 : 2,
            section_title: sectionTitle,
            text: stripLegacyBoilerplateLines(snippet).trim(),
            score: 1.0,
            directTagMatch: true
          });
        }
        resolvedTags.push({ raw: tag.raw, filePath: normRel, line: tag.line || 1, heading: tag.heading || '' });
      } catch {}
      continue;
    }

    if (tag.kind === 'entity') {
      const node = index.resolveEntity(tag.target);
      if (!node) continue;
      extraTerms.add(node.name);
      for (const alias of node.aliases || []) extraTerms.add(alias);
      resolvedTags.push({ raw: tag.raw, filePath: node.filePath, line: node.startLine, heading: node.name, targetKind: node.kind });

      if (Array.isArray(allowedSourceTypes) && !allowedSourceTypes.includes('story-bible')) continue;
      const key = `${node.filePath}::${node.name}`;
      if (!seenChunkKeys.has(key) && directChunks.length < maxDirectChunks) {
        seenChunkKeys.add(key);
        directChunks.push({
          id: `tag-direct-${directChunks.length + 1}`,
          source_path: node.filePath,
          source_type: 'story-bible',
          authority_tier: 1,
          section_title: node.name,
          text: stripLegacyBoilerplateLines(node._rawBlock).trim(),
          score: 1.0,
          directTagMatch: true
        });
      }
    }
  }

  // Strip raw @[ ] / # punctuation from the query copy while preserving original terms + resolved aliases
  const strippedBase = stripInlineTagSyntax(queryText).trim();
  const expandedQuery = [strippedBase, ...Array.from(extraTerms)].filter(Boolean).join(' ').trim();
  return { expandedQuery: expandedQuery || String(queryText || '').trim(), directChunks, resolvedTags };
}

/**
 * Deterministic anti-leak check for chapter.md manuscript prose.
 * Flags @[...], @file.md/#line, known @Entity tags, and legacy [[...]] links
 * while ignoring legitimate email addresses (foo@bar.com).
 */
export function detectLeakedTagsInProse(prose = '', knownEntityKeys = new Set()) {
  const src = String(prose || '');
  const leaks = [];

  // Legacy [[...]] leak check
  const wikiMatch = src.match(/\[\[[^\]\n]{1,120}\]\]/);
  if (wikiMatch) {
    leaks.push({ kind: 'wiki_link', token: wikiMatch[0] });
  }

  const tags = extractInlineTags(src, { includeStandaloneLines: false, skipCode: true });
  for (const t of tags) {
    if (t.raw.startsWith('@[')) {
      leaks.push({ kind: 'bracket_tag', token: t.raw });
      continue;
    }
    if (t.filePath) {
      leaks.push({ kind: 'file_ref', token: t.raw });
      continue;
    }
    if (t.kind === 'entity') {
      const lower = t.target.toLowerCase();
      const norm = normalizeLookupKey(t.target);
      if (knownEntityKeys && knownEntityKeys.size > 0) {
        if (knownEntityKeys.has(lower) || knownEntityKeys.has(norm)) {
          leaks.push({ kind: 'entity_tag', token: t.raw });
        }
      } else if (/^[A-Z][\p{L}\p{N}_-]+$/u.test(t.target)) {
        leaks.push({ kind: 'entity_tag', token: t.raw });
      }
    }
  }

  return leaks;
}

const STRUCTURAL_HEADING_RE = /^(?:\d+[\.\)]\s*|core premise|narrative timeline|timeline|chronological|milestones|key factions|social rules|core canon|canon constraints|constraints|boundaries|overview|summary|notes|introduction|conclusion|themes|background|history|rules|laws|system|mechanics|misc|other|appendix|glossary|general|characters|locations|world|lore|plot)\b/i;

const GENERIC_SINGLE_WORD_ENTITIES = new Set([
  'man', 'woman', 'boy', 'girl', 'child', 'person', 'people', 'stranger', 'passenger',
  'neighbor', 'neighbour', 'friend', 'enemy', 'rival', 'wife', 'husband', 'mother',
  'father', 'sister', 'brother', 'son', 'daughter', 'elder', 'old', 'young', 'city',
  'town', 'village', 'home', 'house', 'room', 'bus', 'train', 'park', 'road', 'street',
  'night', 'day', 'morning', 'evening', 'love', 'story', 'memory', 'vow', 'promise',
  'flower', 'flowers', 'river', 'sea', 'gate', 'door', 'bridge', 'tower', 'market'
]);

/**
 * Builds longest-first matchable canonical phrases from Story Bible characters, locations,
 * and genuine named lore entries (strictly skipping numbered/structural template headings
 * and generic single-word nouns so auto-tags ALWAYS point to meaningful real entities).
 */
export function buildCanonicalTagPhrases(index) {
  if (!index || !Array.isArray(index.nodes)) return [];
  const entries = [];
  const seenLower = new Set();

  const addPhrase = (rawPhrase, node, { allowGenericSingle = false } = {}) => {
    const phrase = String(rawPhrase || '').replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
    if (!phrase || phrase.length < 3) return;
    if (STRUCTURAL_HEADING_RE.test(phrase)) return;
    const words = phrase.split(/\s+/).filter(Boolean);
    if (words.length === 1 && !allowGenericSingle && GENERIC_SINGLE_WORD_ENTITIES.has(phrase.toLowerCase())) {
      return;
    }
    const lower = phrase.toLowerCase();
    if (seenLower.has(lower)) return;
    seenLower.add(lower);
    entries.push({
      phrase,
      lower,
      node,
      canonicalTag: formatEntityTag(node.name),
      length: phrase.length,
      regex: new RegExp(`(?<![\\p{L}\\p{N}_@-])${escapeRegExp(phrase)}(?![\\p{L}\\p{N}_-])`, 'giu')
    });
  };

  for (const node of index.nodes) {
    // Only auto-tag characters, locations, and non-structural lore headings
    if (node.kind === 'plot' || node.kind === 'custom') continue;
    if (STRUCTURAL_HEADING_RE.test(node.name)) continue;
    if (/^\d+[\.\)]\s*/.test(node.name)) continue;

    // 1. Exact full heading (e.g. "Young Man (Protagonist)", "Elderly Passenger (Old Man)", "City Bus")
    addPhrase(node.name, node, { allowGenericSingle: true });

    // 2. Base name without parenthetical role (e.g. "Young Man", "Elderly Passenger")
    const baseName = String(node.name || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    if (baseName && baseName.toLowerCase() !== node.name.toLowerCase()) {
      addPhrase(baseName, node, { allowGenericSingle: false });
    }

    // 3. Explicit / non-generic parenthetical aliases (e.g. "Old Man")
    for (const alias of node.aliases || []) {
      addPhrase(alias, node, { allowGenericSingle: false });
    }
  }

  entries.sort((a, b) => b.length - a.length);
  return entries;
}

/**
 * Returns protected [start, end) ranges inside a single markdown line:
 * inline code spans, markdown links, and leading bold field labels (- **Role & Alignment:**).
 */
function findProtectedLineRanges(line = '') {
  const ranges = [];
  const src = String(line || '');

  // Leading bold field label e.g. "- **Role & Alignment:** " or "1. **First Encounter:** "
  const labelMatch = src.match(/^\s*(?:[-*+]|\d+\.)?\s*\*\*[^*\n]+:\*\*\s*/);
  if (labelMatch) {
    ranges.push([0, labelMatch[0].length]);
  }

  // Inline backtick code spans
  const codeRe = /`[^`\n]+`/g;
  let m;
  while ((m = codeRe.exec(src)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  // Markdown links [label](url)
  const linkRe = /\[[^\]\n]+\]\([^)\n]+\)/g;
  while ((m = linkRe.exec(src)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  // HTML comments
  const commentRe = /<!--[\s\S]*?-->/g;
  while ((m = commentRe.exec(src)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }

  return ranges;
}

function normalizeAndAutoTagSingleLine(line, index, phrases, {
  currentFilePath = '',
  selfNodeId = null,
  stripUnresolvedTags = true
} = {}) {
  const src = String(line || '');
  if (!src.trim()) return { line: src, fixedHalfTags: 0, removedUnresolved: 0, addedTags: 0 };

  // Never tag inside headings or HTML comments
  if (/^\s*#{1,6}\s+/.test(src) || /^\s*<!--/.test(src)) {
    return { line: src, fixedHalfTags: 0, removedUnresolved: 0, addedTags: 0 };
  }

  let fixedHalfTags = 0;
  let removedUnresolved = 0;
  let addedTags = 0;

  // STEP A: Repair broken half-tags (@Young Man -> @[Young Man (Protagonist)]),
  // canonicalize valid @tags, and strip fake unresolved @Neighbor tags.
  const existingTags = extractInlineTags(src, { includeStandaloneLines: true, skipCode: true });
  let stepA = src;
  const protectedAfterA = [];

  if (existingTags.length > 0) {
    const replacements = [];
    for (const tag of existingTags) {
      // Leave valid standalone #line refs and explicit @file.md / @file#line refs alone
      if (tag.kind === 'line' && !tag.filePath) {
        continue;
      }
      if (tag.filePath) {
        const res = index.resolveTag(tag.raw, { currentFilePath });
        if (!res.exists && stripUnresolvedTags && !/\.(?:md|txt)/i.test(tag.raw)) {
          replacements.push({ start: tag.start, end: tag.end, text: tag.target || '' });
          removedUnresolved += 1;
        }
        continue;
      }

      // Entity tag: first test if @Tag + immediately following text matches a longer known phrase!
      // Example: "@Young Man" -> "@[Young Man (Protagonist)]"
      //          "@Elderly Passenger (Old Man)" -> "@[Elderly Passenger (Old Man)]"
      if (!tag.line) {
        const innerStart = tag.start + (tag.raw.startsWith('@[') ? 2 : 1);
        const rawSpanFromInner = src.slice(innerStart, Math.min(src.length, innerStart + 96));
        const strippedSpan = tag.raw.startsWith('@[')
          ? `${tag.target}${src.slice(tag.end, Math.min(src.length, tag.end + 80))}`
          : rawSpanFromInner;
        const candidateLower = strippedSpan.toLowerCase();

        let expandedMatch = null;
        for (const p of phrases) {
          if (!p.lower.startsWith(tag.target.toLowerCase())) continue;
          if (p.length <= tag.target.length) continue;
          if (!candidateLower.startsWith(p.lower)) continue;
          // Verify clean word boundary right after matched phrase
          const nextChar = strippedSpan[p.length] || '';
          if (nextChar && /[\p{L}\p{N}_-]/u.test(nextChar)) continue;
          expandedMatch = {
            end: tag.end + (p.length - tag.target.length),
            phraseEntry: p
          };
          break;
        }

        if (expandedMatch && expandedMatch.end <= src.length) {
          const isSelf = selfNodeId && expandedMatch.phraseEntry.node.id === selfNodeId;
          const repText = isSelf ? expandedMatch.phraseEntry.phrase : expandedMatch.phraseEntry.canonicalTag;
          replacements.push({ start: tag.start, end: expandedMatch.end, text: repText });
          fixedHalfTags += 1;
          continue;
        }
      }

      // Not a half-tag; resolve directly against exact/base/alias index
      const resolved = index.resolveEntity(tag.target);
      if (resolved && resolved.kind !== 'plot' && resolved.kind !== 'custom') {
        const isSelf = selfNodeId && resolved.id === selfNodeId;
        const canonical = formatEntityTag(resolved.name, tag.line);
        const repText = isSelf ? tag.target : canonical;
        if (repText !== tag.raw) {
          replacements.push({ start: tag.start, end: tag.end, text: repText });
          if (!isSelf) fixedHalfTags += 1;
        }
      } else if (stripUnresolvedTags) {
        // Fake/hallucinated tag like @Neighbor -> unwrap cleanly to plain text
        replacements.push({ start: tag.start, end: tag.end, text: tag.target });
        removedUnresolved += 1;
      }
    }

    // Apply non-overlapping replacements descending
    replacements.sort((a, b) => b.start - a.start);
    let lastStart = Infinity;
    for (const rep of replacements) {
      if (rep.end > lastStart) continue;
      stepA = `${stepA.slice(0, rep.start)}${rep.text}${stepA.slice(rep.end)}`;
      lastStart = rep.start;
    }
  }

  // Record ranges of all valid inline @tags now present on stepA so Step B never double-tags
  const liveTags = extractInlineTags(stepA, { includeStandaloneLines: true, skipCode: true });
  for (const t of liveTags) {
    protectedAfterA.push([t.start, t.end]);
  }
  for (const r of findProtectedLineRanges(stepA)) {
    protectedAfterA.push(r);
  }

  // STEP B: Auto-tag plain-text mentions of real Story Bible entities (longest phrase first)
  const matches = [];
  const occupied = [...protectedAfterA];
  const overlapsAny = (s, e) => occupied.some(([a, b]) => s < b && e > a);

  for (const p of phrases) {
    if (selfNodeId && p.node.id === selfNodeId) continue;
    p.regex.lastIndex = 0;
    let m;
    while ((m = p.regex.exec(stepA)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (overlapsAny(start, end)) continue;
      occupied.push([start, end]);
      matches.push({ start, end, text: p.canonicalTag });
    }
  }

  let finalLine = stepA;
  if (matches.length > 0) {
    matches.sort((a, b) => b.start - a.start);
    for (const rep of matches) {
      finalLine = `${finalLine.slice(0, rep.start)}${rep.text}${finalLine.slice(rep.end)}`;
      addedTags += 1;
    }
  }

  return { line: finalLine, fixedHalfTags, removedUnresolved, addedTags };
}

/**
 * Deterministically converts/repairs/auto-tags a markdown document using the real Story Bible entity index:
 * - Removes legacy - **OKF:** / - **Links:** / [[...]] lines when removeLegacyBoilerplate=true
 * - Repairs broken half-tags (@Young Man -> @[Young Man (Protagonist)])
 * - Strips bogus/unresolved @tags (@Neighbor -> Neighbor) when stripUnresolvedTags=true
 * - Auto-tags plain mentions of real Story Bible characters, locations & named lore (longest match first)
 * - Preserves headings, code fences, HTML comments, bold field labels, URLs, and EOL style
 * - Never self-tags an entry's own name inside its own Story Bible section
 */
export function normalizeAndAutoTagText(content = '', index, {
  filePath = '',
  removeLegacyBoilerplate = true,
  stripUnresolvedTags = true
} = {}) {
  const original = String(content || '');
  if (!original || !index) {
    return {
      text: original,
      changed: false,
      stats: { fixedHalfTags: 0, removedUnresolved: 0, addedTags: 0, removedLegacyLines: 0, changedLines: 0 }
    };
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const normFile = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const isEntityRosterFile = normFile === 'story-bible/characters.md' || normFile === 'story-bible/locations.md';
  const phrases = buildCanonicalTagPhrases(index);
  const lines = original.replace(/\r\n/g, '\n').split('\n');

  let inFence = false;
  let currentSelfNodeId = null;
  let fixedHalfTags = 0;
  let removedUnresolved = 0;
  let addedTags = 0;
  let removedLegacyLines = 0;
  let changedLines = 0;
  const outLines = [];

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      outLines.push(line);
      continue;
    }
    if (inFence) {
      outLines.push(line);
      continue;
    }

    const headingMatch = line.match(/^#{2,3}\s+(.+?)\s*$/);
    if (headingMatch) {
      if (isEntityRosterFile) {
        const selfNode = index.resolveEntity(headingMatch[1].trim());
        currentSelfNodeId = selfNode ? selfNode.id : null;
      } else {
        currentSelfNodeId = null;
      }
      outLines.push(line);
      continue;
    }

    if (removeLegacyBoilerplate) {
      const t = line.trim();
      if (/^(?:[-*]\s*)?\*\*OKF:\*\*/i.test(t) || /^(?:[-*]\s*)?\*\*Links:\*\*/i.test(t) || /^\s*[-*]\s*\[\[[^\]\n]+\]\]\s*$/.test(line)) {
        removedLegacyLines += 1;
        changedLines += 1;
        continue;
      }
    }

    const res = normalizeAndAutoTagSingleLine(line, index, phrases, {
      currentFilePath: filePath,
      selfNodeId: currentSelfNodeId,
      stripUnresolvedTags
    });
    fixedHalfTags += res.fixedHalfTags;
    removedUnresolved += res.removedUnresolved;
    addedTags += res.addedTags;
    if (res.line !== line) changedLines += 1;
    outLines.push(res.line);
  }

  const joined = outLines.join(eol);
  return {
    text: joined,
    changed: joined !== original,
    stats: { fixedHalfTags, removedUnresolved, addedTags, removedLegacyLines, changedLines }
  };
}

/**
 * Generates exact, 0-token, anchor-verified section patches converting a Story Bible file
 * to clean canonical inline @tags (and removing legacy OKF / Links / [[...]] lines).
 */
export function buildDeterministicAtTagMigrationPatches(content = '', index, filePath = '') {
  const originalLf = String(content || '').replace(/\r\n/g, '\n');
  const sections = parseBibleSections(originalLf);
  const phrases = buildCanonicalTagPhrases(index);
  const normFile = String(filePath || '').replace(/\\/g, '/').toLowerCase();
  const isEntityRosterFile = normFile === 'story-bible/characters.md' || normFile === 'story-bible/locations.md';
  const patches = [];
  const stats = { fixedHalfTags: 0, removedUnresolved: 0, addedTags: 0, removedLegacyLines: 0, changedLines: 0 };

  for (const sec of sections) {
    if (sec.level < 2) continue;
    const selfNode = isEntityRosterFile ? index.resolveEntity(sec.heading) : null;
    const selfNodeId = selfNode ? selfNode.id : null;
    const lines = sec.rawBlock.split('\n');
    let inFence = false;
    const legacyLinksInSection = [];
    const seenLineSet = new Set();

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const t = line.trim();
      if (/^(?:[-*]\s*)?\*\*OKF:\*\*/i.test(t) || /^(?:[-*]\s*)?\*\*Links:\*\*/i.test(t)) {
        patches.push({
          targetHeading: sec.heading,
          operation: 'remove_line',
          before: line,
          after: '',
          rationale: 'Removes legacy OKF / Links boilerplate header.'
        });
        stats.removedLegacyLines += 1;
        stats.changedLines += 1;
        continue;
      }
      if (/^\s*[-*]\s*\[\[[^\]\n]+\]\]\s*$/.test(line)) {
        legacyLinksInSection.push(...extractLegacyWikiLinks(line));
        patches.push({
          targetHeading: sec.heading,
          operation: 'remove_line',
          before: line,
          after: '',
          rationale: 'Removes legacy [[...]] wiki-link line (converted to inline @tags).'
        });
        stats.removedLegacyLines += 1;
        stats.changedLines += 1;
        continue;
      }

      const res = normalizeAndAutoTagSingleLine(line, index, phrases, {
        currentFilePath: filePath,
        selfNodeId,
        stripUnresolvedTags: true
      });
      if (res.line !== line) {
        // Guard against duplicate verbatim anchor inside the same section
        const countInSec = lines.filter((l) => l === line).length;
        if (countInSec !== 1 || seenLineSet.has(line)) continue;
        seenLineSet.add(line);
        const reasons = [];
        if (res.fixedHalfTags > 0) reasons.push(`fixed ${res.fixedHalfTags} partial tag${res.fixedHalfTags > 1 ? 's' : ''}`);
        if (res.removedUnresolved > 0) reasons.push(`removed ${res.removedUnresolved} unresolved tag${res.removedUnresolved > 1 ? 's' : ''}`);
        if (res.addedTags > 0) reasons.push(`tagged ${res.addedTags} real entit${res.addedTags > 1 ? 'ies' : 'y'}`);
        patches.push({
          targetHeading: sec.heading,
          operation: 'replace_line',
          before: line,
          after: res.line,
          rationale: `Inline @tags: ${reasons.join(', ')}.`
        });
        stats.fixedHalfTags += res.fixedHalfTags;
        stats.removedUnresolved += res.removedUnresolved;
        stats.addedTags += res.addedTags;
        stats.changedLines += 1;
      }
    }

    // Preserve any legacy [[Target|relation]] relationship that isn't already tagged in this section's prose
    if (legacyLinksInSection.length > 0 && selfNode) {
      const updatedBody = patches
        .filter((p) => p.targetHeading === sec.heading && p.operation === 'replace_line')
        .map((p) => p.after)
        .join('\n') + '\n' + sec.rawBlock;
      for (const lk of legacyLinksInSection) {
        const tgt = index.resolveEntity(lk.target);
        if (!tgt || tgt.id === selfNode.id) continue;
        const alreadyMentioned = updatedBody.toLowerCase().includes(formatEntityTag(tgt.name).toLowerCase());
        if (!alreadyMentioned) {
          patches.push({
            targetHeading: sec.heading,
            operation: 'append_bullet',
            before: '',
            after: `- **Relationships:** ${buildInlineRelationSentence(selfNode.name, lk.relation, tgt.name)}`,
            rationale: `Preserves legacy relationship to "${tgt.name}" as an inline @tag sentence.`
          });
          stats.addedTags += 1;
          stats.changedLines += 1;
        }
      }
    }
  }

  return { patches, stats };
}

/**
 * Shared deterministic post-pass used by ALL generation sites (init, plan, wizard,
 * condensed memory, summary, entity generate) so generated @tags ALWAYS point to
 * real canonical Story Bible entries — never half-tags or hallucinated @words.
 */
export async function autoTagTextWithWorkspaceBible(text = '', cwd = process.cwd(), config = {}, {
  filePath = '',
  removeLegacyBoilerplate = true,
  stripUnresolvedTags = true
} = {}) {
  const src = String(text || '');
  if (!src.trim()) return src;
  // Hard safety guard: NEVER add @tags to chapter.md manuscript prose!
  if (/^project\/chapter-\d+\/chapter\.md$/i.test(String(filePath || '').replace(/\\/g, '/'))) {
    return src;
  }
  try {
    const bibleFiles = await readWorkspaceFilesForTagIndex(cwd, config);
    if (bibleFiles.length === 0) return src;
    const index = buildEntityTagIndex(bibleFiles);
    const res = normalizeAndAutoTagText(src, index, {
      filePath,
      removeLegacyBoilerplate,
      stripUnresolvedTags
    });
    return res.text;
  } catch {
    return src;
  }
}
