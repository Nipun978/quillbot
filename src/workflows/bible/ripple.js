import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BIBLE_RIPPLE_PATCH_SYSTEM_PROMPT,
  BIBLE_DELETE_RIPPLE_PATCH_SYSTEM_PROMPT,
  BIBLE_AT_TAG_MIGRATE_SYSTEM_PROMPT
} from '../../llm/prompts.js';
import { createBackup } from '../../config/backupManager.js';
import { syncAllFiles, isIntendedFreeTierFile } from '../../rag/fileSync.js';
import { enforceWorkflowCooldown } from '../../llm/quotaManager.js';
import { resolveSafeWorkspacePath, assertRealPathInsideRoot } from '../../server/workspaceService.js';
import { normalizeBibleEntityKind, parseBibleEntries } from '../../parsers/bibleParser.js';
import {
  parseBibleSections,
  validateBiblePatch,
  applySelectedPatches,
  extractNewlyIntroducedEntities
} from '../../parsers/biblePatcher.js';
import {
  extractInlineTags,
  extractLegacyWikiLinks,
  hasLegacyOkfBoilerplate,
  normalizeLookupKey,
  buildEntityTagIndex,
  buildDeterministicAtTagMigrationPatches,
  normalizeAndAutoTagText
} from '../../parsers/tagParser.js';
import {
  loadIgnoredEntities,
  addIgnoredEntity,
  normalizeEntityKey
} from '../../config/ignoredEntitiesManager.js';
import { isEscapeBack } from '../../ui/uiAdapter.js';

export const CORE_RIPPLE_FILES = [
  'story-bible/characters.md',
  'story-bible/locations.md',
  'story-bible/plot-overview.md',
  'story-bible/world-and-lore.md'
];

export const DEFAULT_MAX_RIPPLE_DEPTH = 3;

const SCAN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'from', 'this', 'into', 'have', 'were',
  'when', 'what', 'will', 'your', 'then', 'than', 'them', 'they', 'their', 'there',
  'been', 'would', 'could', 'should', 'about', 'after', 'before', 'while', 'where',
  'which', 'who', 'not', 'but', 'out', 'off', 'she', 'her', 'his', 'him', 'its',
  'role', 'alignment', 'physical', 'description', 'core', 'motivation', 'arc',
  'relationships', 'key', 'dialogue', 'voice', 'cadence', 'layout', 'landmarks',
  'atmosphere', 'sensory', 'anchors', 'social', 'thematic', 'significance',
  'specified', 'author', 'none', 'entry', 'character', 'location'
]);

function isPaidTier(config = {}) {
  return Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
}

function isReferenceFile(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  return norm.startsWith('story-bible/references/');
}

async function scanStoryBibleMarkdownFiles(dir, cwd) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await scanStoryBibleMarkdownFiles(full, cwd);
      out.push(...sub);
    } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
      const rel = path.relative(cwd, full).replace(/\\/g, '/');
      out.push(rel);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * Lists eligible Story Bible files for ripple updates:
 * - Always includes existing files among the 4 core canon files.
 * - On Paid/Developer tier, also includes custom files under story-bible/
 *   EXCLUDING story-bible/references/** (strictly read-only).
 */
export async function listEligibleRippleFiles(cwd = process.cwd(), config = {}) {
  const paid = isPaidTier(config);
  const bibleDir = path.join(cwd, 'story-bible');
  const allFiles = await scanStoryBibleMarkdownFiles(bibleDir, cwd);
  const coreSet = new Set(CORE_RIPPLE_FILES.map((f) => f.toLowerCase()));

  return allFiles.filter((relPath) => {
    const lower = relPath.toLowerCase();
    if (isReferenceFile(lower)) return false;
    if (coreSet.has(lower)) return true;
    if (paid) return true;
    return isIntendedFreeTierFile(relPath);
  });
}

function extractSearchTerms(entityName = '', entityContent = '') {
  const tokens = new Set();
  const cleanName = String(entityName || '').trim();
  if (cleanName) {
    for (const t of cleanName.toLowerCase().split(/\s+/)) {
      if (t.length >= 3 && !SCAN_STOP_WORDS.has(t)) tokens.add(t);
    }
  }
  const wordMatches = String(entityContent || '').match(/\b[\p{L}\p{N}'-]{4,}\b/gu) || [];
  for (const w of wordMatches) {
    const lower = w.toLowerCase();
    if (!SCAN_STOP_WORDS.has(lower)) tokens.add(lower);
  }
  return {
    fullNameLower: cleanName.toLowerCase(),
    nameTokens: cleanName.toLowerCase().split(/\s+/).filter((t) => t.length >= 3 && !SCAN_STOP_WORDS.has(t)),
    tokens
  };
}

function extractEntityHeadingsFromContent(content = '') {
  const names = new Set();
  const entries = parseBibleEntries(content);
  for (const e of entries) {
    const cleaned = e.name.replace(/\s*\([^)]*\)\s*/g, '').replace(/\*/g, '').trim();
    if (!cleaned) continue;
    names.add(cleaned.toLowerCase());
    const key = normalizeEntityKey(cleaned);
    if (key) names.add(key);
    for (const tok of cleaned.split(/\s+/)) {
      if (tok.length >= 3 && !SCAN_STOP_WORDS.has(tok.toLowerCase())) {
        names.add(tok.toLowerCase());
      }
    }
  }
  return names;
}

async function loadKnownBibleNameSets(cwd) {
  let charsRaw = '';
  let locsRaw = '';
  try { charsRaw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8'); } catch {}
  try { locsRaw = await fs.readFile(path.join(cwd, 'story-bible', 'locations.md'), 'utf8'); } catch {}
  return {
    knownCharacterNames: extractEntityHeadingsFromContent(charsRaw),
    knownLocationNames: extractEntityHeadingsFromContent(locsRaw)
  };
}

function buildMatchNeedles({ entityName = '', deletedId = '', deletedAliases = [] } = {}) {
  const needles = new Set();
  const add = (val) => {
    const s = String(val || '').trim().toLowerCase();
    if (s && s.length >= 3 && !SCAN_STOP_WORDS.has(s)) needles.add(s);
    const base = normalizeLookupKey(val);
    if (base && base.length >= 3 && !SCAN_STOP_WORDS.has(base)) needles.add(base);
  };
  add(entityName);
  if (deletedId) needles.add(String(deletedId).trim().toLowerCase());
  for (const a of deletedAliases || []) add(a);
  return [...needles];
}

async function scanChapterReadOnlyWarnings(cwd, needles = []) {
  const warnings = [];
  if (needles.length === 0) return warnings;

  const projectDir = path.join(cwd, 'project');
  let chDirs = [];
  try {
    const entries = await fs.readdir(projectDir, { withFileTypes: true });
    chDirs = entries
      .filter((e) => e.isDirectory() && /^chapter-\d+$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  } catch {
    return warnings;
  }

  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const needleRes = needles.map((n) => new RegExp(`\\b${escapeRe(n)}\\b`, 'i'));

  for (const chDir of chDirs) {
    for (const fileName of ['plan.md', 'chapter.md']) {
      const relPath = `project/${chDir}/${fileName}`;
      const fullPath = path.join(projectDir, chDir, fileName);
      let raw = '';
      try {
        raw = await fs.readFile(fullPath, 'utf8');
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      let currentBeat = null;
      const beatNums = new Set();
      let matchCount = 0;
      let snippet = '';

      for (const line of lines) {
        const beatComment = line.match(/<!--\s*BEAT\s+(\d+)\s*-->/i);
        if (beatComment) currentBeat = parseInt(beatComment[1], 10);
        const beatHeading = line.match(/^#{2,3}\s*Beat\s+(\d+)\b/i);
        if (beatHeading) currentBeat = parseInt(beatHeading[1], 10);

        if (needleRes.some((re) => re.test(line))) {
          matchCount += 1;
          if (currentBeat !== null) beatNums.add(currentBeat);
          if (!snippet) snippet = line.trim().slice(0, 160);
        }
      }

      if (matchCount > 0) {
        warnings.push({
          filePath: relPath,
          beatNums: [...beatNums].sort((a, b) => a - b),
          matchCount,
          snippet
        });
      }
    }
  }

  return warnings;
}

/**
 * Stage 1 (0 Groq tokens): deterministically ranks eligible Story Bible files
 * and matched sections for mode: 'add' | 'delete' | 'at_tag'.
 * In 'delete' mode, also returns read-only chapterWarnings for plan.md / chapter.md mentions.
 */
export async function scanBibleRippleCandidates({
  cwd = process.cwd(),
  config = {},
  mode = 'add',
  kind = 'characters',
  entityName = '',
  entityContent = '',
  deletedId = '',
  deletedAliases = [],
  deletedLineRange = null,
  vectorStore = null,
  embedder = null,
  reranker = null
} = {}) {
  const normalizedMode = mode === 'okf_tag' ? 'at_tag' : mode;
  const effectiveMode = ['add', 'delete', 'at_tag'].includes(normalizedMode) ? normalizedMode : 'add';
  const eligibleFiles = await listEligibleRippleFiles(cwd, config);

  if (effectiveMode === 'at_tag') {
    const bibleFileRecords = [];
    for (const relPath of eligibleFiles) {
      try {
        const { fullPath } = resolveSafeWorkspacePath(cwd, relPath);
        await assertRealPathInsideRoot(cwd, fullPath);
        const raw = await fs.readFile(fullPath, 'utf8');
        bibleFileRecords.push({ filePath: relPath, content: raw });
      } catch {}
    }
    const index = buildEntityTagIndex(bibleFileRecords);
    const candidates = [];

    for (const rec of bibleFileRecords) {
      const { patches, stats } = buildDeterministicAtTagMigrationPatches(rec.content, index, rec.filePath);
      const sections = parseBibleSections(rec.content).filter((s) => s.level >= 2);
      const matchedSections = Array.from(new Set(patches.map((p) => p.targetHeading))).slice(0, 10);
      const parts = [];
      if (stats.removedLegacyLines > 0) parts.push(`${stats.removedLegacyLines} legacy OKF/link line${stats.removedLegacyLines === 1 ? '' : 's'}`);
      if (stats.fixedHalfTags > 0) parts.push(`${stats.fixedHalfTags} partial tag fix${stats.fixedHalfTags === 1 ? '' : 'es'}`);
      if (stats.removedUnresolved > 0) parts.push(`${stats.removedUnresolved} unresolved tag${stats.removedUnresolved === 1 ? '' : 's'} cleaned`);
      if (stats.addedTags > 0) parts.push(`${stats.addedTags} entit${stats.addedTags === 1 ? 'y' : 'ies'} to tag`);

      candidates.push({
        filePath: rec.filePath,
        score: stats.changedLines * 5 + stats.removedLegacyLines * 3 + stats.fixedHalfTags * 4 + stats.removedUnresolved * 4,
        matchedSections,
        reason: parts.length > 0 ? parts.join(' · ') : 'Already cleanly tagged with canonical @tags',
        defaultSelected: patches.length > 0,
        sectionCount: sections.length
      });
    }
    candidates.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath));
    return {
      mode: 'at_tag',
      trigger: { kind: 'characters', name: 'Convert to @tags', filePath: 'story-bible/' },
      candidates,
      chapterWarnings: []
    };
  }

  const info = normalizeBibleEntityKind(kind);
  const cleanName = String(entityName || '').trim();
  if (!cleanName) {
    throw new Error('Entity name is required to scan related Story Bible files.');
  }

  const { fullNameLower, nameTokens, tokens } = extractSearchTerms(cleanName, entityContent);
  const deleteNeedles = effectiveMode === 'delete'
    ? buildMatchNeedles({ entityName: cleanName, deletedId, deletedAliases })
    : [];
  const entityContentLower = String(entityContent || '').toLowerCase();
  const excludedKey = normalizeEntityKey(cleanName);

  // Best-effort local Hybrid RAG hint (0 Groq tokens)
  const ragScoresByPath = new Map();
  if (effectiveMode === 'add' && embedder && vectorStore && typeof embedder.embedQuery === 'function' && typeof vectorStore.hybridSearch === 'function') {
    try {
      const qText = `${cleanName} ${String(entityContent || '').slice(0, 400)}`.trim();
      const queryVector = await embedder.embedQuery(qText);
      let hits = await vectorStore.hybridSearch({
        queryText: qText,
        queryVector,
        vectorTopK: 12,
        bm25TopK: 12,
        sourceTypes: ['story-bible'],
        authorityTiers: [1],
        isPaid: isPaidTier(config)
      });
      if (reranker && typeof reranker.rerank === 'function' && hits?.length > 0) {
        hits = await reranker.rerank({ queryText: qText, candidates: hits, topK: 8, minScore: 0.02 });
      }
      for (const h of hits || []) {
        const sp = String(h.source_path || '').replace(/\\/g, '/');
        if (!sp || isReferenceFile(sp)) continue;
        ragScoresByPath.set(sp, Math.max(ragScoresByPath.get(sp) || 0, Number(h.score || h.rrf_score || 0.25)));
      }
    } catch {}
  }

  const candidates = [];
  for (const relPath of eligibleFiles) {
    let raw = '';
    try {
      const { fullPath } = resolveSafeWorkspacePath(cwd, relPath);
      await assertRealPathInsideRoot(cwd, fullPath);
      raw = await fs.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }

    const isTriggerFile = relPath.toLowerCase() === info.relPath.toLowerCase();
    const sections = parseBibleSections(raw).filter((s) => {
      if (s.level === 1) return false;
      if (isTriggerFile && effectiveMode === 'add' && normalizeEntityKey(s.heading) === excludedKey) return false;
      return true;
    });

    let score = 0;
    const matchedSections = [];
    const reasons = [];

    for (const sec of sections) {
      const secLower = sec.rawBlock.toLowerCase();
      const secHeadingKey = normalizeEntityKey(sec.heading);
      let secScore = 0;

      if (effectiveMode === 'delete') {
        const hasInlineTagHit = extractInlineTags(sec.rawBlock, { includeStandaloneLines: false }).some((t) => {
          if (t.kind === 'entity' || t.heading) {
            const val = (t.heading || t.target || '').toLowerCase();
            const base = normalizeLookupKey(t.heading || t.target || '');
            if (deleteNeedles.some((n) => val === n || base === n)) return true;
          }
          if (t.filePath && t.line && deletedLineRange && t.filePath.toLowerCase().endsWith(info.relPath.toLowerCase())) {
            if (t.line >= deletedLineRange.startLine && t.line <= deletedLineRange.endLine) return true;
          }
          return false;
        });
        const hasWikiLinkHit = extractLegacyWikiLinks(sec.rawBlock).some((lk) => {
          const lt = lk.target.toLowerCase();
          const lb = normalizeLookupKey(lk.target);
          return deleteNeedles.some((n) => lt === n || lb === n);
        });
        if (hasInlineTagHit) secScore += 14;
        if (hasWikiLinkHit) secScore += 12;
        if (deleteNeedles.some((n) => secLower.includes(n))) secScore += 6;
      } else {
        if (fullNameLower && secLower.includes(fullNameLower)) {
          secScore += 6;
        } else if (nameTokens.some((t) => t.length >= 4 && secLower.includes(t))) {
          secScore += 3;
        }
        if (secHeadingKey && secHeadingKey.length >= 3 && entityContentLower.includes(secHeadingKey)) {
          secScore += 8;
        } else {
          const hTokens = secHeadingKey.split(/\s+/).filter((t) => t.length >= 4 && !SCAN_STOP_WORDS.has(t));
          if (hTokens.some((t) => entityContentLower.includes(t))) {
            secScore += 4;
          }
        }
        let overlap = 0;
        for (const tok of tokens) {
          if (tok.length >= 4 && secLower.includes(tok)) {
            overlap += 1;
            if (overlap >= 4) break;
          }
        }
        if (overlap >= 2) secScore += overlap;
      }

      if (secScore > 0) {
        score += secScore;
        matchedSections.push(sec.heading);
      }
    }

    const ragBoost = ragScoresByPath.get(relPath) || 0;
    if (ragBoost > 0 && score === 0) {
      score += 2;
      reasons.push('Related via local Hybrid RAG');
    } else if (matchedSections.length > 0) {
      reasons.push(`Matches: ${matchedSections.slice(0, 4).join(', ')}`);
    } else {
      reasons.push('Manual check option (no direct mention found)');
    }

    const isCoreEntityFile = relPath.toLowerCase() === 'story-bible/characters.md' || relPath.toLowerCase() === 'story-bible/locations.md';
    if (effectiveMode === 'delete' && score === 0) {
      continue;
    }
    if (score === 0 && !isCoreEntityFile && !CORE_RIPPLE_FILES.map((f) => f.toLowerCase()).includes(relPath.toLowerCase())) {
      continue;
    }

    candidates.push({
      filePath: relPath,
      score,
      matchedSections: matchedSections.slice(0, 8),
      reason: reasons.join(' · '),
      defaultSelected: score >= 3,
      sectionCount: sections.length
    });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.filePath.localeCompare(b.filePath);
  });

  const chapterWarnings = effectiveMode === 'delete'
    ? await scanChapterReadOnlyWarnings(cwd, deleteNeedles)
    : [];

  return {
    mode: effectiveMode,
    trigger: {
      kind: info.kind,
      name: cleanName,
      filePath: info.relPath
    },
    candidates,
    chapterWarnings
  };
}

function buildCompactTargetExcerpt(content = '', matchedSections = [], excludedHeading = '', maxChars = 6500) {
  const excludedKey = normalizeEntityKey(excludedHeading);
  const allSections = parseBibleSections(content).filter((s) => !(excludedKey && normalizeEntityKey(s.heading) === excludedKey));
  if (allSections.length === 0) {
    return String(content || '').slice(0, maxChars);
  }

  const matchedSet = new Set((matchedSections || []).map((h) => normalizeEntityKey(h)));
  const prioritised = allSections.filter((s) => s.level >= 2 && matchedSet.has(normalizeEntityKey(s.heading)));
  const others = allSections.filter((s) => s.level >= 2 && !matchedSet.has(normalizeEntityKey(s.heading)));

  const headingIndex = allSections
    .filter((s) => s.level >= 2)
    .map((s) => `- ${s.heading}`)
    .join('\n');

  const chunks = [];
  let used = headingIndex.length + 120;

  for (const sec of [...prioritised, ...others]) {
    if (used >= maxChars) break;
    const room = maxChars - used;
    const block = sec.rawBlock.length <= room ? sec.rawBlock : `${sec.rawBlock.slice(0, Math.max(0, room - 20))}\n...(truncated)`;
    chunks.push(block);
    used += block.length + 2;
  }

  return `EXISTING SECTION HEADINGS (do not modify excluded trigger heading):\n${headingIndex || '(none)'}\n\nTARGET FILE EXCERPTS (copy "before" anchors VERBATIM from below):\n\n${chunks.join('\n\n')}`;
}

function buildDeterministicDeleteLinkPatches(content = '', needles = [], { deletedRelPath = '', deletedLineRange = null } = {}) {
  const patches = [];
  if (needles.length === 0 && !deletedLineRange) return patches;
  const sections = parseBibleSections(content);
  for (const sec of sections) {
    if (sec.level < 2) continue;
    const lines = sec.rawBlock.split(/\r?\n/);
    for (const line of lines) {
      const isBullet = /^\s*[-*]\s+/.test(line);
      if (!isBullet) continue;
      // Match legacy [[Deleted|...]] link bullets
      if (/^\s*[-*]\s*\[\[/.test(line)) {
        const links = extractLegacyWikiLinks(line);
        const matchesDeleted = links.some((lk) => {
          const lt = lk.target.toLowerCase();
          const lb = normalizeLookupKey(lk.target);
          return needles.some((n) => lt === n || lb === n);
        });
        if (matchesDeleted) {
          patches.push({
            targetHeading: sec.heading,
            operation: 'remove_line',
            before: line,
            after: '',
            rationale: 'Removes dangling legacy wiki-link to deleted entity.'
          });
          continue;
        }
      }
      // Match standalone sub-bullets (`  - @Source rel @Deleted.`) or stale `@file#line` refs
      if (/^\s+[-*]\s+/.test(line) || (deletedLineRange && line.includes('#'))) {
        const tags = extractInlineTags(line, { includeStandaloneLines: false });
        const matchesInline = tags.some((t) => {
          if (t.kind === 'entity' || t.heading) {
            const val = (t.heading || t.target || '').toLowerCase();
            const base = normalizeLookupKey(t.heading || t.target || '');
            if (needles.some((n) => val === n || base === n)) return true;
          }
          if (t.filePath && t.line && deletedLineRange && deletedRelPath && t.filePath.toLowerCase().endsWith(deletedRelPath.toLowerCase())) {
            if (t.line >= deletedLineRange.startLine && t.line <= deletedLineRange.endLine) return true;
          }
          return false;
        });
        if (matchesInline && /^\s+[-*]\s+/.test(line)) {
          patches.push({
            targetHeading: sec.heading,
            operation: 'remove_line',
            before: line,
            after: '',
            rationale: 'Removes dangling inline @tag relationship referencing deleted entity.'
          });
        }
      }
    }
  }
  return patches;
}

function buildDeterministicRemoveLegacyBoilerplatePatches(content = '') {
  const patches = [];
  const sections = parseBibleSections(content);
  for (const sec of sections) {
    if (sec.level < 2) continue;
    const lines = sec.rawBlock.split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (/^(?:[-*]\s*)?\*\*OKF:\*\*/i.test(t) || /^(?:[-*]\s*)?\*\*Links:\*\*/i.test(t) || /^\s*[-*]\s*\[\[[^\]\n]+\]\]\s*$/.test(line)) {
        patches.push({
          targetHeading: sec.heading,
          operation: 'remove_line',
          before: line,
          after: '',
          rationale: 'Removes legacy OKF / wiki-link boilerplate line.'
        });
      }
    }
  }
  return patches;
}

/**
 * Stage 2 (1 sequential 20B call for ONE target file):
 * Supports mode: 'add' | 'delete' | 'at_tag'.
 * In 'delete' mode, merges 0-token deterministic remove_line patches for dangling @tag / [[Deleted|...]] links
 * with surgical LLM prose-cleanup patches.
 * In 'at_tag' mode, deterministically removes legacy - **OKF:** / - **Links:** boilerplate and uses the LLM
 * to weave inline @tags naturally into existing sentences.
 */
export async function proposeBibleFilePatches({
  cwd = process.cwd(),
  config = {},
  groqClient,
  mode = 'add',
  triggerKind = 'characters',
  triggerName = '',
  triggerContent = '',
  deletedId = '',
  deletedAliases = [],
  deletedLineRange = null,
  targetFilePath = '',
  matchedSections = [],
  activeUi = null,
  signal = null,
  onProgress = null
} = {}) {
  const normalizedMode = mode === 'okf_tag' ? 'at_tag' : mode;
  const effectiveMode = ['add', 'delete', 'at_tag'].includes(normalizedMode) ? normalizedMode : 'add';
  const info = effectiveMode === 'at_tag'
    ? { kind: 'characters', relPath: '' }
    : normalizeBibleEntityKind(triggerKind);
  const { fullPath, normalized: relPath } = resolveSafeWorkspacePath(cwd, targetFilePath);
  await assertRealPathInsideRoot(cwd, fullPath);

  if (isReferenceFile(relPath)) {
    throw new Error('story-bible/references/ files are read-only and cannot be auto-patched.');
  }

  const originalContent = await fs.readFile(fullPath, 'utf8');
  const stat = await fs.stat(fullPath);
  const excludedHeading = effectiveMode === 'add' && relPath.toLowerCase() === info.relPath.toLowerCase()
    ? triggerName
    : '';

  const excerpt = buildCompactTargetExcerpt(originalContent, matchedSections, excludedHeading, 6500);

  let systemPrompt = BIBLE_RIPPLE_PATCH_SYSTEM_PROMPT;
  let userPrompt = '';
  let deterministicPatches = [];
  let skipLlmForAtTag = false;

  const eligibleForIndex = await listEligibleRippleFiles(cwd, config);
  const bibleFileRecords = [];
  for (const fp of eligibleForIndex) {
    try {
      const { fullPath: fFull } = resolveSafeWorkspacePath(cwd, fp);
      await assertRealPathInsideRoot(cwd, fFull);
      bibleFileRecords.push({ filePath: fp, content: await fs.readFile(fFull, 'utf8') });
    } catch {}
  }
  const tagIndex = buildEntityTagIndex(bibleFileRecords);

  if (effectiveMode === 'delete') {
    systemPrompt = BIBLE_DELETE_RIPPLE_PATCH_SYSTEM_PROMPT;
    const needles = buildMatchNeedles({ entityName: triggerName, deletedId, deletedAliases });
    deterministicPatches = buildDeterministicDeleteLinkPatches(originalContent, needles, {
      deletedRelPath: info.relPath,
      deletedLineRange
    });
    userPrompt = `DELETED ${info.kind === 'characters' ? 'CHARACTER' : 'LOCATION'} (${info.relPath}):
Name: ${triggerName}
${deletedId ? `Legacy ID: ${deletedId}\n` : ''}${deletedAliases?.length ? `Aliases: ${deletedAliases.join(', ')}\n` : ''}${deletedLineRange ? `Deleted Line Range: ${info.relPath}#${deletedLineRange.startLine}-${deletedLineRange.endLine}\n` : ''}${triggerContent ? `Last Content:\n${String(triggerContent).trim().slice(0, 1400)}\n` : ''}
TARGET FILE TO CLEAN UP: ${relPath}
${excerpt}

Propose ONLY minimal surgical remove_line or replace_line patches in ${relPath} to remove or adjust dangling @tag / [[...]] / #line references to "${triggerName}". If no cleanup is needed, return {"patches": []}.`;
  } else if (effectiveMode === 'at_tag') {
    // 100% deterministic, 0-token, anchor-exact conversion/repair (no LLM hallucinations or partial tags!)
    const det = buildDeterministicAtTagMigrationPatches(originalContent, tagIndex, relPath);
    deterministicPatches = det.patches;
    skipLlmForAtTag = true;
    onProgress?.({
      type: 'status',
      message: `Computed ${deterministicPatches.length} deterministic @tag patch(es) for ${relPath} (0 tokens)…`
    });
  } else {
    userPrompt = `NEWLY ADDED ${info.kind === 'characters' ? 'CHARACTER' : 'LOCATION'} (${info.relPath}):
${String(triggerContent || '').trim().slice(0, 2200)}

TARGET FILE TO INSPECT: ${relPath}
${excerpt}

Propose ONLY minimal, strictly grounded patch operations needed in ${relPath} based on the newly added entry. If none are needed, return {"patches": []}.`;
  }

  const effectiveSignal = signal || activeUi?.signal || null;
  const isPaid = isPaidTier(config);
  const smallModel = groqClient?.resolveModel?.('small') || config?.models?.small || 'openai/gpt-oss-20b';

  let llmRawPatches = [];
  if (!skipLlmForAtTag) {
    onProgress?.({ type: 'status', message: `Inspecting ${relPath} (${effectiveMode})…` });

    if (groqClient?.quotaManager) {
      const cooldownWaitHandler = typeof activeUi?.createCooldownHandler === 'function'
        ? activeUi.createCooldownHandler({ isPaid, model: smallModel, reason: 'cooldown' })
        : async (remaining, total, waitSignal) => {
            for (let s = remaining; s > 0; s--) {
              if (waitSignal?.aborted || effectiveSignal?.aborted) {
                const err = new Error('Ripple check cancelled.');
                err.name = 'AbortError';
                throw err;
              }
              onProgress?.({
                type: 'waiting',
                remaining: s,
                total,
                reason: 'tpm_buffer',
                message: `Rate-limit buffer — inspecting ${relPath} in ${s}s…`
              });
              await new Promise((resolve) => setTimeout(resolve, 1000));
            }
          };

      await enforceWorkflowCooldown({
        groqClient,
        config,
        activeUi: {
          isInteractive: !isPaid,
          signal: effectiveSignal,
          createCooldownHandler: () => cooldownWaitHandler
        },
        modelKey: 'small',
        estimatedTokens: 1500
      });
    }

    if (groqClient && typeof groqClient.jsonCompletion === 'function') {
      const parsed = await groqClient.jsonCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        maxTokens: 1536,
        reasoningEffort: 'low',
        signal: effectiveSignal,
        sessionId: `bible_ripple_${effectiveMode}_${info.kind}`,
        workflow: effectiveMode === 'delete'
          ? 'BIBLE_DELETE_RIPPLE_PATCH'
          : 'BIBLE_RIPPLE_PATCH',
        onRetryWait: (waitSec) => {
          onProgress?.({
            type: 'waiting',
            remaining: waitSec,
            total: waitSec,
            reason: 'rate_limit_429',
            message: `Groq 429 rate limit — retrying ${relPath} in ${waitSec}s…`
          });
        }
      });
      groqClient?.quotaManager?.recordGenerationEnd?.();
      llmRawPatches = Array.isArray(parsed?.patches) ? parsed.patches : [];
    }
  }

  // Sanitize any LLM-proposed patch `after` text in add/delete mode so it never emits half-tags or bogus @words
  const sanitizedLlmPatches = llmRawPatches.map((p) => {
    if (!p || typeof p !== 'object' || !p.after || p.operation === 'remove_line') return p;
    const norm = normalizeAndAutoTagText(String(p.after), tagIndex, {
      filePath: relPath,
      removeLegacyBoilerplate: true,
      stripUnresolvedTags: true
    });
    return { ...p, after: norm.text };
  });

  // Merge deterministic patches first, then deduplicated sanitized LLM patches
  const seenKeys = new Set();
  const rawPatches = [];
  for (const p of [...deterministicPatches, ...sanitizedLlmPatches]) {
    if (!p || typeof p !== 'object') continue;
    const dedupeKey = `${String(p.targetHeading || '').toLowerCase()}::${String(p.operation || '').toLowerCase()}::${String(p.before || '').trim()}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    rawPatches.push(p);
  }

  const patches = [];
  const validPatches = [];
  const rejectedPatches = [];

  for (let i = 0; i < rawPatches.length; i++) {
    const raw = rawPatches[i];
    const id = `p-${i + 1}`;
    const check = validateBiblePatch(originalContent, raw, { excludedHeading });
    const enriched = {
      id,
      targetHeading: check.targetHeading || String(raw.targetHeading || '').trim(),
      operation: String(raw.operation || '').trim().toLowerCase(),
      before: String(raw.before ?? ''),
      after: String(raw.after ?? ''),
      rationale: String(raw.rationale || '').trim(),
      valid: check.valid,
      rejectReason: check.valid ? '' : check.reason,
      previewBefore: check.previewBefore ?? String(raw.before ?? ''),
      previewAfter: check.previewAfter ?? String(raw.after ?? '')
    };
    patches.push(enriched);
    if (check.valid) validPatches.push(enriched);
    else rejectedPatches.push(enriched);
  }

  const previewRes = applySelectedPatches(
    originalContent,
    validPatches,
    validPatches.map((p) => p.id),
    { excludedHeading }
  );

  return {
    mode: effectiveMode,
    targetFilePath: relPath,
    mtimeMs: stat.mtimeMs,
    excludedHeading,
    originalContent,
    patches,
    validPatches,
    rejectedPatches,
    previewFullContent: previewRes.nextContent
  };
}

/**
 * Applies author-approved targeted patches to ONE Story Bible file:
 * - Verifies mtimeMs to guard against stale anchor drift
 * - Creates a timestamped backup in .quillbot/backups/
 * - Writes only the single target file
 * - Runs incremental LanceDB sync
 * - Discovers any newly introduced entity names for recursive hop prompting
 */
export async function applyBibleRippleFile({
  cwd = process.cwd(),
  config = {},
  mode = 'add',
  targetFilePath = '',
  expectedMtimeMs = null,
  patches = [],
  selectedPatchIds = [],
  manualContent = null,
  excludedHeading = '',
  triggerKind = 'characters',
  triggerName = '',
  visitedKeys = [],
  vectorStore = null,
  embedder = null,
  performSync = syncAllFiles
} = {}) {
  const { fullPath, normalized: relPath } = resolveSafeWorkspacePath(cwd, targetFilePath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);

  if (isReferenceFile(relPath)) {
    throw new Error('story-bible/references/ files are read-only and cannot be modified.');
  }

  const originalContent = await fs.readFile(fullPath, 'utf8');
  const stat = await fs.stat(fullPath);

  if (
    expectedMtimeMs !== null &&
    expectedMtimeMs !== undefined &&
    Math.abs(stat.mtimeMs - Number(expectedMtimeMs)) > 1
  ) {
    const err = new Error(`${relPath} was modified on disk after patches were proposed. Please re-inspect this file.`);
    err.status = 409;
    throw err;
  }

  const info = normalizeBibleEntityKind(triggerKind);
  const effectiveExcluded = excludedHeading || (mode === 'add' && relPath.toLowerCase() === info.relPath.toLowerCase() ? triggerName : '');

  let nextContent = originalContent;
  let applied = [];
  let rejected = [];
  let changed = false;

  if (typeof manualContent === 'string' && manualContent.trim().length > 0 && manualContent !== originalContent) {
    nextContent = manualContent.endsWith('\n') ? manualContent : `${manualContent}\n`;
    changed = nextContent !== originalContent;
    applied = changed ? [{ id: 'manual', targetHeading: '(Manual Edit)', operation: 'manual_edit', rationale: 'Edited directly by author.' }] : [];
  } else {
    const res = applySelectedPatches(originalContent, patches, selectedPatchIds, {
      excludedHeading: effectiveExcluded
    });
    nextContent = res.nextContent;
    applied = res.applied;
    rejected = res.rejected;
    changed = res.changed;
  }

  if (!changed) {
    return {
      changed: false,
      filePath: relPath,
      backupPath: null,
      applied: [],
      rejected,
      mtimeMs: stat.mtimeMs,
      newEntities: []
    };
  }

  const backupPath = await createBackup(fullPath, cwd);
  await fs.writeFile(fullPath, nextContent, 'utf8');
  const nextStat = await fs.stat(fullPath);

  if (typeof performSync === 'function' && (performSync !== syncAllFiles || (vectorStore && embedder))) {
    try {
      await performSync({ cwd, vectorStore, embedder, config });
    } catch {}
  }

  const visitedSet = new Set(Array.isArray(visitedKeys) ? visitedKeys : [...(visitedKeys || [])]);
  if (triggerName) {
    visitedSet.add(`${info.kind}:${normalizeEntityKey(triggerName)}`);
  }

  let newEntities = [];
  if (mode === 'add') {
    const { knownCharacterNames, knownLocationNames } = await loadKnownBibleNameSets(cwd);
    const ignoredEntities = await loadIgnoredEntities(cwd);
    newEntities = extractNewlyIntroducedEntities({
      beforeContent: originalContent,
      afterContent: nextContent,
      targetFilePath: relPath,
      knownCharacterNames,
      knownLocationNames,
      ignoredEntities,
      visitedKeys: visitedSet
    });
  }

  return {
    changed: true,
    filePath: relPath,
    backupPath: backupPath ? path.relative(cwd, backupPath).replace(/\\/g, '/') : null,
    applied,
    rejected,
    mtimeMs: nextStat.mtimeMs,
    newEntities
  };
}

/**
 * Interactive CLI / Web Chat orchestrator for opt-in, one-file-at-a-time
 * delete ripple cleanup + read-only chapter/manuscript warnings.
 */
export async function runInteractiveBibleDeleteRippleWorkflow({
  cwd = process.cwd(),
  config = {},
  groqClient,
  vectorStore = null,
  embedder = null,
  reranker = null,
  activeUi,
  triggerKind = 'characters',
  triggerName = '',
  triggerContent = '',
  deletedId = '',
  deletedAliases = []
} = {}) {
  if (!activeUi?.isInteractive || typeof activeUi.select !== 'function' || !triggerName?.trim()) {
    return { skipped: true, appliedFiles: [], skippedFiles: [], chapterWarnings: [] };
  }

  const info = normalizeBibleEntityKind(triggerKind);
  const scanRes = await scanBibleRippleCandidates({
    cwd,
    config,
    mode: 'delete',
    kind: info.kind,
    entityName: triggerName,
    entityContent: triggerContent,
    deletedId,
    deletedAliases,
    vectorStore,
    embedder,
    reranker
  });

  if (scanRes.chapterWarnings.length > 0) {
    const warnLines = scanRes.chapterWarnings
      .map((w) => `  - ${w.filePath} (${w.matchCount} mention${w.matchCount === 1 ? '' : 's'}${w.beatNums.length ? `, Beat ${w.beatNums.join(', ')}` : ''}): "${w.snippet}"`)
      .join('\n');
    activeUi.notify('warn', `\n⚠ Read-only warning — deleted "${triggerName}" is still referenced in manuscript/plan files:\n${warnLines}\n`);
  }

  if (scanRes.candidates.length === 0) {
    activeUi.notify('info', `No remaining Story Bible references found for "${triggerName}".`);
    return { skipped: false, appliedFiles: [], skippedFiles: [], chapterWarnings: scanRes.chapterWarnings };
  }

  const optIn = await activeUi.select({
    message: `Deleted "${triggerName}". Found ${scanRes.candidates.length} Story Bible file(s) with references. Run one-file-at-a-time cleanup review?`,
    choices: [
      { name: 'Yes — review targeted cleanup patches 1 file at a time', value: 'yes' },
      { name: 'No — leave other Story Bible files as-is', value: 'no' }
    ],
    defaultValue: 'no'
  });

  if (isEscapeBack(optIn) || optIn !== 'yes') {
    return { skipped: true, appliedFiles: [], skippedFiles: [], chapterWarnings: scanRes.chapterWarnings };
  }

  const appliedFiles = [];
  const skippedFiles = [];

  for (let i = 0; i < scanRes.candidates.length; i++) {
    const candidate = scanRes.candidates[i];
    const spin = activeUi.spinner(`[${i + 1}/${scanRes.candidates.length}] Checking ${candidate.filePath} for dangling references…`).start();
    let proposal;
    try {
      proposal = await proposeBibleFilePatches({
        cwd,
        config,
        groqClient,
        mode: 'delete',
        triggerKind: info.kind,
        triggerName,
        triggerContent,
        deletedId,
        deletedAliases,
        targetFilePath: candidate.filePath,
        matchedSections: candidate.matchedSections,
        activeUi,
        signal: activeUi.signal
      });
      spin.succeed(`[${i + 1}/${scanRes.candidates.length}] ${candidate.filePath}: ${proposal.validPatches.length} cleanup patch(es).`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      spin.warn(`Skipped ${candidate.filePath}: ${err.message}`);
      skippedFiles.push(candidate.filePath);
      continue;
    }

    if (proposal.validPatches.length === 0) {
      skippedFiles.push(candidate.filePath);
      continue;
    }

    const patchSummaryMd = proposal.validPatches
      .map((p, idx) => `**${idx + 1}. [${p.operation}] \`## ${p.targetHeading}\`**\n- Rationale: ${p.rationale || 'Cleanup dangling reference'}\n- Remove: ${p.previewBefore}${p.previewAfter ? `\n- Add: ${p.previewAfter}` : ''}`)
      .join('\n\n');
    activeUi.printPreview(`--- Delete Cleanup (${i + 1}/${scanRes.candidates.length}): ${candidate.filePath} ---`, patchSummaryMd);

    const review = await activeUi.reviewDraft({
      draftContent: proposal.previewFullContent,
      previousContent: proposal.originalContent,
      targetPath: candidate.filePath,
      itemLabel: `Delete Cleanup (${i + 1}/${scanRes.candidates.length}): ${candidate.filePath}`,
      allowPause: false,
      allowStopRemaining: true,
      patchHunks: proposal.validPatches,
      fileIndex: i + 1,
      totalFiles: scanRes.candidates.length,
      preferredEditor: config.editor,
      quotaManager: groqClient?.quotaManager,
      config,
      model: config.models?.small || 'openai/gpt-oss-20b'
    });

    if (review.action === 'stop') break;
    if (review.action !== 'accept') {
      skippedFiles.push(candidate.filePath);
      continue;
    }

    const selectedPatchIds = Array.isArray(review.selectedPatchIds) && review.selectedPatchIds.length > 0
      ? review.selectedPatchIds
      : proposal.validPatches.map((p) => p.id);
    const manualContent = typeof review.content === 'string' && review.content !== proposal.previewFullContent
      ? review.content
      : null;

    const applyRes = await applyBibleRippleFile({
      cwd,
      config,
      mode: 'delete',
      targetFilePath: candidate.filePath,
      expectedMtimeMs: proposal.mtimeMs,
      patches: proposal.validPatches,
      selectedPatchIds,
      manualContent,
      triggerKind: info.kind,
      triggerName,
      vectorStore,
      embedder
    });
    if (applyRes.changed) {
      appliedFiles.push(applyRes.filePath);
      activeUi.notify('success', `Cleaned ${applyRes.applied.length} reference(s) in ${applyRes.filePath}.`);
      activeUi.emitMeta('files_changed', { paths: [applyRes.filePath] });
    }
  }

  return { skipped: false, appliedFiles, skippedFiles, chapterWarnings: scanRes.chapterWarnings };
}

/**
 * Interactive CLI / Web Chat orchestrator for the opt-in, one-file-at-a-time,
 * author-gated recursive Story Bible ripple workflow.
 */
export async function runInteractiveBibleRippleWorkflow({
  cwd = process.cwd(),
  config = {},
  groqClient,
  vectorStore = null,
  embedder = null,
  reranker = null,
  activeUi,
  triggerKind = 'characters',
  triggerName = '',
  triggerContent = '',
  depth = 0,
  visitedKeys = null,
  maxDepth = DEFAULT_MAX_RIPPLE_DEPTH,
  onQuickAddEntity = null
} = {}) {
  if (!activeUi?.isInteractive || typeof activeUi.select !== 'function' || !groqClient || !triggerName?.trim()) {
    return { skipped: true, appliedFiles: [], skippedFiles: [], stopped: false };
  }

  const info = normalizeBibleEntityKind(triggerKind);
  const visited = visitedKeys instanceof Set ? visitedKeys : new Set(Array.isArray(visitedKeys) ? visitedKeys : []);
  visited.add(`${info.kind}:${normalizeEntityKey(triggerName)}`);

  // Step 1: Explicit author opt-in (NEVER automatic)
  const depthLabel = depth > 0 ? ` (Hop ${depth}/${maxDepth})` : '';
  const optIn = await activeUi.select({
    message: `Added "${triggerName}" to ${info.relPath}${depthLabel}. Check related Story Bible files for targeted updates?`,
    choices: [
      { name: 'Yes — scan related files (0 tokens first, then review 1 file at a time)', value: 'yes' },
      { name: 'No — done for now', value: 'no' }
    ],
    defaultValue: 'no'
  });

  if (isEscapeBack(optIn) || optIn !== 'yes') {
    return { skipped: true, appliedFiles: [], skippedFiles: [], stopped: false };
  }

  // Step 2: 0-token + Local Hybrid RAG candidate scan
  const scanSpin = activeUi.spinner(`Scanning related Story Bible files for "${triggerName}" (0 Groq tokens)…`).start();
  const scanRes = await scanBibleRippleCandidates({
    cwd,
    config,
    kind: info.kind,
    entityName: triggerName,
    entityContent: triggerContent,
    vectorStore,
    embedder,
    reranker
  });
  scanSpin.succeed(`Found ${scanRes.candidates.length} eligible Story Bible file(s).`);

  if (scanRes.candidates.length === 0) {
    activeUi.notify('info', 'No other Story Bible files found to inspect.');
    return { skipped: false, appliedFiles: [], skippedFiles: [], stopped: false };
  }

  // Let author choose which candidate files to inspect
  let selectedCandidates = [];
  if (typeof activeUi.selectChecklist === 'function') {
    const pickedIds = await activeUi.selectChecklist({
      message: `Select Story Bible files to inspect for "${triggerName}" (reviewed 1 file at a time):`,
      items: scanRes.candidates.map((c) => ({
        id: c.filePath,
        label: `${c.filePath} — ${c.reason}`,
        defaultSelected: c.defaultSelected
      }))
    });
    if (isEscapeBack(pickedIds) || !Array.isArray(pickedIds) || pickedIds.length === 0) {
      return { skipped: true, appliedFiles: [], skippedFiles: [], stopped: false };
    }
    const pickedSet = new Set(pickedIds);
    selectedCandidates = scanRes.candidates.filter((c) => pickedSet.has(c.filePath));
  } else {
    const matchedDefaults = scanRes.candidates.filter((c) => c.defaultSelected);
    const modeChoices = [];
    if (matchedDefaults.length > 0) {
      modeChoices.push({
        name: `Inspect matched files (${matchedDefaults.map((c) => path.basename(c.filePath)).join(', ')})`,
        value: 'matched'
      });
    }
    modeChoices.push({
      name: `Inspect all ${scanRes.candidates.length} eligible file(s) sequentially`,
      value: 'all'
    });
    modeChoices.push({ name: 'Pick files one by one', value: 'pick' });
    modeChoices.push({ name: 'Cancel', value: 'cancel' });

    const pickMode = await activeUi.select({
      message: 'Which Story Bible files would you like to check?',
      choices: modeChoices
    });
    if (isEscapeBack(pickMode) || pickMode === 'cancel') {
      return { skipped: true, appliedFiles: [], skippedFiles: [], stopped: false };
    }
    if (pickMode === 'matched') {
      selectedCandidates = matchedDefaults;
    } else if (pickMode === 'all') {
      selectedCandidates = scanRes.candidates;
    } else {
      for (const c of scanRes.candidates) {
        const inc = await activeUi.select({
          message: `Include ${c.filePath}? (${c.reason})`,
          choices: [
            { name: c.defaultSelected ? 'Yes (recommended)' : 'Yes', value: 'yes' },
            { name: 'Skip', value: 'no' }
          ],
          defaultValue: c.defaultSelected ? 'yes' : 'no'
        });
        if (isEscapeBack(inc)) break;
        if (inc === 'yes') selectedCandidates.push(c);
      }
    }
  }

  if (selectedCandidates.length === 0) {
    return { skipped: true, appliedFiles: [], skippedFiles: [], stopped: false };
  }

  // Step 3: Lazy, sequential, one-file-at-a-time proposal & review
  const appliedFiles = [];
  const skippedFiles = [];
  const discoveredEntities = [];
  let stopped = false;

  for (let i = 0; i < selectedCandidates.length; i++) {
    const candidate = selectedCandidates[i];
    const propSpin = activeUi.spinner(`[${i + 1}/${selectedCandidates.length}] Inspecting ${candidate.filePath} for targeted patches…`).start();
    let proposal;
    try {
      proposal = await proposeBibleFilePatches({
        cwd,
        config,
        groqClient,
        triggerKind: info.kind,
        triggerName,
        triggerContent,
        targetFilePath: candidate.filePath,
        matchedSections: candidate.matchedSections,
        activeUi,
        signal: activeUi.signal
      });
      propSpin.succeed(`[${i + 1}/${selectedCandidates.length}] ${candidate.filePath}: ${proposal.validPatches.length} valid patch(es)${proposal.rejectedPatches.length ? `, ${proposal.rejectedPatches.length} rejected` : ''}.`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      propSpin.warn(`Skipped ${candidate.filePath}: ${err.message}`);
      skippedFiles.push(candidate.filePath);
      continue;
    }

    if (proposal.rejectedPatches.length > 0) {
      const rejText = proposal.rejectedPatches.map((r) => `  - [${r.operation}] ${r.targetHeading}: ${r.rejectReason}`).join('\n');
      activeUi.notify('warn', `Rejected anchor patch(es) in ${candidate.filePath}:\n${rejText}`);
    }

    if (proposal.validPatches.length === 0) {
      activeUi.notify('info', `No targeted updates needed for ${candidate.filePath}.`);
      skippedFiles.push(candidate.filePath);
      continue;
    }

    const patchSummaryMd = proposal.validPatches
      .map((p, idx) => `**${idx + 1}. [${p.operation}] \`## ${p.targetHeading}\`**\n- Rationale: ${p.rationale || 'Grounded update'}\n- Before: ${p.previewBefore}\n- After: ${p.previewAfter}`)
      .join('\n\n');
    activeUi.printPreview(`--- Proposed Targeted Patches (${i + 1}/${selectedCandidates.length}): ${candidate.filePath} ---`, patchSummaryMd);

    const review = await activeUi.reviewDraft({
      draftContent: proposal.previewFullContent,
      previousContent: proposal.originalContent,
      targetPath: candidate.filePath,
      itemLabel: `Targeted Updates (${i + 1}/${selectedCandidates.length}): ${candidate.filePath}`,
      allowPause: false,
      allowStopRemaining: true,
      patchHunks: proposal.validPatches,
      fileIndex: i + 1,
      totalFiles: selectedCandidates.length,
      preferredEditor: config.editor,
      quotaManager: groqClient?.quotaManager,
      config,
      model: config.models?.small || 'openai/gpt-oss-20b'
    });

    if (review.action === 'stop') {
      stopped = true;
      break;
    }

    if (review.action !== 'accept') {
      skippedFiles.push(candidate.filePath);
      activeUi.notify('info', `Skipped ${candidate.filePath}.`);
      continue;
    }

    const selectedPatchIds = Array.isArray(review.selectedPatchIds) && review.selectedPatchIds.length > 0
      ? review.selectedPatchIds
      : proposal.validPatches.map((p) => p.id);
    const manualContent = typeof review.content === 'string' && review.content !== proposal.previewFullContent
      ? review.content
      : null;

    const applyRes = await applyBibleRippleFile({
      cwd,
      config,
      targetFilePath: candidate.filePath,
      expectedMtimeMs: proposal.mtimeMs,
      patches: proposal.validPatches,
      selectedPatchIds,
      manualContent,
      excludedHeading: proposal.excludedHeading,
      triggerKind: info.kind,
      triggerName,
      visitedKeys: [...visited],
      vectorStore,
      embedder
    });

    if (applyRes.changed) {
      appliedFiles.push(applyRes.filePath);
      activeUi.notify('success', `Applied ${applyRes.applied.length} targeted patch(es) to ${applyRes.filePath}.`);
      activeUi.emitMeta('files_changed', { paths: [applyRes.filePath] });
      for (const ne of applyRes.newEntities || []) {
        if (!visited.has(ne.key) && !discoveredEntities.some((x) => x.key === ne.key)) {
          discoveredEntities.push(ne);
        }
      }
    } else {
      skippedFiles.push(candidate.filePath);
    }
  }

  // Step 4: Author-gated recursive hop check (capped at maxDepth, cycle-safe)
  if (depth < maxDepth && discoveredEntities.length > 0 && typeof onQuickAddEntity === 'function' && !stopped) {
    for (const ent of discoveredEntities) {
      if (visited.has(ent.key)) continue;
      const choice = await activeUi.select({
        message: `Approved patches introduced "${ent.name}" (${ent.kind === 'characters' ? 'character' : 'location'}). Hop ${depth + 1}/${maxDepth}:`,
        choices: [
          { name: `Quick Add "${ent.name}" to story-bible/${ent.kind}.md & check its related files`, value: 'add' },
          { name: `Dismiss "${ent.name}" (ignore in .quillbot/ignored-entities.json)`, value: 'dismiss' },
          { name: 'Skip for now', value: 'skip' }
        ],
        defaultValue: 'skip'
      });
      if (isEscapeBack(choice) || choice === 'skip') continue;
      if (choice === 'dismiss') {
        await addIgnoredEntity(cwd, { kind: ent.kind, name: ent.name });
        activeUi.notify('info', `Dismissed "${ent.name}".`);
        continue;
      }
      if (choice === 'add') {
        visited.add(ent.key);
        const addedRes = await onQuickAddEntity({
          kind: ent.kind,
          name: ent.name,
          context: ent.context,
          depth: depth + 1,
          visitedKeys: visited
        });
        if (addedRes?.saved) {
          await runInteractiveBibleRippleWorkflow({
            cwd,
            config,
            groqClient,
            vectorStore,
            embedder,
            reranker,
            activeUi,
            triggerKind: ent.kind,
            triggerName: addedRes.name || ent.name,
            triggerContent: addedRes.content || ent.context,
            depth: depth + 1,
            visitedKeys: visited,
            maxDepth,
            onQuickAddEntity
          });
        }
      }
    }
  }

  return {
    skipped: false,
    appliedFiles,
    skippedFiles,
    discoveredEntities,
    stopped
  };
}
