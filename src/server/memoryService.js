import fs from 'node:fs/promises';
import path from 'node:path';
import {
  CONDENSED_DIR,
  CHAPTER_SO_FAR_FILE,
  ensureCondensedDirectories,
  formatCondensedBeatsFile,
  getChapterSoFarPath,
  padChapter,
  parseCondensedBeats
} from '../config/condensedManager.js';
import { createBackup } from '../config/backupManager.js';
import { parseBibleEntries } from '../parsers/bibleParser.js';
import { parseChapterPlanHeader } from '../parsers/planParser.js';
import { extractInlineTags, normalizeLookupKey } from '../parsers/tagParser.js';

export const MEMORY_LAYOUT_REL_PATH = '.quillbot/memory-layout.json';
export const STORY_SO_FAR_REL_PATH = '.condensed/story-so-far.md';

function countWords(text = '') {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function escapeRegExp(s = '') {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractField(body = '', labels = []) {
  const labelPattern = labels.map((l) => escapeRegExp(l)).join('|');
  const nextLabelPattern = '(?:Facts\\s*&\\s*Milestones|Key\\s*Dialogue(?:\\s*&\\s*Interactions)?|Sensory(?:\\s*&\\s*Atmospheric)?\\s*Anchors?|End\\s*State|Character\\s*States?|Open\\s*Threads?)';
  const re = new RegExp(
    `(?:^|\\n)\\s*(?:-\\s*)?\\*\\*(?:${labelPattern}):?\\*\\*:?\\s*([\\s\\S]*?)(?=(?:\\n\\s*(?:-\\s*)?\\*\\*${nextLabelPattern}:?\\*\\*)|$)`,
    'i'
  );
  const m = String(body || '').match(re);
  return m ? m[1].trim() : '';
}

function stripOkfLine(text = '') {
  return String(text || '').replace(/^\s*(?:[-*]\s*)?\*\*OKF:\*\*[^\n]*\n?/gim, '').trim();
}

function parseBeatFields(text = '') {
  const clean = stripOkfLine(text);
  const facts = extractField(clean, ['Facts & Milestones', 'Facts']);
  const dialogue = extractField(clean, ['Key Dialogue & Interactions', 'Key Dialogue']);
  const sensory = extractField(clean, ['Sensory & Atmospheric Anchors', 'Sensory Anchors', 'Sensory']);
  const endState = extractField(clean, ['End State', 'Character States']);
  const hasStructured = Boolean(facts || dialogue || sensory || endState);
  return {
    facts: hasStructured ? facts : clean,
    dialogue,
    sensory,
    endState
  };
}

function serializeBeatFields({ facts = '', dialogue = '', sensory = '', endState = '' }) {
  const lines = [];
  if (String(facts || '').trim()) {
    lines.push(`- **Facts & Milestones:** ${String(facts).trim()}`);
  }
  if (String(dialogue || '').trim()) {
    lines.push(`- **Key Dialogue & Interactions:** ${String(dialogue).trim()}`);
  }
  if (String(sensory || '').trim()) {
    lines.push(`- **Sensory & Atmospheric Anchors:** ${String(sensory).trim()}`);
  }
  if (String(endState || '').trim()) {
    lines.push(`- **End State:** ${String(endState).trim()}`);
  }
  if (lines.length === 0) {
    lines.push('- **Facts & Milestones:** Not specified.');
  }
  return lines.join('\n');
}

function parseStorySoFarSections(raw = '') {
  const content = String(raw || '').trim();
  if (!content) return [];

  const headingRe = /^(##+)\s+(.+?)\s*$/gm;
  const matches = [];
  let m;
  while ((m = headingRe.exec(content)) !== null) {
    matches.push({ index: m.index, level: m[1].length, heading: m[2].trim() });
  }

  if (matches.length === 0) {
    return [
      {
        id: 'story-section-0',
        title: 'Story So Far',
        chapterNum: null,
        facts: content.replace(/^#\s+[^\n]*\n?/, '').trim(),
        endState: '',
        rawBlock: content
      }
    ];
  }

  const sections = [];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i < matches.length - 1 ? matches[i + 1].index : content.length;
    const rawBlock = content.slice(start, end).trim();
    const title = matches[i].heading;
    const body = stripOkfLine(rawBlock.replace(/^##+\s+[^\n]*\n?/, '').trim());
    const chMatch = title.match(/\bChapter\s+(\d+)\b/i);
    const chapterNum = chMatch ? parseInt(chMatch[1], 10) : null;
    const facts = extractField(body, ['Facts & Milestones', 'Summary', 'Events']);
    const endState = extractField(body, ['End State', 'Character States']);
    sections.push({
      id: chapterNum !== null ? `story-ch-${chapterNum}` : `story-section-${i}`,
      title,
      chapterNum,
      facts: facts || body,
      endState,
      rawBlock
    });
  }
  return sections;
}

const CHARACTER_STOP_TOKENS = new Set([
  'the', 'old', 'young', 'little', 'big', 'sir', 'lady', 'lord', 'mr', 'mrs', 'ms', 'dr',
  'captain', 'warden', 'master', 'king', 'queen', 'prince', 'princess', 'elder', 'protagonist',
  'antagonist', 'narrator', 'man', 'woman', 'boy', 'girl', 'brother', 'sister', 'mother', 'father'
]);

function detectMentionedEntities(text = '', entities = []) {
  const src = String(text || '');
  if (!src || entities.length === 0) return [];

  // Primary deterministic path: inline @Entity / @[Multi Word] / @file/Heading tags
  const inlineTags = extractInlineTags(src, { includeStandaloneLines: false });
  const hitNames = new Set();
  const byExact = new Map();
  const byBase = new Map();
  for (const ent of entities) {
    byExact.set(String(ent.name || '').toLowerCase().trim(), ent);
    const base = normalizeLookupKey(ent.name);
    if (base && !byBase.has(base)) byBase.set(base, ent);
  }

  for (const t of inlineTags) {
    const rawTarget = t.kind === 'entity' ? t.target : (t.heading || '');
    if (!rawTarget) continue;
    const match = byExact.get(rawTarget.toLowerCase().trim()) || byBase.get(normalizeLookupKey(rawTarget));
    if (match) hitNames.add(match.name);
  }

  if (hitNames.size > 0) {
    return Array.from(hitNames);
  }

  // Graceful fallback for unmigrated legacy beats containing zero @tags
  const hits = [];
  for (const ent of entities) {
    const cleanName = String(ent.name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
    if (!cleanName) continue;
    const tokens = cleanName.split(/\s+/).filter(Boolean);
    const candidates = [cleanName];
    for (const tok of tokens) {
      if (tok.length >= 4 && !CHARACTER_STOP_TOKENS.has(tok.toLowerCase())) {
        candidates.push(tok);
      }
    }
    const matched = candidates.some((cand) => {
      const re = new RegExp(`\\b${escapeRegExp(cand)}\\b`, 'i');
      return re.test(src);
    });
    if (matched) hits.push(ent.name);
  }
  return hits;
}

async function readLayout(cwd) {
  const layoutPath = path.join(cwd, MEMORY_LAYOUT_REL_PATH);
  try {
    const raw = await fs.readFile(layoutPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.nodes && typeof parsed.nodes === 'object') {
      return { nodes: parsed.nodes };
    }
  } catch {}
  return { nodes: {} };
}

export async function saveMemoryLayout(cwd, layout = {}) {
  const layoutDir = path.join(cwd, '.quillbot');
  await fs.mkdir(layoutDir, { recursive: true });
  const incomingNodes = layout?.nodes && typeof layout.nodes === 'object' ? layout.nodes : {};
  const sanitized = {};
  for (const [key, pos] of Object.entries(incomingNodes)) {
    if (
      key &&
      pos &&
      typeof pos === 'object' &&
      Number.isFinite(Number(pos.x)) &&
      Number.isFinite(Number(pos.y))
    ) {
      sanitized[String(key)] = {
        x: Math.round(Number(pos.x)),
        y: Math.round(Number(pos.y))
      };
    }
  }
  const result = { nodes: sanitized };
  await fs.writeFile(path.join(cwd, MEMORY_LAYOUT_REL_PATH), `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  return result;
}

export async function getMemoryGraphData(cwd) {
  const condensedRoot = path.join(cwd, CONDENSED_DIR);
  const storySoFarPath = path.join(condensedRoot, 'story-so-far.md');
  let storySoFarRaw = '';
  try {
    storySoFarRaw = await fs.readFile(storySoFarPath, 'utf8');
  } catch {}

  let characterEntries = [];
  try {
    const charsRaw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    characterEntries = parseBibleEntries(charsRaw).map((e) => ({
      name: e.name,
      id: `char-${e.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
    }));
  } catch {}

  // Deduplicate character names
  const seenCharIds = new Set();
  const characters = [];
  for (const c of characterEntries) {
    if (!c.name || seenCharIds.has(c.id)) continue;
    seenCharIds.add(c.id);
    characters.push({ ...c, linkedBeatIds: [], linkedChapterNums: [] });
  }

  let locationEntries = [];
  try {
    const locsRaw = await fs.readFile(path.join(cwd, 'story-bible', 'locations.md'), 'utf8');
    locationEntries = parseBibleEntries(locsRaw).map((e) => ({
      name: e.name,
      id: `loc-${e.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
    }));
  } catch {}

  const seenLocIds = new Set();
  const locations = [];
  for (const loc of locationEntries) {
    if (!loc.name || seenLocIds.has(loc.id)) continue;
    seenLocIds.add(loc.id);
    locations.push({ ...loc, linkedBeatIds: [], linkedChapterNums: [] });
  }

  const chaptersDir = path.join(condensedRoot, 'chapters');
  let chapterDirs = [];
  try {
    const entries = await fs.readdir(chaptersDir, { withFileTypes: true });
    chapterDirs = entries
      .filter((d) => d.isDirectory() && /^chapter-\d+$/i.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {}

  const chapters = [];
  let totalBeatCount = 0;
  let totalWords = countWords(storySoFarRaw);

  for (const dirName of chapterDirs) {
    const chMatch = dirName.match(/chapter-(\d+)/i);
    if (!chMatch) continue;
    const chapterNum = parseInt(chMatch[1], 10);
    const relPath = `.condensed/chapters/${dirName}/${CHAPTER_SO_FAR_FILE}`;
    const fullPath = path.join(chaptersDir, dirName, CHAPTER_SO_FAR_FILE);

    let raw = '';
    try {
      raw = await fs.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }

    let chapterTitle = `Chapter ${chapterNum}`;
    try {
      const planRaw = await fs.readFile(path.join(cwd, 'project', dirName, 'plan.md'), 'utf8');
      const header = parseChapterPlanHeader(planRaw);
      if (header?.title) chapterTitle = header.title;
    } catch {}

    const parsedBeats = parseCondensedBeats(raw);
    const beats = parsedBeats.map((b) => {
      const fields = parseBeatFields(b.text);
      const id = `ch-${chapterNum}-beat-${b.num}`;
      const mentionedChars = detectMentionedEntities(`${b.title}\n${b.text}`, characters);
      for (const name of mentionedChars) {
        const c = characters.find((x) => x.name === name);
        if (c) {
          c.linkedBeatIds.push(id);
          if (!c.linkedChapterNums.includes(chapterNum)) {
            c.linkedChapterNums.push(chapterNum);
          }
        }
      }
      const mentionedLocs = detectMentionedEntities(`${b.title}\n${b.text}`, locations);
      for (const name of mentionedLocs) {
        const loc = locations.find((x) => x.name === name);
        if (loc) {
          loc.linkedBeatIds.push(id);
          if (!loc.linkedChapterNums.includes(chapterNum)) {
            loc.linkedChapterNums.push(chapterNum);
          }
        }
      }
      totalBeatCount += 1;
      return {
        id,
        chapterNum,
        num: b.num,
        title: b.title || `Beat ${b.num}`,
        ...fields,
        rawBlock: b.rawBlock,
        wordCount: countWords(b.text),
        characters: mentionedChars,
        locations: mentionedLocs
      };
    });

    const wc = countWords(raw);
    totalWords += wc;
    chapters.push({
      chapterNum,
      dirName,
      title: chapterTitle,
      path: relPath,
      raw,
      wordCount: wc,
      beats
    });
  }

  chapters.sort((a, b) => a.chapterNum - b.chapterNum);
  const storySections = parseStorySoFarSections(storySoFarRaw);
  const layout = await readLayout(cwd);

  return {
    storySoFar: {
      path: STORY_SO_FAR_REL_PATH,
      raw: storySoFarRaw,
      wordCount: countWords(storySoFarRaw),
      sections: storySections
    },
    chapters,
    characters: characters.filter((c) => c.linkedBeatIds.length > 0 || c.linkedChapterNums.length > 0),
    locations: locations.filter((l) => l.linkedBeatIds.length > 0 || l.linkedChapterNums.length > 0),
    layout,
    stats: {
      chapterCount: chapters.length,
      beatCount: totalBeatCount,
      characterCount: characters.filter((c) => c.linkedBeatIds.length > 0).length,
      locationCount: locations.filter((l) => l.linkedBeatIds.length > 0).length,
      totalWords
    }
  };
}

export async function saveMemoryBeat(cwd, { chapterNum, beatNum, title = '', facts = '', dialogue = '', sensory = '', endState = '' } = {}) {
  const chNum = Number(chapterNum);
  const bNum = Number(beatNum);
  if (!Number.isInteger(chNum) || chNum < 1 || !Number.isInteger(bNum) || bNum < 1) {
    throw new Error('Valid chapterNum and beatNum are required.');
  }

  await ensureCondensedDirectories(cwd, chNum);
  const filePath = getChapterSoFarPath(chNum, cwd);
  const relPath = `.condensed/chapters/chapter-${padChapter(chNum)}/${CHAPTER_SO_FAR_FILE}`;

  let currentFile = '';
  try {
    currentFile = await fs.readFile(filePath, 'utf8');
    await createBackup(filePath, cwd);
  } catch {
    currentFile = `# Chapter ${chNum} Condensed Continuity\n`;
  }

  const beats = parseCondensedBeats(currentFile);
  const serializedBody = serializeBeatFields({ facts, dialogue, sensory, endState });
  const idx = beats.findIndex((b) => b.num === bNum);
  if (idx !== -1) {
    beats[idx] = {
      num: bNum,
      title: String(title || beats[idx].title || '').trim(),
      text: serializedBody
    };
  } else {
    beats.push({
      num: bNum,
      title: String(title || `Beat ${bNum}`).trim(),
      text: serializedBody
    });
  }

  const updated = formatCondensedBeatsFile(`Chapter ${chNum} Condensed Continuity`, beats);
  await fs.writeFile(filePath, updated, 'utf8');
  return { path: relPath, chapterNum: chNum, beatNum: bNum };
}

export async function saveMemoryStorySection(cwd, { sectionId = '', title = '', facts = '', endState = '' } = {}) {
  await ensureCondensedDirectories(cwd);
  const filePath = path.join(cwd, CONDENSED_DIR, 'story-so-far.md');

  let currentFile = '';
  try {
    currentFile = await fs.readFile(filePath, 'utf8');
    await createBackup(filePath, cwd);
  } catch {
    currentFile = '# Story So Far\n';
  }

  const sections = parseStorySoFarSections(currentFile);
  const bodyLines = [];
  if (String(facts || '').trim()) {
    bodyLines.push(`- **Facts & Milestones:** ${String(facts).trim()}`);
  }
  if (String(endState || '').trim()) {
    bodyLines.push(`- **End State:** ${String(endState).trim()}`);
  }
  const newBody = bodyLines.join('\n') || String(facts || '').trim();

  let updated = currentFile;
  const target = sections.find((s) => s.id === sectionId || (title && s.title === title));
  if (target && currentFile.includes(target.rawBlock)) {
    const isTopLevelHeading = /^##+\s+/m.test(target.rawBlock);
    const replacement = isTopLevelHeading
      ? `## ${String(title || target.title).trim()}\n${newBody}`
      : `# Story So Far\n\n${newBody}`;
    updated = currentFile.replace(target.rawBlock, replacement);
  } else {
    const cleanTitle = String(title || 'Story Summary').trim();
    updated = `${currentFile.trim()}\n\n## ${cleanTitle}\n${newBody}\n`;
  }

  await fs.writeFile(filePath, `${updated.trim()}\n`, 'utf8');
  return { path: STORY_SO_FAR_REL_PATH };
}

export async function saveMemoryRawFile(cwd, { target = 'story-so-far', chapterNum = null, content = '' } = {}) {
  if (target !== 'story-so-far' && target !== 'chapter') {
    throw new Error(`Invalid memory target "${target}". Expected "story-so-far" or "chapter".`);
  }
  await ensureCondensedDirectories(cwd, target === 'chapter' ? Number(chapterNum) : null);
  let filePath;
  let relPath;
  if (target === 'chapter') {
    const chNum = Number(chapterNum);
    if (!Number.isInteger(chNum) || chNum < 1) {
      throw new Error('Valid chapterNum is required for chapter memory.');
    }
    filePath = getChapterSoFarPath(chNum, cwd);
    relPath = `.condensed/chapters/chapter-${padChapter(chNum)}/${CHAPTER_SO_FAR_FILE}`;
  } else {
    filePath = path.join(cwd, CONDENSED_DIR, 'story-so-far.md');
    relPath = STORY_SO_FAR_REL_PATH;
  }

  try {
    await fs.access(filePath);
    await createBackup(filePath, cwd);
  } catch {}

  await fs.writeFile(filePath, String(content ?? ''), 'utf8');
  return { path: relPath };
}
