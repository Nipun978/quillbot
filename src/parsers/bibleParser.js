import { mergeBibleEntryIntoFile } from '../workflows/bible/workflow.js';
import { parseLegacyOkfMetaLine, extractInlineTags, hasLegacyOkfBoilerplate } from './tagParser.js';

/**
 * Extracts inline tag metadata (and legacy OKF id/aliases if present) from a Story Bible entry block.
 */
export function extractEntryAliasesAndId(rawBlock = '') {
  const meta = parseLegacyOkfMetaLine(rawBlock);
  const inlineTags = extractInlineTags(rawBlock, { includeStandaloneLines: true });
  return {
    id: meta.id || '',
    type: meta.type || '',
    status: meta.status || 'active',
    aliases: meta.aliases || [],
    tags: meta.tags || [],
    hasTags: inlineTags.length > 0,
    hasLegacyBoilerplate: hasLegacyOkfBoilerplate(rawBlock),
    hasOkfMeta: meta.hasOkfMeta
  };
}

function countWords(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function slugifyHeading(name = '') {
  return String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'entry';
}

function cleanEntryMarkdown(entryBlock = '') {
  return String(entryBlock || '')
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
    .trim();
}

export function extractPrimaryHeadingName(entryBlock = '', fallback = '') {
  const clean = cleanEntryMarkdown(entryBlock);
  const m = clean.match(/^(#{1,4})\s+(.+?)\s*$/m);
  return m ? m[2].trim() : String(fallback || '').trim();
}

/**
 * Normalizes the Story Bible entity kind ('characters' | 'locations').
 */
export function normalizeBibleEntityKind(rawKind = '') {
  const lower = String(rawKind || '').toLowerCase().trim();
  if (lower === 'character' || lower === 'characters') {
    return { kind: 'characters', fileName: 'characters.md', relPath: 'story-bible/characters.md', defaultDocTitle: 'Characters' };
  }
  if (lower === 'location' || lower === 'locations') {
    return { kind: 'locations', fileName: 'locations.md', relPath: 'story-bible/locations.md', defaultDocTitle: 'Locations' };
  }
  throw new Error('Entity kind must be "characters" or "locations".');
}

/**
 * Parses individual entries from story-bible/characters.md or story-bible/locations.md.
 * Uses level-2 headings (## Name) when present, falling back to level-3 headings (### Name).
 */
export function parseBibleEntries(content = '') {
  const text = String(content || '');
  if (!text.trim()) return [];

  const lines = text.split(/\r?\n/);
  const h2Indices = [];
  const h3Indices = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2 && !/^#{3,}/.test(line)) {
      h2Indices.push({ lineIdx: i, level: 2, name: h2[1].trim() });
      continue;
    }
    const h3 = line.match(/^###\s+(.+?)\s*$/);
    if (h3 && !/^#{4,}/.test(line)) {
      h3Indices.push({ lineIdx: i, level: 3, name: h3[1].trim() });
    }
  }

  const chosen = h2Indices.length > 0 ? h2Indices : h3Indices;
  if (chosen.length === 0) return [];

  const usedSlugs = new Map();
  const entries = [];

  for (let i = 0; i < chosen.length; i++) {
    const start = chosen[i].lineIdx;
    const level = chosen[i].level;
    let end = lines.length;
    for (let j = start + 1; j < lines.length; j++) {
      const m = lines[j].match(/^(#{1,6})\s+/);
      if (m && m[1].length <= level) {
        end = j;
        break;
      }
    }

    const rawBlock = lines.slice(start, end).join('\n').trim();
    const baseSlug = slugifyHeading(chosen[i].name);
    const seen = usedSlugs.get(baseSlug) || 0;
    usedSlugs.set(baseSlug, seen + 1);
    const id = seen === 0 ? baseSlug : `${baseSlug}-${seen + 1}`;

    entries.push({
      id,
      name: chosen[i].name,
      headingLevel: level,
      rawBlock,
      wordCount: countWords(rawBlock),
      lineStart: start + 1,
      lineEnd: end
    });
  }

  return entries;
}

/**
 * Replaces an existing entry section matching originalName (supporting renames cleanly),
 * or merges/appends via mergeBibleEntryIntoFile if originalName is absent.
 */
export function upsertBibleEntryByHeading(content = '', { originalName = '', entryBlock = '', defaultDocTitle = 'Characters' } = {}) {
  const cleanEntry = cleanEntryMarkdown(entryBlock);
  if (!cleanEntry) {
    throw new Error('Entry content cannot be empty.');
  }

  // Ensure the entry starts with a markdown heading
  const hasHeading = /^#{1,4}\s+.+/m.test(cleanEntry);
  const normalizedEntry = hasHeading
    ? cleanEntry
    : `## ${String(originalName || 'New Entry').trim()}\n\n${cleanEntry}`;

  const base = String(content || '').trimEnd();
  if (!base) {
    return `# ${defaultDocTitle}\n\n${normalizedEntry}\n`;
  }

  const targetName = String(originalName || '').trim().toLowerCase();
  if (targetName) {
    const entries = parseBibleEntries(base);
    const match = entries.find((e) => e.name.toLowerCase() === targetName);
    if (match) {
      const lines = base.split(/\r?\n/);
      const before = lines.slice(0, match.lineStart - 1).join('\n').trimEnd();
      const after = lines.slice(match.lineEnd).join('\n').trimStart();
      const parts = [];
      if (before) parts.push(before);
      parts.push(normalizedEntry);
      if (after) parts.push(after);
      return `${parts.join('\n\n')}\n`;
    }
  }

  return mergeBibleEntryIntoFile(base, normalizedEntry);
}

/**
 * Deletes only the section whose heading matches targetName (case-insensitive).
 * Returns { content, deleted, deletedName }.
 */
export function deleteBibleEntryByHeading(content = '', targetName = '') {
  const base = String(content || '');
  const cleanTarget = String(targetName || '').trim().toLowerCase();
  if (!cleanTarget || !base.trim()) {
    return { content: base, deleted: false, deletedName: '' };
  }

  const entries = parseBibleEntries(base);
  const match = entries.find((e) => e.name.toLowerCase() === cleanTarget);
  if (!match) {
    return { content: base, deleted: false, deletedName: '' };
  }

  const lines = base.split(/\r?\n/);
  const before = lines.slice(0, match.lineStart - 1).join('\n').trimEnd();
  const after = lines.slice(match.lineEnd).join('\n').trimStart();
  const parts = [];
  if (before) parts.push(before);
  if (after) parts.push(after);
  const updated = parts.length > 0 ? `${parts.join('\n\n')}\n` : '';
  return { content: updated, deleted: true, deletedName: match.name };
}
