import fs from 'node:fs/promises';
import path from 'node:path';
import {
  LEARN_AUTHOR_TASTE_SYSTEM_PROMPT,
  buildAuthorTasteContext
} from '../llm/prompts.js';
import { truncateAtSentenceBoundary } from './configManager.js';
import { syncAllFiles } from '../rag/fileSync.js';
import { isPaidTier } from '../llm/tierPolicy.js';

export const AUTHOR_TASTE_REL_PATH = '.quillbot/author-taste.md';
export const TASTE_UNDO_REL_PATH = '.quillbot/.taste-undo.json';
export const TASTE_SCOPES = ['writing', 'planning'];
export const EMPTY_LOG_PLACEHOLDER = '- (No edit lessons recorded yet.)';
const MAX_LOG_ENTRIES = 40;
const MAX_UNDO_SNAPSHOTS = 15;
const MAX_RECENT_EXACT_CHANGES = 3;
const MAX_RECENT_EXACT_CHANGES_WORDS = 180;
const ALLOWED_CHANGE_CATEGORIES = new Set([
  'Dialogue',
  'Imagery',
  'Prose',
  'Pacing',
  'Action',
  'Structure',
  'Other'
]);
const tasteLocks = new Map();

async function withTasteLock(cwd = process.cwd(), fn) {
  const key = path.resolve(cwd);
  const prev = tasteLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  tasteLocks.set(key, next);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (tasteLocks.get(key) === next) {
      tasteLocks.delete(key);
    }
  }
}

export const DEFAULT_WRITING_PROFILE_PLACEHOLDER = `#### Creative Intent & Narrative Direction
- (Learns what the author is trying to achieve as they edit chapter manuscripts.)

#### Prose, Diction & Dialogue Taste
- (Learns preferred sentence rhythm, tone, sensory restraint, and dialogue cadence.)

#### Pacing & Structural Preferences
- (Learns preferred scene pacing, transitions, and beat structure.)

#### Avoidances & Anti-Patterns
- (Learns patterns, clichés, or phrasings the author consistently removes or corrects.)`;

export const DEFAULT_PLANNING_PROFILE_PLACEHOLDER = `#### Scene Structure & Beat Granularity
- (Learns how granularly and chronologically the author structures chapter plans and beats.)

#### Pacing, Clarity & Planning Constraints
- (Learns planning tone, dialogue-tagging discipline, and constraint priorities from planning feedback.)

#### Avoidances & Anti-Patterns
- (Learns planning habits or speculative additions the author rejects during plan reviews.)`;

export const DEFAULT_AUTHOR_TASTE_TEMPLATE = `# Author Taste & Creative Intent Profile

## Writing Taste
### Learned Taste Profile
${DEFAULT_WRITING_PROFILE_PLACEHOLDER}

### Edit Lessons Log
${EMPTY_LOG_PLACEHOLDER}

## Planning Taste
### Learned Taste Profile
${DEFAULT_PLANNING_PROFILE_PLACEHOLDER}

### Edit Lessons Log
${EMPTY_LOG_PLACEHOLDER}
`;

export function resolveTasteScope(changeKind = '', explicitScope = '') {
  const explicit = String(explicitScope || '').trim().toLowerCase();
  if (explicit === 'planning' || explicit === 'writing') return explicit;
  return /^plan_/i.test(String(changeKind || '').trim()) ? 'planning' : 'writing';
}

export function getAuthorTastePath(cwd = process.cwd()) {
  return path.join(cwd, '.quillbot', 'author-taste.md');
}

function isPlaceholderOnlyProfile(sectionText = '') {
  const lines = String(sectionText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '));
  if (lines.length === 0) return true;
  return lines.every((l) => /^\-\s*\(Learns\b/i.test(l));
}

function hasScopedHeadings(rawMarkdown = '') {
  return /^##\s+(Writing Taste|Planning Taste)\b/im.test(String(rawMarkdown || ''));
}

export function extractScopeBlock(rawMarkdown = '', scope = 'writing') {
  const raw = String(rawMarkdown || '');
  if (!raw.trim()) return '';
  const targetScope = scope === 'planning' ? 'planning' : 'writing';

  if (!hasScopedHeadings(raw)) {
    // Backward compatibility: legacy flat author-taste.md belongs to writing taste only
    return targetScope === 'writing' ? raw.trim() : '';
  }

  const headingRegex = targetScope === 'planning'
    ? /^##\s+Planning Taste\s*$/im
    : /^##\s+Writing Taste\s*$/im;
  const startMatch = headingRegex.exec(raw);
  if (!startMatch) return '';

  const afterHeaderIdx = startMatch.index + startMatch[0].length;
  const remainder = raw.slice(afterHeaderIdx);
  const nextTopHeadingMatch = /\n##\s+(?:Writing Taste|Planning Taste)\b/i.exec(remainder);
  const block = nextTopHeadingMatch
    ? remainder.slice(0, nextTopHeadingMatch.index)
    : remainder;
  return block.trim();
}

export function extractProfileSection(rawMarkdown = '', scope = 'writing') {
  const scopeBlock = extractScopeBlock(rawMarkdown, scope);
  if (!scopeBlock) return '';

  const match = scopeBlock.match(/#{2,3}\s+Learned Taste Profile\s*\n([\s\S]*?)(?=\n#{2,3}\s+Edit Lessons Log|$)/i);
  const body = match ? match[1].trim() : scopeBlock.trim();
  if (!body || isPlaceholderOnlyProfile(body)) {
    return '';
  }
  const words = body.split(/\s+/).filter(Boolean);
  if (words.length > 260) {
    return truncateAtSentenceBoundary(body, 250);
  }
  return body;
}

export async function loadAuthorTasteProfile(cwd = process.cwd(), scope = 'writing') {
  try {
    const raw = await fs.readFile(getAuthorTastePath(cwd), 'utf8');
    return extractProfileSection(raw, scope);
  } catch {
    return '';
  }
}

export function countChangedWords(beforeText = '', afterText = '') {
  const tokenize = (str) =>
    String(str || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s']/gu, ' ')
      .split(/\s+/)
      .filter(Boolean);

  const a = tokenize(beforeText);
  const b = tokenize(afterText);
  if (a.length === 0 && b.length === 0) return 0;

  const freqA = new Map();
  for (const w of a) freqA.set(w, (freqA.get(w) || 0) + 1);
  const freqB = new Map();
  for (const w of b) freqB.set(w, (freqB.get(w) || 0) + 1);

  const allWords = new Set([...freqA.keys(), ...freqB.keys()]);
  let diffSum = 0;
  for (const w of allWords) {
    diffSum += Math.abs((freqA.get(w) || 0) - (freqB.get(w) || 0));
  }
  // Each replaced word adds 1 removal + 1 addition; divide by 2 rounded up
  return Math.ceil(diffSum / 2);
}

export function computeCompactDiff(beforeText = '', afterText = '', maxChars = 1800) {
  const aLines = String(beforeText || '').replace(/\r\n/g, '\n').split('\n');
  const bLines = String(afterText || '').replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < aLines.length && prefix < bLines.length && aLines[prefix] === bLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < aLines.length - prefix &&
    suffix < bLines.length - prefix &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const removed = aLines.slice(prefix, aLines.length - suffix);
  const added = bLines.slice(prefix, bLines.length - suffix);

  if (removed.length === 0 && added.length === 0) {
    return { diffText: '', changedWords: 0 };
  }

  const changedWords = countChangedWords(removed.join(' '), added.join(' '));
  const contextBefore = aLines.slice(Math.max(0, prefix - 2), prefix).map((l) => `  ${l}`);
  const contextAfter = bLines.slice(bLines.length - suffix, Math.min(bLines.length, bLines.length - suffix + 2)).map((l) => `  ${l}`);

  const lines = [
    ...contextBefore,
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
    ...contextAfter
  ];

  let diffText = lines.join('\n').trim();
  if (diffText.length > maxChars) {
    diffText = `${diffText.slice(0, maxChars)}\n... (diff truncated)`;
  }
  return { diffText, changedWords };
}

function parseTasteJson(rawText = '') {
  let clean = String(rawText || '').trim();
  if (!clean) return null;
  if (clean.includes('</think>')) {
    clean = clean.slice(clean.indexOf('</think>') + 8).trim();
  }
  const fenceMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    clean = fenceMatch[1].trim();
  }
  const firstBrace = clean.indexOf('{');
  const lastBrace = clean.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    clean = clean.slice(firstBrace, lastBrace + 1);
  }
  try {
    return JSON.parse(clean);
  } catch {
    return null;
  }
}

function clampSnippetWords(text = '', maxWords = 28) {
  const clean = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s*->\s*/g, ' → ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const words = clean.split(' ').filter(Boolean);
  if (words.length <= maxWords) return clean;
  return `${words.slice(0, maxWords).join(' ')}...`;
}

function normalizeChangeCategory(rawCategory = '') {
  const candidate = String(rawCategory || '').trim();
  if (!candidate) return 'Prose';
  for (const allowed of ALLOWED_CHANGE_CATEGORIES) {
    if (allowed.toLowerCase() === candidate.toLowerCase()) {
      return allowed;
    }
  }
  if (/vocab|diction|word|voice|style/i.test(candidate)) return 'Prose';
  if (/visual|sensory|metaphor|setting|atmosphere/i.test(candidate)) return 'Imagery';
  if (/speech|conversation|tag/i.test(candidate)) return 'Dialogue';
  if (/tempo|rhythm|flow|speed/i.test(candidate)) return 'Pacing';
  return 'Other';
}

export function sanitizeExactChanges(rawChanges = [], hasDiff = false) {
  if (!hasDiff || !Array.isArray(rawChanges)) return [];
  const results = [];
  for (const item of rawChanges) {
    if (!item || typeof item !== 'object') continue;
    const before = clampSnippetWords(item.before || '', 28);
    const after = clampSnippetWords(item.after || '', 28);
    if (!before || !after || before === after) continue;
    results.push({
      category: normalizeChangeCategory(item.category),
      before,
      after
    });
    if (results.length >= 3) break;
  }
  return results;
}

function extractEntriesFromScopeRaw(scopeBlock = '') {
  if (!scopeBlock) return [];
  const logIdx = scopeBlock.search(/#{2,3}\s+Edit Lessons Log/i);
  if (logIdx === -1) return [];
  const logBody = scopeBlock.slice(logIdx).replace(/^#{2,3}\s+Edit Lessons Log\s*\n?/i, '').trim();
  if (!logBody) return [];
  return logBody
    .split(/(?=^#{3,4}\s+)/m)
    .map((e) => e.trim().replace(/^###\s+/m, '#### '))
    .filter((e) => e && !/^\-\s*\(No edit lessons recorded yet\b/i.test(e));
}

export function isPlanningLogEntry(entryMarkdown = '') {
  const headerMatch = String(entryMarkdown || '').match(/^#{3,4}\s+\[[^\]]+\]\s+(.+)$/m);
  if (!headerMatch) return false;
  const sourceLabel = headerMatch[1].trim();
  return /(?:^|\/)plan\.(?:md|txt)\b|\bplan_[a-z_]*(?:retry_feedback|review_edit)\b/i.test(sourceLabel);
}

export function parseExistingLogEntries(rawMarkdown = '', scope = 'writing') {
  const raw = String(rawMarkdown || '');
  if (!raw.trim()) return [];
  const targetScope = scope === 'planning' ? 'planning' : 'writing';

  const writingRawEntries = extractEntriesFromScopeRaw(extractScopeBlock(raw, 'writing'));
  const planningRawEntries = extractEntriesFromScopeRaw(extractScopeBlock(raw, 'planning'));

  const misplacedPlanning = writingRawEntries.filter((e) => isPlanningLogEntry(e));
  const cleanWritingEntries = writingRawEntries.filter((e) => !isPlanningLogEntry(e));

  if (targetScope === 'writing') {
    return cleanWritingEntries;
  }

  const seen = new Set(planningRawEntries);
  const combinedPlanning = [...planningRawEntries];
  for (const legacyPlanEntry of misplacedPlanning) {
    if (!seen.has(legacyPlanEntry)) {
      seen.add(legacyPlanEntry);
      combinedPlanning.push(legacyPlanEntry);
    }
  }
  return combinedPlanning;
}

export function parseLogEntryStructured(entryMarkdown = '') {
  const text = String(entryMarkdown || '').trim();
  if (!text) return null;
  const headerMatch = text.match(/^#{3,4}\s+\[([^\]]+)\]\s+(.+?)(?:\s*<!--\s*lesson:[^>]+-->)?\s*$/m);
  const date = headerMatch ? headerMatch[1].trim() : '';
  const source = headerMatch ? headerMatch[2].trim() : '';
  const intentMatch = text.match(/-\s+\*\*Trying to Achieve:\*\*\s*(.+)/i);
  const lessonMatch = text.match(/-\s+\*\*Taste Lesson:\*\*\s*(.+)/i);

  const exactChanges = [];
  const changeLineRegex = /^\s*-\s+\*\*\[([^\]]+)\]\*\*\s+(?:Before:\s+(.+?)\s+->\s+After:\s+(.+)|"([^"\n]+)"\s*->\s*"([^"\n]+)")$/gm;
  let match;
  while ((match = changeLineRegex.exec(text)) !== null) {
    const before = (match[2] ?? match[4] ?? '').trim();
    const after = (match[3] ?? match[5] ?? '').trim();
    if (!before || !after) continue;
    exactChanges.push({
      category: normalizeChangeCategory(match[1]),
      before,
      after
    });
  }

  return {
    date,
    source,
    intent: intentMatch ? intentMatch[1].trim() : '',
    tasteLesson: lessonMatch ? lessonMatch[1].trim() : '',
    exactChanges,
    raw: text
  };
}

export function extractRecentExactChanges(
  rawMarkdown = '',
  scope = 'writing',
  limit = MAX_RECENT_EXACT_CHANGES,
  maxTotalWords = MAX_RECENT_EXACT_CHANGES_WORDS
) {
  const entries = parseExistingLogEntries(rawMarkdown, scope);
  if (entries.length === 0) return [];

  const selected = [];
  let runningWords = 0;

  for (const rawEntry of entries) {
    const parsed = parseLogEntryStructured(rawEntry);
    if (!parsed || parsed.exactChanges.length === 0) continue;

    const entryText = [
      parsed.tasteLesson,
      ...parsed.exactChanges.map((c) => `${c.category} ${c.before} ${c.after}`)
    ].join(' ');
    const entryWords = entryText.split(/\s+/).filter(Boolean).length;

    if (selected.length > 0 && runningWords + entryWords > maxTotalWords) {
      break;
    }

    selected.push(parsed);
    runningWords += entryWords;
    if (selected.length >= limit) break;
  }

  return selected;
}

function normalizeScopeProfileMarkdown(profileMd = '', fallback = '') {
  let clean = String(profileMd || '').trim();
  if (!clean) return fallback;
  clean = clean.replace(/^#{1,3}\s*Learned Taste Profile\s*\n+/i, '').trim();
  // Ensure profile subheadings stay #### so top-level ## Writing Taste / ## Planning Taste stay unambiguous
  clean = clean.replace(/^#{2,3}\s+(?!Edit Lessons Log\b)(.+)$/gm, '#### $1').trim();
  const profileWords = clean.split(/\s+/).filter(Boolean);
  if (profileWords.length > 240) {
    clean = truncateAtSentenceBoundary(clean, 220);
  }
  return clean || fallback;
}

function formatScopeSection({ scope = 'writing', profileSection = '', entries = [] } = {}) {
  const heading = scope === 'planning' ? '## Planning Taste' : '## Writing Taste';
  const defaultPlaceholder = scope === 'planning'
    ? DEFAULT_PLANNING_PROFILE_PLACEHOLDER
    : DEFAULT_WRITING_PROFILE_PLACEHOLDER;
  const profileBody = profileSection && profileSection.trim() ? profileSection.trim() : defaultPlaceholder;
  const logBody = entries.length > 0 ? entries.join('\n\n') : EMPTY_LOG_PLACEHOLDER;
  return `${heading}\n### Learned Taste Profile\n${profileBody}\n\n### Edit Lessons Log\n${logBody}\n`;
}

export async function ensureAuthorTasteFile(cwd = process.cwd()) {
  const filePath = getAuthorTastePath(cwd);
  try {
    await fs.access(filePath);
  } catch {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, DEFAULT_AUTHOR_TASTE_TEMPLATE, 'utf8');
  }
  return filePath;
}

export async function learnFromAuthorChange({
  cwd = process.cwd(),
  groqClient,
  vectorStore = null,
  embedder = null,
  config = {},
  sourcePath = '',
  changeKind = 'edit',
  scope = '',
  beforeContent = '',
  afterContent = '',
  feedbackText = '',
  contextLabel = '',
  signal = null,
  onRetryWait = undefined
} = {}) {
  if (config?.generation?.enableTasteLearning === false) {
    return { learned: false, reason: 'disabled' };
  }
  if (!groqClient || typeof groqClient.chatCompletion !== 'function') {
    return { learned: false, reason: 'no_client' };
  }

  const targetScope = resolveTasteScope(changeKind, scope);
  const cleanFeedback = String(feedbackText || '').trim();
  const { diffText, changedWords } = computeCompactDiff(beforeContent, afterContent);
  const minWords = changeKind === 'ide_save' || changeKind === 'manual_save'
    ? 8
    : changeKind === 'inline_assist_approve'
      ? 4
      : 8;

  if (!cleanFeedback && changedWords < minWords) {
    return { learned: false, reason: 'below_threshold', changedWords };
  }
  if (!diffText && !cleanFeedback) {
    return { learned: false, reason: 'empty_change' };
  }

  const currentProfile = await loadAuthorTasteProfile(cwd, targetScope);
  const targetLabel = sourcePath || contextLabel || changeKind;

  const userPrompt = `Taste Scope: ${targetScope}
Source / Context: ${targetLabel} (${changeKind})

Current Author ${targetScope === 'planning' ? 'Planning' : 'Writing'} Taste Profile:
${currentProfile || '(Empty — no learned preferences yet for this scope)'}

${diffText ? `Author Edit Diff (Before vs After):\n${diffText}\n` : ''}${cleanFeedback ? `Author Explicit Revision Feedback:\n"${cleanFeedback}"\n` : ''}
Analyze what the author was trying to achieve, extract generalizable craft lessons, and${diffText ? ' extract up to 3 verbatim categorized exactChanges pairs from the diff.' : ' set exactChanges to [] because no direct text diff is present.'} Return JSON only.`;

  let rawResponse = '';
  try {
    rawResponse = await groqClient.chatCompletion({
      model: 'small',
      messages: [
        { role: 'system', content: LEARN_AUTHOR_TASTE_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.1,
      maxTokens: 1024,
      reasoningEffort: 'low',
      sessionId: 'taste_learning',
      workflow: 'LEARN_AUTHOR_TASTE',
      ...(signal ? { signal } : {}),
      ...(onRetryWait !== undefined ? { onRetryWait } : {})
    });
  } catch (err) {
    return { learned: false, reason: 'llm_error', error: err.message };
  }

  const parsed = parseTasteJson(rawResponse);
  if (!parsed) {
    return { learned: false, reason: 'parse_error' };
  }
  if (parsed.shouldRecord === false || (!parsed.intent && !parsed.tasteLesson)) {
    return { learned: false, reason: 'not_meaningful' };
  }

  const intent = String(parsed.intent || '').trim();
  const tasteLesson = String(parsed.tasteLesson || '').trim();
  const exactChanges = sanitizeExactChanges(parsed.exactChanges, Boolean(diffText));
  const dateStr = new Date().toISOString().slice(0, 10);

  const fallbackProfile = currentProfile || (
    targetScope === 'planning'
      ? DEFAULT_PLANNING_PROFILE_PLACEHOLDER
      : DEFAULT_WRITING_PROFILE_PLACEHOLDER
  );
  const nextProfileSection = normalizeScopeProfileMarkdown(parsed.updatedProfileMarkdown, fallbackProfile);
  const lessonId = `taste-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let entryMarkdown = '';

  await withTasteLock(cwd, async () => {
    const tastePath = getAuthorTastePath(cwd);
    await fs.mkdir(path.dirname(tastePath), { recursive: true });
    let existingRaw = '';
    let hadFile = false;
    try {
      existingRaw = await fs.readFile(tastePath, 'utf8');
      hadFile = true;
    } catch {}

    // Persist undo snapshot before mutating author-taste.md
    const undoPath = path.join(cwd, TASTE_UNDO_REL_PATH);
    let snapshots = [];
    try {
      const undoRaw = await fs.readFile(undoPath, 'utf8');
      const parsedUndo = JSON.parse(undoRaw);
      if (Array.isArray(parsedUndo)) snapshots = parsedUndo;
    } catch {}
    snapshots.unshift({
      lessonId,
      scope: targetScope,
      sourcePath: targetLabel,
      hadFile,
      previousContent: existingRaw,
      createdAt: new Date().toISOString()
    });
    snapshots = snapshots.slice(0, MAX_UNDO_SNAPSHOTS);
    await fs.writeFile(undoPath, JSON.stringify(snapshots, null, 2), 'utf8');

    const otherScope = targetScope === 'planning' ? 'writing' : 'planning';
    const existingOtherProfile = extractProfileSection(existingRaw, otherScope);
    const existingOtherEntries = parseExistingLogEntries(existingRaw, otherScope);
    const existingTargetEntries = parseExistingLogEntries(existingRaw, targetScope);

    const exactChangeLines = exactChanges.length > 0
      ? `\n- **Exact Changes:**\n${exactChanges.map((c) => `  - **[${c.category}]** Before: ${c.before} -> After: ${c.after}`).join('\n')}`
      : '';
    const sourceSuffix = targetScope === 'planning' && !String(targetLabel).includes(changeKind)
      ? ` (${changeKind})`
      : '';
    const newEntry = `#### [${dateStr}] ${targetLabel}${sourceSuffix} <!-- lesson:${lessonId} -->\n- **Trying to Achieve:** ${intent || 'Refined creative direction.'}\n- **Taste Lesson:** ${tasteLesson || 'Applied authorial craft preference.'}${exactChangeLines}`;
    entryMarkdown = newEntry;
    const updatedTargetEntries = [newEntry, ...existingTargetEntries].slice(0, MAX_LOG_ENTRIES);

    const writingBlock = targetScope === 'writing'
      ? formatScopeSection({ scope: 'writing', profileSection: nextProfileSection, entries: updatedTargetEntries })
      : formatScopeSection({ scope: 'writing', profileSection: existingOtherProfile, entries: existingOtherEntries });

    const planningBlock = targetScope === 'planning'
      ? formatScopeSection({ scope: 'planning', profileSection: nextProfileSection, entries: updatedTargetEntries })
      : formatScopeSection({ scope: 'planning', profileSection: existingOtherProfile, entries: existingOtherEntries });

    const finalDoc = `# Author Taste & Creative Intent Profile\n\n${writingBlock}\n${planningBlock}`;
    await fs.writeFile(tastePath, finalDoc, 'utf8');
  });

  if (vectorStore && embedder) {
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
    } catch {
      // Non-fatal if RAG sync fails
    }
  }

  return {
    learned: true,
    lessonId,
    scope: targetScope,
    path: AUTHOR_TASTE_REL_PATH,
    sourcePath: targetLabel,
    intent,
    tasteLesson,
    exactChanges,
    entryMarkdown,
    changedWords
  };
}

export async function updateTasteEntry({
  cwd = process.cwd(),
  lessonId,
  scope = 'writing',
  intent = undefined,
  tasteLesson = undefined,
  exactChanges = null,
  vectorStore = null,
  embedder = null,
  config = {}
} = {}) {
  if (!lessonId) {
    return { updated: false, reason: 'missing_lesson_id' };
  }
  const targetScope = scope === 'planning' ? 'planning' : 'writing';
  let found = false;

  await withTasteLock(cwd, async () => {
    const tastePath = getAuthorTastePath(cwd);
    let existingRaw = '';
    try {
      existingRaw = await fs.readFile(tastePath, 'utf8');
    } catch {
      return;
    }

    const otherScope = targetScope === 'planning' ? 'writing' : 'planning';
    const targetProfile = extractProfileSection(existingRaw, targetScope);
    const otherProfile = extractProfileSection(existingRaw, otherScope);
    const targetEntries = parseExistingLogEntries(existingRaw, targetScope);
    const otherEntries = parseExistingLogEntries(existingRaw, otherScope);

    const marker = `<!-- lesson:${lessonId} -->`;
    const updatedTargetEntries = targetEntries.map((entry) => {
      if (!entry.includes(marker)) return entry;
      found = true;
      const parsed = parseLogEntryStructured(entry) || {};
      const headerLine = entry.split(/\r?\n/)[0];
      const nextIntent = String(intent !== undefined ? intent : parsed.intent || '').trim();
      const nextLesson = String(tasteLesson !== undefined ? tasteLesson : parsed.tasteLesson || '').trim();
      const nextChanges = Array.isArray(exactChanges)
        ? sanitizeExactChanges(exactChanges, true)
        : (parsed.exactChanges || []);
      const changeLines = nextChanges.length > 0
        ? `\n- **Exact Changes:**\n${nextChanges.map((c) => `  - **[${c.category}]** Before: ${c.before} -> After: ${c.after}`).join('\n')}`
        : '';
      return `${headerLine}\n- **Trying to Achieve:** ${nextIntent || 'Refined creative direction.'}\n- **Taste Lesson:** ${nextLesson || 'Applied authorial craft preference.'}${changeLines}`;
    });

    if (!found) return;

    const writingBlock = targetScope === 'writing'
      ? formatScopeSection({ scope: 'writing', profileSection: targetProfile, entries: updatedTargetEntries })
      : formatScopeSection({ scope: 'writing', profileSection: otherProfile, entries: otherEntries });
    const planningBlock = targetScope === 'planning'
      ? formatScopeSection({ scope: 'planning', profileSection: targetProfile, entries: updatedTargetEntries })
      : formatScopeSection({ scope: 'planning', profileSection: otherProfile, entries: otherEntries });

    await fs.writeFile(tastePath, `# Author Taste & Creative Intent Profile\n\n${writingBlock}\n${planningBlock}`, 'utf8');
  });

  if (!found) {
    return { updated: false, reason: 'not_found' };
  }

  if (vectorStore && embedder) {
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
    } catch {}
  }

  return {
    updated: true,
    lessonId,
    scope: targetScope,
    path: AUTHOR_TASTE_REL_PATH,
    intent,
    tasteLesson,
    exactChanges: Array.isArray(exactChanges) ? sanitizeExactChanges(exactChanges, true) : undefined
  };
}

export async function undoLastTasteLesson({
  cwd = process.cwd(),
  lessonId = '',
  vectorStore = null,
  embedder = null,
  config = {}
} = {}) {
  let undone = null;

  await withTasteLock(cwd, async () => {
    const undoPath = path.join(cwd, TASTE_UNDO_REL_PATH);
    let snapshots = [];
    try {
      const undoRaw = await fs.readFile(undoPath, 'utf8');
      const parsed = JSON.parse(undoRaw);
      if (Array.isArray(parsed)) snapshots = parsed;
    } catch {
      return;
    }
    if (snapshots.length === 0) return;

    const idx = lessonId
      ? snapshots.findIndex((s) => s.lessonId === lessonId)
      : 0;
    if (idx === -1) return;

    undone = snapshots[idx];
    snapshots.splice(idx, 1);

    const tastePath = getAuthorTastePath(cwd);
    if (undone.hadFile) {
      await fs.mkdir(path.dirname(tastePath), { recursive: true });
      await fs.writeFile(tastePath, undone.previousContent || DEFAULT_AUTHOR_TASTE_TEMPLATE, 'utf8');
    } else {
      await fs.writeFile(tastePath, DEFAULT_AUTHOR_TASTE_TEMPLATE, 'utf8');
    }
    await fs.writeFile(undoPath, JSON.stringify(snapshots, null, 2), 'utf8');
  });

  if (!undone) {
    return { undone: false, reason: 'no_snapshot' };
  }

  if (vectorStore && embedder) {
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
    } catch {}
  }

  return {
    undone: true,
    lessonId: undone.lessonId,
    scope: undone.scope,
    path: AUTHOR_TASTE_REL_PATH
  };
}

function chunkMatchesScope(chunk = {}, scope = 'writing') {
  const title = String(chunk.section_title || '');
  const text = String(chunk.text || '');
  const combined = `${title}\n${text}`;
  const isPlanningChunk = /\bPlanning Taste\b/i.test(combined) || /\bplan_[a-z_]*(?:retry_feedback|review_edit)\b/i.test(combined);
  if (scope === 'planning') {
    return isPlanningChunk;
  }
  return !isPlanningChunk;
}

function isPlaceholderTasteChunk(chunk = {}) {
  const text = String(chunk.text || '').trim();
  if (!text) return true;
  const meaningfulLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('- '));
  if (meaningfulLines.length === 0) return false;
  return meaningfulLines.every((l) =>
    /^-\s*\((?:No edit lessons recorded yet|Learns\b)/i.test(l)
  );
}

function isChunkDuplicateOfRecent(chunk = {}, recentChanges = []) {
  if (!recentChanges || recentChanges.length === 0) return false;
  const chunkText = String(chunk.text || '').toLowerCase();
  return recentChanges.some((entry) => {
    const lesson = String(entry.tasteLesson || '').trim().toLowerCase();
    return lesson.length >= 18 && chunkText.includes(lesson);
  });
}

export async function retrieveAuthorTasteContext({
  queryText = '',
  cwd = process.cwd(),
  vectorStore = null,
  embedder = null,
  reranker = null,
  config = {},
  topK = 3,
  scope = 'writing'
} = {}) {
  const targetScope = scope === 'planning' ? 'planning' : 'writing';
  let rawDoc = '';
  try {
    rawDoc = await fs.readFile(getAuthorTastePath(cwd), 'utf8');
  } catch {
    rawDoc = '';
  }

  const profileText = extractProfileSection(rawDoc, targetScope);
  const recentChanges = extractRecentExactChanges(rawDoc, targetScope, MAX_RECENT_EXACT_CHANGES, MAX_RECENT_EXACT_CHANGES_WORDS);

  let tasteChunks = [];
  const isPaid = isPaidTier(config);

  if (queryText && queryText.trim() && embedder && vectorStore && reranker) {
    try {
      const queryVector = await embedder.embedQuery(queryText);
      const candidates = await vectorStore.hybridSearch({
        queryText,
        queryVector,
        vectorTopK: 8,
        bm25TopK: 8,
        sourceTypes: ['author-taste'],
        authorityTiers: [4],
        isPaid
      });
      if (candidates && candidates.length > 0) {
        const scopedCandidates = candidates.filter(
          (c) =>
            c.source_type === 'author-taste' &&
            chunkMatchesScope(c, targetScope) &&
            !isPlaceholderTasteChunk(c)
        );
        if (scopedCandidates.length > 0) {
          const ranked = await reranker.rerank({
            queryText,
            candidates: scopedCandidates,
            topK
          });
          tasteChunks = ranked.filter(
            (c) =>
              c.source_type === 'author-taste' &&
              chunkMatchesScope(c, targetScope) &&
              !isPlaceholderTasteChunk(c) &&
              !isChunkDuplicateOfRecent(c, recentChanges)
          );
        }
      }
    } catch {
      tasteChunks = [];
    }
  }

  return {
    scope: targetScope,
    profileText,
    recentChanges,
    tasteChunks,
    xml: buildAuthorTasteContext({
      profileText,
      recentChanges,
      tasteChunks,
      scope: targetScope
    })
  };
}
