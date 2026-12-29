import { normalizeEntityKey, isEntityIgnored } from '../config/ignoredEntitiesManager.js';

export const VALID_PATCH_OPS = new Set([
  'replace_line',
  'append_bullet',
  'insert_after',
  'append_section',
  'remove_line'
]);

const ENTITY_STOP_WORDS = new Set([
  'the', 'and', 'but', 'for', 'nor', 'yet', 'when', 'where', 'while', 'what', 'who',
  'why', 'how', 'then', 'than', 'this', 'that', 'these', 'those', 'there', 'here',
  'she', 'her', 'him', 'his', 'they', 'them', 'their', 'our', 'you', 'your', 'yes',
  'no', 'not', 'now', 'just', 'still', 'after', 'before', 'under', 'over', 'into',
  'from', 'with', 'without', 'about', 'against', 'between', 'through', 'during',
  'role', 'alignment', 'physical', 'description', 'core', 'motivation', 'arc',
  'relationships', 'relationship', 'key', 'dialogue', 'voice', 'cadence', 'layout',
  'landmarks', 'atmosphere', 'sensory', 'anchors', 'social', 'thematic',
  'significance', 'overview', 'summary', 'notes', 'timeline', 'history', 'world',
  'lore', 'characters', 'locations', 'plot', 'chapter', 'beat', 'scene', 'author',
  'specified', 'unknown', 'none', 'major', 'minor', 'supporting', 'protagonist',
  'antagonist', 'narrator', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday',
  'saturday', 'sunday', 'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december', 'north', 'south',
  'east', 'west', 'dawn', 'dusk', 'night', 'morning', 'evening', 'afternoon', 'noon',
  'midnight', 'sister', 'brother', 'mother', 'father', 'wife', 'husband', 'son',
  'daughter', 'friend', 'ally', 'rival', 'enemy', 'partner', 'captain', 'warden',
  'lord', 'lady', 'king', 'queen', 'prince', 'princess', 'elder', 'master', 'sir',
  'mrs', 'mr', 'ms', 'dr', 'old', 'new', 'great', 'high', 'low', 'inner', 'outer',
  'upper', 'lower', 'first', 'second', 'third', 'last', 'also', 'see', 'known',
  'keeps', 'lives', 'works', 'formerly', 'currently', 'previously', 'later', 'earlier',
  'never', 'always', 'sometimes', 'often', 'every', 'both', 'each', 'other', 'such'
]);

const LOCATION_HINT_WORDS = /\b(?:harbou?r|quay|pier|dock|beacon|lighthouse|tower|keep|castle|palace|hall|inn|tavern|house|manor|cottage|market|square|plaza|street|lane|road|bridge|gate|wall|port|bay|cove|reef|island|shoal|sea|ocean|river|lake|marsh|forest|wood|woods|hill|mountain|peak|valley|cave|cavern|alley|district|quarter|ward|temple|shrine|church|chapel|cathedral|guild|office|vault|archive|library|station|yard|mill|forge|shop|store|garden|park|courtyard|cliff|shore|beach|port|city|town|village|realm|kingdom|empire|republic|isle)\b/i;

function detectEol(text = '') {
  return String(text || '').includes('\r\n') ? '\r\n' : '\n';
}

function toLf(text = '') {
  return String(text || '').replace(/\r\n/g, '\n');
}

function restoreEol(text = '', eol = '\n') {
  const lf = toLf(text);
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

function normalizeHeadingTitle(raw = '') {
  return String(raw || '')
    .replace(/^#+\s*/, '')
    .replace(/[*_`]/g, '')
    .trim();
}

function normalizeHeadingKey(raw = '') {
  return normalizeHeadingTitle(raw).toLowerCase().replace(/\s+/g, ' ');
}

function countOccurrences(haystack = '', needle = '') {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (idx <= haystack.length) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

/**
 * Parses markdown headings (#, ##, ###) in a Story Bible file with exact LF character offsets.
 */
export function parseBibleSections(content = '') {
  const text = toLf(content);
  if (!text) return [];

  const lines = text.split('\n');
  const lineOffsets = [];
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    lineOffsets.push(cursor);
    cursor += lines[i].length + 1;
  }

  const headings = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,4})\s+(.+?)\s*$/);
    if (m) {
      headings.push({
        lineIdx: i,
        level: m[1].length,
        heading: m[2].trim(),
        key: normalizeHeadingKey(m[2])
      });
    }
  }

  const sections = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    let endLineIdx = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        endLineIdx = headings[j].lineIdx;
        break;
      }
    }

    const startOffset = lineOffsets[h.lineIdx];
    const bodyStartOffset = startOffset + lines[h.lineIdx].length + (h.lineIdx < lines.length - 1 ? 1 : 0);
    const endOffset = endLineIdx < lines.length ? lineOffsets[endLineIdx] : text.length;
    const rawBlock = text.slice(startOffset, endOffset).trimEnd();
    const rawEndOffset = startOffset + rawBlock.length;

    sections.push({
      heading: h.heading,
      key: h.key,
      level: h.level,
      startLine: h.lineIdx + 1,
      endLine: endLineIdx,
      startOffset,
      bodyStartOffset: Math.min(bodyStartOffset, rawEndOffset),
      endOffset: rawEndOffset,
      rawBlock
    });
  }

  return sections;
}

function findTargetSection(sections, targetHeading = '') {
  const key = normalizeHeadingKey(targetHeading);
  if (!key) return null;

  // Prefer exact heading match on level 2/3 first, then level 1/4
  const exact = sections.find((s) => s.key === key && s.level >= 2)
    || sections.find((s) => s.key === key);
  if (exact) return exact;

  // Fallback: match heading without parenthetical qualifier e.g. "Maren Solis (Cartographer)"
  const strippedMatches = sections.filter((s) => {
    const base = s.key.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
    return base === key;
  });
  return strippedMatches.length === 1 ? strippedMatches[0] : null;
}

function normalizeBulletLine(raw = '') {
  const trimmed = toLf(raw).trim();
  if (!trimmed) return '';
  if (/^[-*]\s+/.test(trimmed)) return trimmed;
  return `- ${trimmed}`;
}

/**
 * Deterministically validates a single structured Story Bible patch against live file content.
 * Returns { valid, reason, operation, targetHeading, startOffset, endOffset, insertText, previewBefore, previewAfter }.
 */
export function validateBiblePatch(content = '', patch = {}, { excludedHeading = '' } = {}) {
  const text = toLf(content);
  const operation = String(patch?.operation || '').trim().toLowerCase();
  const targetHeading = normalizeHeadingTitle(patch?.targetHeading || '');
  const before = toLf(patch?.before ?? '');
  const after = toLf(patch?.after ?? '');

  if (!VALID_PATCH_OPS.has(operation)) {
    return { valid: false, reason: `Unsupported patch operation "${operation}".` };
  }
  if (!targetHeading) {
    return { valid: false, reason: 'Patch is missing targetHeading.' };
  }

  const excludedKey = normalizeHeadingKey(excludedHeading);
  if (excludedKey && normalizeHeadingKey(targetHeading) === excludedKey) {
    return { valid: false, reason: `Refusing to self-patch newly added entry "## ${targetHeading}".` };
  }

  const sections = parseBibleSections(text);
  const matchedSection = findTargetSection(sections, targetHeading);

  if (operation === 'append_section') {
    if (matchedSection) {
      return { valid: false, reason: `Section "${targetHeading}" already exists in file.` };
    }
    const cleanAfter = after.trim();
    if (!cleanAfter) {
      return { valid: false, reason: 'append_section requires non-empty "after" content.' };
    }
    const cleanSectionBody = cleanAfter.replace(
      new RegExp(`^#{1,4}\\s+${targetHeading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n+`, 'i'),
      ''
    ).trim();
    const block = `## ${targetHeading}\n${cleanSectionBody}`;
    const trimmedLen = text.trimEnd().length;
    const prefix = trimmedLen > 0 ? '\n\n' : '';
    const suffix = text.endsWith('\n') ? '\n' : '';
    return {
      valid: true,
      reason: '',
      operation,
      targetHeading,
      startOffset: trimmedLen,
      endOffset: text.length,
      insertText: `${prefix}${block}${suffix}`,
      previewBefore: '(End of file)',
      previewAfter: block
    };
  }

  if (!matchedSection) {
    return { valid: false, reason: `Target section "${targetHeading}" not found in file.` };
  }

  const sectionText = text.slice(matchedSection.startOffset, matchedSection.endOffset);
  const bodyText = text.slice(matchedSection.bodyStartOffset, matchedSection.endOffset);

  if (operation === 'remove_line') {
    const cleanBefore = before.replace(/^\n+|\n+$/g, '');
    if (!cleanBefore.trim()) {
      return { valid: false, reason: 'remove_line requires a non-empty verbatim "before" anchor.' };
    }
    const count = countOccurrences(sectionText, cleanBefore);
    if (count === 0) {
      return { valid: false, reason: `Verbatim "before" line not found inside "${matchedSection.heading}".` };
    }
    if (count > 1) {
      return { valid: false, reason: `Ambiguous "before" line (${count} matches inside "${matchedSection.heading}").` };
    }
    const relIdx = sectionText.indexOf(cleanBefore);
    let startOffset = matchedSection.startOffset + relIdx;
    let endOffset = startOffset + cleanBefore.length;
    // Consume trailing newline (or leading newline if last line in section) to avoid blank gaps
    if (text[endOffset] === '\n') {
      endOffset += 1;
    } else if (startOffset > 0 && text[startOffset - 1] === '\n') {
      startOffset -= 1;
    }
    return {
      valid: true,
      reason: '',
      operation,
      targetHeading: matchedSection.heading,
      startOffset,
      endOffset,
      insertText: '',
      previewBefore: cleanBefore,
      previewAfter: ''
    };
  }

  if (operation === 'replace_line') {
    const cleanBefore = before.replace(/^\n+|\n+$/g, '');
    const cleanAfter = after.replace(/^\n+|\n+$/g, '');
    if (!cleanBefore.trim()) {
      return { valid: false, reason: 'replace_line requires a non-empty verbatim "before" anchor.' };
    }
    if (!cleanAfter.trim()) {
      return { valid: false, reason: 'replace_line requires non-empty "after" replacement text.' };
    }
    if (cleanBefore === cleanAfter) {
      return { valid: false, reason: 'No-op patch (before and after are identical).' };
    }
    const count = countOccurrences(sectionText, cleanBefore);
    if (count === 0) {
      return { valid: false, reason: `Verbatim "before" anchor not found inside "${matchedSection.heading}".` };
    }
    if (count > 1) {
      return { valid: false, reason: `Ambiguous "before" anchor (${count} matches inside "${matchedSection.heading}").` };
    }
    const relIdx = sectionText.indexOf(cleanBefore);
    return {
      valid: true,
      reason: '',
      operation,
      targetHeading: matchedSection.heading,
      startOffset: matchedSection.startOffset + relIdx,
      endOffset: matchedSection.startOffset + relIdx + cleanBefore.length,
      insertText: cleanAfter,
      previewBefore: cleanBefore,
      previewAfter: cleanAfter
    };
  }

  if (operation === 'insert_after') {
    const cleanBefore = before.replace(/^\n+|\n+$/g, '');
    const cleanAfter = after.replace(/^\n+|\n+$/g, '');
    if (!cleanBefore.trim()) {
      return { valid: false, reason: 'insert_after requires a non-empty verbatim "before" anchor.' };
    }
    if (!cleanAfter.trim()) {
      return { valid: false, reason: 'insert_after requires non-empty "after" text.' };
    }
    const count = countOccurrences(sectionText, cleanBefore);
    if (count === 0) {
      return { valid: false, reason: `Verbatim "before" anchor not found inside "${matchedSection.heading}".` };
    }
    if (count > 1) {
      return { valid: false, reason: `Ambiguous "before" anchor (${count} matches inside "${matchedSection.heading}").` };
    }
    const bodyLines = bodyText.split('\n').map((l) => l.trim());
    if (cleanAfter.split('\n').every((l) => l.trim() && bodyLines.includes(l.trim()))) {
      return { valid: false, reason: `Content already exists inside "${matchedSection.heading}" (duplicate).` };
    }
    const relIdx = sectionText.indexOf(cleanBefore);
    const insertPos = matchedSection.startOffset + relIdx + cleanBefore.length;
    return {
      valid: true,
      reason: '',
      operation,
      targetHeading: matchedSection.heading,
      startOffset: insertPos,
      endOffset: insertPos,
      insertText: `\n${cleanAfter}`,
      previewBefore: cleanBefore,
      previewAfter: `${cleanBefore}\n${cleanAfter}`
    };
  }

  if (operation === 'append_bullet') {
    const bullet = normalizeBulletLine(after);
    if (!bullet) {
      return { valid: false, reason: 'append_bullet requires non-empty "after" text.' };
    }
    const existingLines = bodyText.split('\n').map((l) => l.trim());
    const bulletFirstLine = bullet.split('\n')[0].trim();
    if (existingLines.some((l) => l.toLowerCase() === bulletFirstLine.toLowerCase())) {
      return { valid: false, reason: `Identical bullet already exists inside "${matchedSection.heading}" (duplicate).` };
    }

    const cleanBefore = before.replace(/^\n+|\n+$/g, '').trim();
    if (cleanBefore) {
      const count = countOccurrences(sectionText, cleanBefore);
      if (count === 1) {
        const relIdx = sectionText.indexOf(cleanBefore);
        const insertPos = matchedSection.startOffset + relIdx + cleanBefore.length;
        return {
          valid: true,
          reason: '',
          operation,
          targetHeading: matchedSection.heading,
          startOffset: insertPos,
          endOffset: insertPos,
          insertText: `\n${bullet}`,
          previewBefore: cleanBefore,
          previewAfter: `${cleanBefore}\n${bullet}`
        };
      }
      if (count > 1) {
        return { valid: false, reason: `Ambiguous "before" anchor (${count} matches inside "${matchedSection.heading}").` };
      }
      return { valid: false, reason: `Verbatim "before" anchor not found inside "${matchedSection.heading}".` };
    }

    const insertPos = matchedSection.endOffset;
    const prefix = matchedSection.rawBlock.trim().length > 0 ? '\n' : '';
    return {
      valid: true,
      reason: '',
      operation,
      targetHeading: matchedSection.heading,
      startOffset: insertPos,
      endOffset: insertPos,
      insertText: `${prefix}${bullet}`,
      previewBefore: `(End of "${matchedSection.heading}")`,
      previewAfter: bullet
    };
  }

  return { valid: false, reason: `Unsupported patch operation "${operation}".` };
}

/**
 * Applies selected valid patches to file content in descending offset order,
 * preserving original line endings (\r\n vs \n) and rejecting invalid/overlapping patches.
 */
export function applySelectedPatches(content = '', patches = [], selectedIds = null, { excludedHeading = '' } = {}) {
  const eol = detectEol(content);
  const originalLf = toLf(content);
  const selectedSet = Array.isArray(selectedIds)
    ? new Set(selectedIds.map((id) => String(id)))
    : null;

  const validated = [];
  const rejected = [];

  for (let i = 0; i < (patches || []).length; i++) {
    const p = patches[i];
    const id = String(p?.id || `p-${i + 1}`);
    if (selectedSet && !selectedSet.has(id)) {
      continue;
    }
    const check = validateBiblePatch(originalLf, p, { excludedHeading });
    if (!check.valid) {
      rejected.push({ id, targetHeading: p?.targetHeading || '', operation: p?.operation || '', reason: check.reason });
      continue;
    }
    validated.push({ ...p, id, _check: check });
  }

  // Sort descending by startOffset, then reject any overlapping patch ranges
  validated.sort((a, b) => b._check.startOffset - a._check.startOffset);

  let nextLf = originalLf;
  const applied = [];
  let lastAcceptedStart = Infinity;

  for (const item of validated) {
    const { startOffset, endOffset, insertText, operation, targetHeading, previewBefore, previewAfter } = item._check;
    if (endOffset > lastAcceptedStart) {
      rejected.push({
        id: item.id,
        targetHeading,
        operation,
        reason: `Overlaps another selected patch inside "${targetHeading}".`
      });
      continue;
    }
    nextLf = `${nextLf.slice(0, startOffset)}${insertText}${nextLf.slice(endOffset)}`;
    lastAcceptedStart = startOffset;
    applied.push({
      id: item.id,
      targetHeading,
      operation,
      previewBefore,
      previewAfter,
      rationale: item.rationale || ''
    });
  }

  applied.reverse();
  const nextContent = restoreEol(nextLf, eol);
  return {
    nextContent,
    applied,
    rejected,
    changed: nextContent !== String(content || '')
  };
}

/**
 * Extracts newly introduced capitalized entity names from lines added by an approved patch
 * that are not yet in Story Bible characters/locations, ignored entities, or visitedKeys.
 */
export function extractNewlyIntroducedEntities({
  beforeContent = '',
  afterContent = '',
  targetFilePath = '',
  knownCharacterNames = new Set(),
  knownLocationNames = new Set(),
  ignoredEntities = null,
  visitedKeys = new Set()
} = {}) {
  const beforeLines = new Set(
    toLf(beforeContent)
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
  );
  const addedLines = toLf(afterContent)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !beforeLines.has(l));

  if (addedLines.length === 0) return [];

  const lowerKnown = new Set();
  for (const n of knownCharacterNames || []) lowerKnown.add(String(n).toLowerCase());
  for (const n of knownLocationNames || []) lowerKnown.add(String(n).toLowerCase());

  const defaultKind = String(targetFilePath || '').toLowerCase().includes('location')
    ? 'locations'
    : 'characters';

  const discovered = [];
  const seenKeys = new Set();

  // Match capitalized 1-3 word phrases (e.g., "Tessa Solis", "Black Reef Beacon", "Gorrath")
  const phraseRegex = /\b([A-Z][a-zA-Z'-]{2,}(?:\s+[A-Z][a-zA-Z'-]{2,}){0,2})\b/g;

  for (const rawLine of addedLines) {
    // Strip markdown heading hashes, inline @tags, legacy wiki-links, and bold field labels like "- **Relationships:**"
    const cleanLine = rawLine
      .replace(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g, '$1')
      .replace(/@\[([^\]\n]+)\]/g, '$1')
      .replace(/(?<![A-Za-z0-9._%+-])@([A-Za-z0-9_.\-/\\]+\.(?:md|txt)(?:\/[^\s#,;.)\]!?"']+)?(?:#\d+)?)/gi, '')
      .replace(/(?<![A-Za-z0-9._%+-])@([\p{L}\p{N}_-]+)/gu, '$1')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*]\s+/, '')
      .replace(/^\*\*[^*]+:\*\*\s*/, '')
      .trim();

    // If line was itself a brand-new section heading, inspect it directly
    const isHeading = /^#{2,3}\s+/.test(rawLine);
    if (isHeading) {
      const hName = rawLine.replace(/^#{2,3}\s+/, '').trim();
      const hKey = normalizeEntityKey(hName);
      if (hName && hKey && !ENTITY_STOP_WORDS.has(hKey)) {
        const inferredKind = LOCATION_HINT_WORDS.test(hName) ? 'locations' : defaultKind;
        const composite = `${inferredKind}:${hKey}`;
        const alreadyKnown = lowerKnown.has(hKey) || hKey.split(/\s+/).every((t) => lowerKnown.has(t));
        if (!alreadyKnown && !visitedKeys?.has(composite) && !isEntityIgnored(ignoredEntities, inferredKind, hName) && !seenKeys.has(composite)) {
          seenKeys.add(composite);
          discovered.push({ kind: inferredKind, name: hName, key: composite, context: rawLine });
        }
      }
      continue;
    }

    let m;
    phraseRegex.lastIndex = 0;
    while ((m = phraseRegex.exec(cleanLine)) !== null) {
      const rawPhrase = m[1].trim();
      const rawTokens = rawPhrase.split(/\s+/);
      // Trim only leading/trailing stop words (keep titles like "Warden Pell" or "Captain Vance" intact)
      let startIdx = 0;
      let endIdx = rawTokens.length;
      const isTitlePrefix = (w) => /^(?:warden|captain|lord|lady|king|queen|prince|princess|elder|master|sir|mrs|mr|ms|dr)$/i.test(w);
      while (startIdx < endIdx && ENTITY_STOP_WORDS.has(rawTokens[startIdx].toLowerCase()) && !(endIdx - startIdx > 1 && isTitlePrefix(rawTokens[startIdx]))) {
        startIdx++;
      }
      while (endIdx > startIdx && ENTITY_STOP_WORDS.has(rawTokens[endIdx - 1].toLowerCase())) {
        endIdx--;
      }
      const tokens = rawTokens.slice(startIdx, endIdx);
      if (tokens.length === 0) continue;
      if (tokens.length === 1 && ENTITY_STOP_WORDS.has(tokens[0].toLowerCase())) continue;

      const candidateName = tokens.join(' ');
      const candidateKey = normalizeEntityKey(candidateName);
      if (!candidateKey || candidateKey.length < 3) continue;
      if (ENTITY_STOP_WORDS.has(candidateKey)) continue;

      // Skip sentence-initial single common words unless capitalized mid-sentence
      const isAtLineStart = m.index === 0;
      if (isAtLineStart && tokens.length === 1 && !lowerKnown.has(candidateKey)) {
        // Still allow if clearly preceded by a relation marker in original raw line like "**Relationships:** Tessa"
        const hadBoldPrefix = /^\s*(?:[-*]\s+)?\*\*[^*]+:\*\*\s*/.test(rawLine);
        if (!hadBoldPrefix && !LOCATION_HINT_WORDS.test(candidateName)) {
          continue;
        }
      }

      // Skip if already known by full name or any core token matching known characters/locations
      if (lowerKnown.has(candidateKey) || tokens.some((t) => t.length >= 4 && lowerKnown.has(t.toLowerCase()))) {
        continue;
      }

      const inferredKind = LOCATION_HINT_WORDS.test(rawPhrase) || LOCATION_HINT_WORDS.test(candidateName)
        ? 'locations'
        : defaultKind;
      const composite = `${inferredKind}:${candidateKey}`;

      if (visitedKeys?.has(composite) || seenKeys.has(composite)) continue;
      if (isEntityIgnored(ignoredEntities, 'characters', candidateName) || isEntityIgnored(ignoredEntities, 'locations', candidateName)) {
        continue;
      }

      seenKeys.add(composite);
      discovered.push({
        kind: inferredKind,
        name: candidateName,
        key: composite,
        context: rawLine.slice(0, 180)
      });
    }
  }

  return discovered.slice(0, 10);
}
