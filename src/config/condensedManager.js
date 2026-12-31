import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CONDENSE_BEAT_PLAN_SYSTEM_PROMPT,
  CONDENSE_BEAT_PROSE_SYSTEM_PROMPT,
  UPDATE_STORY_SO_FAR_SYSTEM_PROMPT
} from '../llm/prompts.js';
import { getCreativityTemperatures } from './configManager.js';
import { parseBeatsFromPlan } from '../parsers/planParser.js';
import { autoTagTextWithWorkspaceBible } from '../parsers/tagParser.js';

export const CONDENSED_DIR = '.condensed';
export const CHAPTER_SO_FAR_FILE = 'chapter-so-far.md';

export function getCondensedDir(cwd = process.cwd()) {
  return path.join(cwd, CONDENSED_DIR);
}

export function padChapter(num) {
  return String(num).padStart(2, '0');
}

export function padBeat(num) {
  return String(num).padStart(2, '0');
}

export function getChapterSoFarPath(chapterNum, cwd = process.cwd()) {
  const chPadded = padChapter(chapterNum);
  return path.join(getCondensedDir(cwd), 'chapters', `chapter-${chPadded}`, CHAPTER_SO_FAR_FILE);
}

/**
 * Ensures .condensed/ and .condensed/chapters/chapter-XX exist.
 * Each chapter folder stores a single unified chapter-so-far.md file.
 */
export async function ensureCondensedDirectories(cwd = process.cwd(), chapterNum = null) {
  const baseDir = getCondensedDir(cwd);
  await fs.mkdir(baseDir, { recursive: true });
  await fs.mkdir(path.join(baseDir, 'chapters'), { recursive: true });

  if (chapterNum !== null && !isNaN(chapterNum)) {
    const chPadded = padChapter(chapterNum);
    const chDir = path.join(baseDir, 'chapters', `chapter-${chPadded}`);
    await fs.mkdir(chDir, { recursive: true });
    return chDir;
  }

  return baseDir;
}

/**
 * Parses a condensed markdown file containing beats (### Beat N: Title\nText)
 * into an array of { num, title, text, rawBlock }.
 */
export function parseCondensedBeats(fileContent = '') {
  if (!fileContent || !fileContent.trim()) return [];

  const beatRegex = /^### Beat (\d+)(?::\s*(.*?))?$/gm;
  const indices = [];
  let match;

  while ((match = beatRegex.exec(fileContent)) !== null) {
    indices.push({
      index: match.index,
      beatNum: parseInt(match[1], 10),
      title: (match[2] || '').trim()
    });
  }

  const beats = [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i].index;
    const end = i < indices.length - 1 ? indices[i + 1].index : fileContent.length;
    const rawBlock = fileContent.slice(start, end).trim();
    const bodyMatch = rawBlock.match(/^### Beat \d+.*?\n([\s\S]*)$/);
    const text = bodyMatch ? bodyMatch[1].trim() : rawBlock;

    beats.push({
      num: indices[i].beatNum,
      title: indices[i].title,
      text,
      rawBlock
    });
  }

  return beats;
}

/**
 * Formats a list of beats into a clean markdown document.
 */
export function formatCondensedBeatsFile(headerTitle, beatsList = []) {
  const sorted = [...beatsList].sort((a, b) => a.num - b.num);
  const blocks = sorted.map((b) => {
    const titlePart = b.title ? `: ${b.title}` : '';
    return `### Beat ${b.num}${titlePart}\n${b.text.trim()}`;
  });

  return `# ${headerTitle}\n\n${blocks.join('\n\n')}\n`;
}

export function formatCondensedBeatForPrompt(beat) {
  if (!beat) return '';
  const label = `Beat ${beat.num}${beat.title ? ` (${beat.title})` : ''}:`;
  const body = (beat.text || '').trim();
  return body ? `${label}\n${body}` : label;
}

/**
 * Extracts only the Facts & Milestones content from a condensed beat body
 * for token-efficient next-beat foresight without leaking dialogue or sensory details.
 */
export function extractFactsOnlyFromCondensed(text = '') {
  const trimmed = String(text || '')
    .replace(/^\s*(?:[-*]\s*)?\*\*OKF:\*\*[^\n]*\n?/gim, '')
    .trim();
  if (!trimmed) return '';

  const factsMatch = trimmed.match(
    /(?:-\s*)?\*\*Facts\s*&\s*Milestones:\*\*\s*([\s\S]*?)(?=(?:-\s*\*\*(?:Key Dialogue|Sensory|End State))|$)/i
  );
  if (factsMatch && factsMatch[1].trim()) {
    return factsMatch[1].replace(/\s+/g, ' ').trim();
  }

  const withoutPrefix = trimmed.replace(/^Beat\s+\d+(?:\s*\([^)]*\))?:\s*/i, '').trim();
  const words = withoutPrefix.replace(/\s+/g, ' ').split(' ');
  return words.length > 35 ? `${words.slice(0, 35).join(' ')}...` : withoutPrefix.replace(/\s+/g, ' ');
}

function stripCreativityMetadataComments(text = '') {
  return String(text || '')
    .replace(/<!--\s*(?:planning|beat)-creativity:[^>]*-->\s*\n?/gi, '')
    .trim();
}

function isTruncatedOrEmptyCondensed(text = '', prefixRegex = null) {
  let body = (text || '').trim();
  if (prefixRegex) {
    body = body.replace(prefixRegex, '').trim();
  }
  if (!body || body.length < 12) return true;
  if (body.length < 35 && !/[.!?…"”'’)]$/.test(body)) return true;
  return false;
}

/**
 * Heuristic check for prose or summaries that appear cut off mid-sentence
 * (e.g. token-limit truncation leaving "The crowd" with no terminal punctuation).
 */
export function looksMidSentenceTruncated(text = '') {
  const cleaned = String(text || '').trim();
  if (!cleaned || cleaned.length < 40) return false;
  if (/[.!?…"'”’)\]]\s*$/.test(cleaned)) return false;
  // Exclude markdown bullets or headings that legitimately end cleanly
  const lastLine = cleaned.split(/\r?\n/).pop().trim();
  if (/^(?:#{1,6}\s|<!--|\*\s*\*)/.test(lastLine)) return false;
  return true;
}

/**
 * Deterministic 0-token sanitizer repairing corrupted character-name tokens produced
 * by small models (e.g. "Kael\u202fa" or "Kael\u202f—" matching a unique canonical prefix in characters.md).
 */
export function repairCorruptedCharacterNames(text = '', canonicalNames = []) {
  let output = String(text || '');
  if (!output || !Array.isArray(canonicalNames) || canonicalNames.length === 0) {
    return { text: output, repairedCount: 0, repairs: [] };
  }

  const uniqueNames = [...new Set(canonicalNames.map((n) => String(n || '').trim()).filter((n) => n.length >= 4))];
  const repairs = [];
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  for (const name of uniqueNames) {
    // Only match when the prefix uniquely identifies this character name across the roster
    const prefixLen = Math.max(3, Math.min(name.length - 2, 4));
    const maxLen = name.length;
    for (let len = prefixLen; len <= maxLen; len++) {
      const prefix = name.slice(0, len);
      const collides = uniqueNames.some(
        (other) => other.toLowerCase() !== name.toLowerCase() && other.toLowerCase().startsWith(prefix.toLowerCase())
      );
      if (collides) continue;

      // Pattern 1: Prefix + narrow/non-breaking space + single stray lowercase letter (e.g. "Name\u202fa")
      const reStrayChar = new RegExp(`\\b${escapeRe(prefix)}[\\u00A0\\u202F\\u2007][a-z](?![a-zA-Z])`, 'g');
      // Pattern 2: Prefix + narrow/non-breaking space + em/en dash (e.g. "Name\u202f—")
      const reDashGlitch = new RegExp(`\\b${escapeRe(prefix)}[\\u00A0\\u202F\\u2007]+[—–]`, 'g');

      output = output.replace(reStrayChar, (m) => {
        repairs.push({ from: m, to: name });
        return name;
      });
      output = output.replace(reDashGlitch, (m) => {
        repairs.push({ from: m, to: name });
        return name;
      });
    }
  }

  return { text: output, repairedCount: repairs.length, repairs };
}

async function loadCanonicalCharacterNames(cwd) {
  try {
    const raw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    const names = [];
    const re = /^##\s+(.+?)\s*$/gm;
    let m;
    while ((m = re.exec(raw)) !== null) {
      const cleaned = m[1].replace(/\s*\(.*?\)\s*/g, '').replace(/\*/g, '').trim();
      if (!cleaned || /^(characters|notes|overview|summary|minor|major|supporting)/i.test(cleaned)) continue;
      names.push(cleaned);
      const first = cleaned.split(/\s+/)[0];
      if (first && first.length >= 4) names.push(first);
    }
    return [...new Set(names)];
  } catch {
    return [];
  }
}

function cleanCondensedBeatBody(rawText = '', beatNum) {
  const headingPrefix = new RegExp(`^###\\s*Beat\\s+${beatNum}(?:[:\\s][^\\n]*)?\\n+`, 'i');
  const inlinePrefix = new RegExp(`^Beat\\s+${beatNum}(?:\\s*\\([^)]*\\))?:?\\s*`, 'i');
  return String(rawText || '')
    .trim()
    .replace(headingPrefix, '')
    .replace(/^\s*(?:[-*]\s*)?\*\*OKF:\*\*[^\n]*\n?/gim, '')
    .replace(inlinePrefix, '')
    .trim();
}

const chapterSoFarLocks = new Map();

function withChapterSoFarLock(filePath, fn) {
  const prev = chapterSoFarLocks.get(filePath) || Promise.resolve();
  const next = prev.then(fn, fn);
  chapterSoFarLocks.set(filePath, next.catch(() => {}));
  return next;
}

async function upsertBeatIntoChapterSoFar({
  chapterNum,
  beatNum,
  beatTitle = '',
  bodyText = '',
  cwd = process.cwd()
}) {
  await ensureCondensedDirectories(cwd, chapterNum);
  const chapterSoFarPath = getChapterSoFarPath(chapterNum, cwd);

  return withChapterSoFarLock(chapterSoFarPath, async () => {
    let currentFile = '';
    try {
      currentFile = await fs.readFile(chapterSoFarPath, 'utf8');
    } catch {
      currentFile = `# Chapter ${chapterNum} Condensed Continuity\n`;
    }

    const existingBeats = parseCondensedBeats(currentFile);
    const idx = existingBeats.findIndex((b) => b.num === beatNum);
    if (idx !== -1) {
      existingBeats[idx] = { num: beatNum, title: beatTitle || existingBeats[idx].title, text: bodyText.trim() };
    } else {
      existingBeats.push({ num: beatNum, title: beatTitle, text: bodyText.trim() });
    }

    const updatedContent = formatCondensedBeatsFile(`Chapter ${chapterNum} Condensed Continuity`, existingBeats);
    await fs.writeFile(chapterSoFarPath, updatedContent, 'utf8');

    const titlePart = beatTitle ? `: ${beatTitle}` : '';
    return `### Beat ${beatNum}${titlePart}\n${bodyText.trim()}`;
  });
}

/**
 * Condenses a single beat plan using 20B model and stores it in
 * .condensed/chapters/chapter-XX/chapter-so-far.md.
 */
export async function saveCondensedBeatPlan({
  chapterNum,
  beatNum,
  beatTitle = '',
  planText = '',
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  if (!chapterNum || !beatNum) return '';

  await ensureCondensedDirectories(cwd, chapterNum);

  let condensed = '';
  const creativity = config?.generation?.creativity || config?.creativity || 'medium';
  const temps = getCreativityTemperatures(creativity);
  const cleanPlan = stripCreativityMetadataComments(planText);

  if (groqClient && cleanPlan) {
    try {
      condensed = await groqClient.chatCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: CONDENSE_BEAT_PLAN_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Chapter ${chapterNum} Beat ${beatNum}${beatTitle ? ` (${beatTitle})` : ''} Plan to condense:\n\n${cleanPlan}`
          }
        ],
        temperature: temps.temperatureSummaries,
        maxTokens: 512,
        reasoningEffort: 'low',
        sessionId: `condense_plan_ch${chapterNum}_b${beatNum}`,
        workflow: 'CONDENSE_BEAT'
      });
      condensed = (condensed || '').trim();
    } catch {
      condensed = '';
    }
  }

  const prefixRegex = new RegExp(`^(?:###\\s*)?Beat\\s+${beatNum}(?:\\s*\\([^)]*\\)|:[^\\n]*)?:?\\s*`, 'i');

  if (isTruncatedOrEmptyCondensed(condensed, prefixRegex)) {
    const fallbackClean = cleanPlan.replace(/^### Beat \d+:.*?\n/, '').replace(/\n+/g, ' ').slice(0, 120).trim();
    condensed = `- **Facts & Milestones:** ${fallbackClean}...\n- **Key Dialogue & Interactions:** Tagged interactions from Beat ${beatNum} outline.\n- **Sensory & Atmospheric Anchors:** Grounded setting from Beat ${beatNum} plan.`;
  }

  const rawCleanBody = cleanCondensedBeatBody(condensed, beatNum);
  const cleanBody = await autoTagTextWithWorkspaceBible(rawCleanBody, cwd, config, {
    filePath: `.condensed/chapters/chapter-${padChapter(chapterNum)}/${CHAPTER_SO_FAR_FILE}`,
    removeLegacyBoilerplate: true,
    stripUnresolvedTags: true
  });
  return upsertBeatIntoChapterSoFar({
    chapterNum,
    beatNum,
    beatTitle,
    bodyText: cleanBody,
    cwd
  });
}

/**
 * Condenses accepted beat prose using 20B model and overwrites Beat N in
 * .condensed/chapters/chapter-XX/chapter-so-far.md with the prose-verified entry.
 */
export async function saveCondensedBeatProse({
  chapterNum,
  beatNum,
  beatTitle = '',
  proseText = '',
  planText = '',
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  if (!chapterNum || !beatNum) return '';

  await ensureCondensedDirectories(cwd, chapterNum);
  const cleanProse = proseText.replace(/<!-- BEAT \d+ -->/g, '').trim();

  // Resolve full blueprint from project/chapter-XX/plan.md first (before chapter-so-far.md)
  let effectivePlanText = stripCreativityMetadataComments(planText || '');
  if (!effectivePlanText) {
    try {
      const chPadded = padChapter(chapterNum);
      const fullPlanPath = path.join(cwd, 'project', `chapter-${chPadded}`, 'plan.md');
      const fullPlan = await fs.readFile(fullPlanPath, 'utf8');
      const allBeats = parseBeatsFromPlan(fullPlan);
      const target = allBeats.find((b) => b.num === beatNum);
      if (target) {
        effectivePlanText = stripCreativityMetadataComments(target.rawBlock || target.action || '');
      }
    } catch {}
  }
  if (!effectivePlanText) {
    try {
      const entries = await getCondensedChapterEntries(chapterNum, cwd);
      const match = entries.find((b) => b.num === beatNum);
      if (match && match.text) {
        effectivePlanText = match.text;
      }
    } catch {}
  }

  let condensed = '';
  const creativity = config?.generation?.creativity || config?.creativity || 'medium';
  const temps = getCreativityTemperatures(creativity);
  if (groqClient && cleanProse) {
    try {
      const planSection = effectivePlanText
        ? `--- BEAT PLAN (Author's Blueprint) ---\n${effectivePlanText.slice(0, 3000)}\n\n`
        : '';

      condensed = await groqClient.chatCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: CONDENSE_BEAT_PROSE_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Chapter ${chapterNum} Beat ${beatNum}${beatTitle ? ` (${beatTitle})` : ''} to condense:\n\n${planSection}--- NARRATIVE PROSE (Manuscript) ---\n${cleanProse.slice(-3500)}`
          }
        ],
        temperature: temps.temperatureSummaries,
        maxTokens: 512,
        reasoningEffort: 'low',
        sessionId: `condense_prose_ch${chapterNum}_b${beatNum}`,
        workflow: 'CONDENSE_BEAT_PROSE'
      });
      condensed = (condensed || '').trim();
    } catch {
      condensed = '';
    }
  }

  const prefixRegex = new RegExp(`^(?:###\\s*)?Beat\\s+${beatNum}(?:\\s*\\([^)]*\\)|:[^\\n]*)?:?\\s*`, 'i');

  if (isTruncatedOrEmptyCondensed(condensed, prefixRegex)) {
    const fallbackFacts = cleanProse.slice(0, 120).replace(/\n+/g, ' ').trim();
    condensed = `- **Facts & Milestones:** ${fallbackFacts}...\n- **Key Dialogue & Interactions:** Dialogue and actions as written in Beat ${beatNum}.\n- **Sensory & Atmospheric Anchors:** Atmospheric and environmental continuity preserved.`;
  }

  const rawCleanBody = cleanCondensedBeatBody(condensed, beatNum);
  const cleanBody = await autoTagTextWithWorkspaceBible(rawCleanBody, cwd, config, {
    filePath: `.condensed/chapters/chapter-${padChapter(chapterNum)}/${CHAPTER_SO_FAR_FILE}`,
    removeLegacyBoilerplate: true,
    stripUnresolvedTags: true
  });
  return upsertBeatIntoChapterSoFar({
    chapterNum,
    beatNum,
    beatTitle,
    bodyText: cleanBody,
    cwd
  });
}

/**
 * Returns all condensed beat entries for a chapter from
 * .condensed/chapters/chapter-XX/chapter-so-far.md (with legacy plan.md/prose.md fallback).
 */
export async function getCondensedChapterEntries(chapterNum, cwd = process.cwd()) {
  const chPadded = padChapter(chapterNum);
  const chDir = path.join(getCondensedDir(cwd), 'chapters', `chapter-${chPadded}`);
  const chapterSoFarPath = path.join(chDir, CHAPTER_SO_FAR_FILE);

  try {
    const content = await fs.readFile(chapterSoFarPath, 'utf8');
    return parseCondensedBeats(content);
  } catch {
    // Legacy fallback: merge old plan.md and prose.md if chapter-so-far.md does not exist yet
    let legacyPlanBeats = [];
    let legacyProseBeats = [];
    try {
      legacyPlanBeats = parseCondensedBeats(await fs.readFile(path.join(chDir, 'plan.md'), 'utf8'));
    } catch {}
    try {
      legacyProseBeats = parseCondensedBeats(await fs.readFile(path.join(chDir, 'prose.md'), 'utf8'));
    } catch {}

    if (legacyPlanBeats.length === 0 && legacyProseBeats.length === 0) {
      return [];
    }

    const merged = new Map();
    for (const b of legacyPlanBeats) merged.set(b.num, b);
    for (const b of legacyProseBeats) merged.set(b.num, b);
    return Array.from(merged.values()).sort((a, b) => a.num - b.num);
  }
}

/**
 * Removes stale condensed beat entries from chapter-so-far.md when beats
 * are removed or reduced in a chapter plan/manuscript.
 */
export async function pruneCondensedBeatsNotIn(chapterNum, validBeatNums = [], cwd = process.cwd()) {
  if (!chapterNum) return;
  const chapterSoFarPath = getChapterSoFarPath(chapterNum, cwd);
  let currentFile = '';
  try {
    currentFile = await fs.readFile(chapterSoFarPath, 'utf8');
  } catch {
    return;
  }
  const existingBeats = parseCondensedBeats(currentFile);
  const validSet = new Set(validBeatNums.map((n) => Number(n)));
  const filtered = existingBeats.filter((b) => validSet.has(b.num));
  if (filtered.length === existingBeats.length) return;
  if (filtered.length === 0) {
    await fs.writeFile(chapterSoFarPath, `# Chapter ${chapterNum} Condensed Continuity\n`, 'utf8');
  } else {
    const updated = formatCondensedBeatsFile(`Chapter ${chapterNum} Condensed Continuity`, filtered);
    await fs.writeFile(chapterSoFarPath, updated, 'utf8');
  }
}

export async function getCondensedBeatPlans(chapterNum, cwd = process.cwd()) {
  return getCondensedChapterEntries(chapterNum, cwd);
}

export async function getCondensedBeatProse(chapterNum, cwd = process.cwd()) {
  return getCondensedChapterEntries(chapterNum, cwd);
}

/**
 * Updates or appends compact structured chapter summary (~60-80w) in .condensed/story-so-far.md
 */
export async function updateStorySoFar({
  chapterNum,
  chapterTitle = '',
  summaryText = '',
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  await ensureCondensedDirectories(cwd);
  const storySoFarPath = path.join(getCondensedDir(cwd), 'story-so-far.md');

  let currentStorySoFar = '';
  try {
    currentStorySoFar = await fs.readFile(storySoFarPath, 'utf8');
  } catch {
    currentStorySoFar = '# Story So Far\n';
  }

  currentStorySoFar = currentStorySoFar.replace(/\(No chapters written yet\.\)\s*\n?/gi, '').trim();

  let body = '';
  const creativity = config?.generation?.creativity || config?.creativity || 'medium';
  const temps = getCreativityTemperatures(creativity);
  if (groqClient && summaryText) {
    try {
      body = await groqClient.chatCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: UPDATE_STORY_SO_FAR_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `Chapter ${chapterNum}${chapterTitle ? ` (${chapterTitle})` : ''} Summary:\n${summaryText.trim()}\n\nGenerate the compact 60-80 word structured milestone entry and End State for this chapter.`
          }
        ],
        temperature: temps.temperatureSummaries,
        maxTokens: 512,
        reasoningEffort: 'low',
        sessionId: `story_so_far_ch${chapterNum}`,
        workflow: 'UPDATE_STORY_SO_FAR'
      });
      body = (body || '').trim();
    } catch {
      body = '';
    }
  }

  if (isTruncatedOrEmptyCondensed(body)) {
    const sentences = summaryText ? summaryText.replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/).filter(Boolean) : [];
    const facts = sentences.slice(0, 3).map((s) => s.trim()).join(' ') || `Events of Chapter ${chapterNum} concluded.`;
    body = `- **Facts & Milestones:** ${facts}\n- **Key Dialogue & Interactions:** Key dialogues and interactions in Chapter ${chapterNum}.\n- **Sensory & Atmospheric Anchors:** Atmospheric continuity preserved.\n- **End State:** Chapter ${chapterNum} concluded.`;
  }

  // Strip redundant leading markdown header if generated by LLM
  body = body.replace(/^#+\s*Chapter\s+\d+[^\n]*\n+/i, '').replace(/^-\s*\*\*Chapter\s+\d+[^\n]*\n+/i, '').trim();

  // Deterministically repair corrupted character names (e.g. "Name\u202fa", "Name\u202f—")
  const canonicalNames = await loadCanonicalCharacterNames(cwd);
  if (canonicalNames.length > 0) {
    const sanitized = repairCorruptedCharacterNames(body, canonicalNames);
    body = sanitized.text;
  }

  const cleanHeader = `## Chapter ${chapterNum}${chapterTitle ? `: ${chapterTitle}` : ''}`;
  const strippedSummaryBody = body.replace(/^\s*(?:[-*]\s*)?\*\*OKF:\*\*[^\n]*\n?/gim, '').trim();
  const cleanSummaryBody = await autoTagTextWithWorkspaceBible(strippedSummaryBody, cwd, config, {
    filePath: '.condensed/story-so-far.md',
    removeLegacyBoilerplate: true,
    stripUnresolvedTags: true
  });
  const newEntry = `${cleanHeader}\n${cleanSummaryBody}`.trim();

  const chapterBlockRegex = new RegExp(
    `(^|\\n)(?:##\\s*Chapter\\s+${chapterNum}(?!\\d)(?:[:\\s\\(][^\\n]*)?|-\\s*\\*\\*Chapter\\s+${chapterNum}(?!\\d)(?:\\s*\\([^)]+\\))?:?\\*\\*)[\\s\\S]*?(?=(\\n(?:##\\s*Chapter\\s+\\d+|-\\s*\\*\\*Chapter\\s+\\d+))|$)`,
    'i'
  );

  let updatedContent = '';
  if (chapterBlockRegex.test(currentStorySoFar)) {
    updatedContent = currentStorySoFar.replace(chapterBlockRegex, (match, prefix) => `${prefix}${newEntry}`);
  } else {
    const base = currentStorySoFar.trim() || '# Story So Far';
    updatedContent = `${base}\n\n${newEntry}\n`;
  }

  await fs.writeFile(storySoFarPath, updatedContent.trim() + '\n', 'utf8');
  return updatedContent.trim();
}

/**
 * Loads the full story-so-far.md content if available.
 */
export async function loadStorySoFar(cwd = process.cwd()) {
  const storySoFarPath = path.join(getCondensedDir(cwd), 'story-so-far.md');
  try {
    return await fs.readFile(storySoFarPath, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Sliding window for past chapters (Deterministic):
 * - If currentChapterNum <= 1: returns empty strings
 * - If currentChapterNum == 2: sends Chapter 1 summary.md only
 * - If currentChapterNum >= 3:
 *   - Sends summary of chapter currentChapterNum - 1 in full
 *   - Sends entries for chapters 1 to currentChapterNum - 2 from story-so-far.md
 */
export async function loadStoryContextForChapter({
  currentChapterNum = 1,
  cwd = process.cwd()
}) {
  if (currentChapterNum <= 1) {
    return {
      storySoFar: '',
      previousChapterSummary: ''
    };
  }

  const projectDir = path.join(cwd, 'project');

  const prevNum = currentChapterNum - 1;
  const prevPadded = padChapter(prevNum);
  let previousChapterSummary = '';
  try {
    const prevSummaryPath = path.join(projectDir, `chapter-${prevPadded}`, 'summary.md');
    previousChapterSummary = await fs.readFile(prevSummaryPath, 'utf8');
  } catch {}

  if (currentChapterNum === 2) {
    return {
      storySoFar: '',
      previousChapterSummary: previousChapterSummary.trim()
    };
  }

  let storySoFar = '';
  try {
    const fullStorySoFar = await loadStorySoFar(cwd);
    if (fullStorySoFar) {
      const parts = fullStorySoFar.split(/(?=^##\s*Chapter\s+\d+|^-\s*\*\*Chapter\s+\d+)/mi);
      const matchedBlocks = [];
      for (const part of parts) {
        const m = part.match(/^(?:##\s*Chapter\s+(\d+)|-\s*\*\*Chapter\s+(\d+))/i);
        if (m) {
          const ch = parseInt(m[1] || m[2], 10);
          if (ch >= 1 && ch <= currentChapterNum - 2) {
            matchedBlocks.push(part.trim());
          }
        }
      }
      if (matchedBlocks.length > 0) {
        storySoFar = matchedBlocks.join('\n\n');
      }
    }
  } catch {}

  if (!storySoFar) {
    const fallbackPointers = [];
    for (let i = 1; i <= currentChapterNum - 2; i++) {
      const chPadded = padChapter(i);
      try {
        const sumPath = path.join(projectDir, `chapter-${chPadded}`, 'summary.md');
        const text = await fs.readFile(sumPath, 'utf8');
        fallbackPointers.push(`## Chapter ${i}\n${text.trim().slice(0, 150)}...`);
      } catch {}
    }
    storySoFar = fallbackPointers.join('\n\n');
  }

  return {
    storySoFar: storySoFar.trim(),
    previousChapterSummary: previousChapterSummary.trim()
  };
}

/**
 * Context assembly for planning Beat K of Chapter N (Deterministic):
 * - Complete plan of Beat K-1 (if exists), stripped of HTML creativity comments
 * - Condensed entries of Beats 1 .. K-2 from .condensed/chapters/chapter-XX/chapter-so-far.md
 * - Optional next-beat (K+1) Facts-only foresight if Beat K+1 already exists in allBeatsInPlan
 */
export async function loadPlanningContinuityContext({
  chapterNum,
  activeBeatNum = 1,
  allBeatsInPlan = [],
  cwd = process.cwd(),
  includeNextBeatForesight = true
}) {
  const allCondensed = await getCondensedChapterEntries(chapterNum, cwd);

  let previousBeatPlan = null;
  let priorCondensedPlans = [];

  if (activeBeatNum > 1) {
    const prevBeat = allBeatsInPlan.find((b) => b.num === activeBeatNum - 1);
    if (prevBeat) {
      const raw = prevBeat.rawBlock || `### Beat ${prevBeat.num}: ${prevBeat.title}\n- **Action:** ${prevBeat.action}\n- **Goal/Hook:** ${prevBeat.goalHook}`;
      previousBeatPlan = stripCreativityMetadataComments(raw);
    }

    priorCondensedPlans = allCondensed
      .filter((b) => b.num < activeBeatNum - 1)
      .map((b) => formatCondensedBeatForPrompt(b));
  }

  let nextBeatCondensedPlan = null;
  if (includeNextBeatForesight) {
    const nextBeatRaw = allBeatsInPlan.find((b) => b.num === activeBeatNum + 1);
    const nextCondensed = allCondensed.find((b) => b.num === activeBeatNum + 1);
    if (nextCondensed) {
      const facts = extractFactsOnlyFromCondensed(nextCondensed.text);
      nextBeatCondensedPlan = `Beat ${nextCondensed.num} (${nextCondensed.title || nextBeatRaw?.title || 'Next Scene'}): ${facts}`;
    } else if (nextBeatRaw) {
      const act = (nextBeatRaw.beatOutline || nextBeatRaw.action || '').replace(/\s+/g, ' ').slice(0, 100).trim();
      nextBeatCondensedPlan = `Beat ${nextBeatRaw.num} (${nextBeatRaw.title || 'Next Scene'}): ${act}${act.length >= 100 ? '...' : ''}`;
    }
  }

  return {
    previousBeatPlan,
    priorCondensedPlans,
    nextBeatCondensedPlan
  };
}

/**
 * Context assembly for writing Beat K of Chapter N (Deterministic):
 * - Condensed entries for beats 1 .. K-1 from .condensed/chapters/chapter-XX/chapter-so-far.md
 * - Verbatim trailing words (~350 words) from Beat K-1
 * - Next beat Facts-only foresight (Beat K+1 from chapter-so-far.md)
 * - Is finale beat flag (if K is the last beat)
 */
export async function loadWritingContinuityContext({
  chapterNum,
  activeBeatNum = 1,
  beatsList = [],
  cwd = process.cwd(),
  chapterFile = null,
  tailWordLimit = 350
}) {
  const allCondensedEntries = await getCondensedChapterEntries(chapterNum, cwd);
  const priorCondensedProse = allCondensedEntries
    .filter((b) => b.num < activeBeatNum)
    .map((b) => formatCondensedBeatForPrompt(b));

  // Next Beat (K + 1) Facts-only foresight (omits Dialogue & Sensory to avoid beat bleed and save tokens)
  let nextBeatCondensedPlan = null;
  const maxBeatNum = beatsList.length > 0 ? Math.max(...beatsList.map((b) => Number(b.num) || 0)) : 0;
  const isFinaleBeat = maxBeatNum > 0 && activeBeatNum >= maxBeatNum;

  if (!isFinaleBeat) {
    const nextCondensed = allCondensedEntries.find((b) => b.num === activeBeatNum + 1);
    const nextRaw = beatsList.find((b) => b.num === activeBeatNum + 1);
    if (nextCondensed) {
      const factsOnly = extractFactsOnlyFromCondensed(nextCondensed.text);
      nextBeatCondensedPlan = `Beat ${nextCondensed.num} (${nextCondensed.title || nextRaw?.title || 'Next Scene'}): ${factsOnly}`;
    } else if (nextRaw) {
      nextBeatCondensedPlan = `Beat ${nextRaw.num} (${nextRaw.title || 'Next Scene'}): ${(nextRaw.action || '').slice(0, 100).trim()}...`;
    }
  }

  // Verbatim trailing words from Beat K-1 in chapter.md
  let lastProseSnippet = '';
  if (chapterFile && activeBeatNum > 1) {
    try {
      const rawManuscript = await fs.readFile(chapterFile, 'utf8');
      const beatMarker = `<!-- BEAT ${activeBeatNum - 1} -->`;
      const nextMarker = `<!-- BEAT ${activeBeatNum} -->`;

      let beatText = '';
      if (rawManuscript.includes(beatMarker)) {
        const afterPrev = rawManuscript.slice(rawManuscript.indexOf(beatMarker) + beatMarker.length);
        const nextAnyMatch = afterPrev.match(/<!-- BEAT \d+ -->/);
        beatText = nextAnyMatch ? afterPrev.slice(0, nextAnyMatch.index) : afterPrev;
      } else {
        beatText = rawManuscript;
      }

      const words = beatText.replace(/<!-- BEAT \d+ -->/g, '').trim().split(/\s+/);
      if (words.length > 0 && words[0]) {
        lastProseSnippet = words.slice(-tailWordLimit).join(' ');
      }
    } catch {}
  }

  return {
    priorCondensedProse,
    lastProseSnippet,
    nextBeatCondensedPlan,
    isFinaleBeat
  };
}

// ==========================================
// BACKWARDS-COMPATIBILITY ALIASES
// ==========================================

export async function condenseBeatPlan({
  chapterNum,
  beat,
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  if (!beat || !beat.num) return '';
  const rawBeat = beat.rawBlock || `### Beat ${beat.num}: ${beat.title || ''}
- **Action:** ${beat.action || ''}
- **Goal/Hook:** ${beat.goalHook || ''}`;
  return saveCondensedBeatPlan({
    chapterNum,
    beatNum: beat.num,
    beatTitle: beat.title,
    planText: rawBeat,
    groqClient,
    cwd,
    config
  });
}

export async function condenseChapterPlan({
  chapterNum,
  planContent,
  beats = [],
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  for (const b of beats) {
    await condenseBeatPlan({ chapterNum, beat: b, groqClient, cwd, config });
  }
}

export async function condenseChapterProse({
  chapterNum,
  proseContent,
  groqClient,
  cwd = process.cwd(),
  config = {}
}) {
  const markerRegex = /<!-- BEAT (\d+) -->/g;
  const existingEntries = await getCondensedChapterEntries(chapterNum, cwd);
  const titleByNum = new Map(existingEntries.map((e) => [e.num, e.title]));
  const matches = [...proseContent.matchAll(markerRegex)];
  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const beatNum = parseInt(matches[i][1], 10);
      const start = matches[i].index + matches[i][0].length;
      const end = i < matches.length - 1 ? matches[i + 1].index : proseContent.length;
      const beatProse = proseContent.slice(start, end).trim();
      await saveCondensedBeatProse({
        chapterNum,
        beatNum,
        beatTitle: titleByNum.get(beatNum) || `Scene ${beatNum}`,
        proseText: beatProse,
        groqClient,
        cwd,
        config
      });
    }
  } else {
    if (existingEntries.length === 0 && proseContent.trim()) {
      await saveCondensedBeatProse({
        chapterNum,
        beatNum: 1,
        beatTitle: 'Scene 1',
        proseText: proseContent,
        groqClient,
        cwd,
        config
      });
    }
  }
}

export async function loadCondensedBeats({
  chapterNum,
  beats = [],
  excludeBeatNum = null,
  cwd = process.cwd(),
  groqClient = null,
  config = {}
}) {
  const allCondensed = await getCondensedChapterEntries(chapterNum, cwd);
  const results = [];
  for (const b of beats) {
    if (excludeBeatNum !== null && b.num === excludeBeatNum) {
      continue;
    }
    const found = allCondensed.find((cb) => cb.num === b.num);
    if (found && found.text) {
      results.push(formatCondensedBeatForPrompt(found));
    } else {
      const act = (b.action || '').replace(/\n+/g, ' ').slice(0, 100).trim();
      results.push(`Beat ${b.num} (${b.title || 'Scene'}): ${act}${act.length >= 100 ? '...' : ''}`);
    }
  }
  return results;
}
