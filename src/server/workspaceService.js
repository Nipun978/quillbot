import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackup } from '../config/backupManager.js';
import { loadState } from '../config/stateManager.js';
import { isIntendedFreeTierFile } from '../rag/fileSync.js';
import { parseBeatsFromPlan, parseChapterPlanHeader, parseChapterBeats } from '../workflows/writeChapter.js';
import {
  normalizeBibleEntityKind,
  parseBibleEntries,
  upsertBibleEntryByHeading,
  deleteBibleEntryByHeading,
  extractPrimaryHeadingName,
  extractEntryAliasesAndId
} from '../parsers/bibleParser.js';

import { getEffectiveTierPolicy, isPaidTier } from '../llm/tierPolicy.js';

const BLOCKED_PATH_PREFIXES = ['.git', 'node_modules', '.quillbot/index', '.quillbot/backups'];
const PROTECTED_WRITE_FILES = new Set(['.quillbot/config.json', '.quillbot/state.json', '.quillbot/usage-ledger.json']);
const PROTECTED_DIRS = new Set(['.quillbot']);
const fileMetaCache = new Map();

function isBlockedSecretFile(lowerNormalized = '') {
  const base = path.posix.basename(lowerNormalized);
  return base === '.env' || base.startsWith('.env.');
}

function isRealPathInside(realRoot, realTarget) {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Verifies that fullPath (or its nearest existing ancestor when creating new files)
 * stays strictly inside cwd after symlink resolution.
 */
export async function assertRealPathInsideRoot(cwd, fullPath) {
  const root = path.resolve(cwd);
  let realRoot;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    realRoot = root;
  }

  let candidate = path.resolve(fullPath);
  while (true) {
    try {
      const realCandidate = await fs.realpath(candidate);
      if (!isRealPathInside(realRoot, realCandidate)) {
        throw new Error('Resolved path escapes workspace root via symlink.');
      }
      return realCandidate;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const parent = path.dirname(candidate);
        if (parent === candidate) {
          throw new Error('Resolved path escapes workspace root.');
        }
        candidate = parent;
        continue;
      }
      throw err;
    }
  }
}

export function normalizeRelPath(relPath = '') {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

/**
 * Resolves a workspace-relative path safely inside cwd, preventing directory traversal
 * and blocking protected git/index/secret config paths (case-insensitive for Windows).
 */
export function resolveSafeWorkspacePath(cwd, relPath, { forWrite = false } = {}) {
  const normalized = normalizeRelPath(relPath);
  if (!normalized || normalized.includes('\0')) {
    throw new Error('Invalid file path.');
  }
  const segments = normalized.split('/');
  if (segments.some((s) => s === '..' || s === '.')) {
    throw new Error('Path traversal is not permitted.');
  }
  const lowerNormalized = normalized.toLowerCase();
  if (isBlockedSecretFile(lowerNormalized)) {
    throw new Error('Access to secret environment file is denied.');
  }
  for (const blocked of BLOCKED_PATH_PREFIXES) {
    const blockedLower = blocked.toLowerCase();
    if (lowerNormalized === blockedLower || lowerNormalized.startsWith(`${blockedLower}/`)) {
      throw new Error(`Access to protected path "${blocked}" is denied.`);
    }
  }
  if (lowerNormalized.startsWith('.quillbot/.corrupted_index')) {
    throw new Error('Access to internal index directory is denied.');
  }
  if (forWrite && PROTECTED_DIRS.has(lowerNormalized)) {
    throw new Error(`Direct modification of protected directory "${normalized}" is denied.`);
  }
  if (PROTECTED_WRITE_FILES.has(lowerNormalized)) {
    throw new Error(
      forWrite
        ? `Direct writes to "${normalized}" are blocked; use configuration APIs instead.`
        : `Direct read access to "${normalized}" is denied.`
    );
  }

  const root = path.resolve(cwd);
  const fullPath = path.resolve(root, normalized);
  if (fullPath !== root && !fullPath.startsWith(`${root}${path.sep}`)) {
    throw new Error('Resolved path escapes workspace root.');
  }
  try {
    const realRoot = fsSync.realpathSync.native ? fsSync.realpathSync.native(root) : fsSync.realpathSync(root);
    let candidate = fullPath;
    while (true) {
      let existsOrLstat = false;
      try {
        const lst = fsSync.lstatSync(candidate);
        existsOrLstat = true;
        if (lst.isSymbolicLink()) {
          const linkTarget = path.resolve(path.dirname(candidate), fsSync.readlinkSync(candidate));
          const realTarget = fsSync.existsSync(linkTarget)
            ? (fsSync.realpathSync.native ? fsSync.realpathSync.native(linkTarget) : fsSync.realpathSync(linkTarget))
            : linkTarget;
          if (!isRealPathInside(realRoot, realTarget)) {
            throw new Error('Resolved path escapes workspace root via symlink.');
          }
        }
      } catch (statErr) {
        if (statErr?.message?.includes('escapes workspace root')) throw statErr;
      }
      if (existsOrLstat && fsSync.existsSync(candidate)) {
        const realCandidate = fsSync.realpathSync.native
          ? fsSync.realpathSync.native(candidate)
          : fsSync.realpathSync(candidate);
        if (!isRealPathInside(realRoot, realCandidate)) {
          throw new Error('Resolved path escapes workspace root via symlink.');
        }
        break;
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  } catch (err) {
    if (err?.message?.includes('escapes workspace root')) {
      throw err;
    }
  }
  return { normalized, fullPath };
}

export function countWords(text = '') {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

async function computeSha256(fullPath) {
  try {
    const buf = await fs.readFile(fullPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

function getRagStatusForFile(relPath, currentHash, config = {}, state = {}) {
  const norm = normalizeRelPath(relPath);
  const ext = path.extname(norm).toLowerCase();
  if (norm === '.quillbot/author-taste.md') {
    const savedHash = state?.fileHashes?.[norm];
    if (savedHash && currentHash && savedHash === currentHash) {
      return { ragStatus: 'indexed', authorityTier: 4 };
    }
    return { ragStatus: 'stale', authorityTier: 4 };
  }

  const isTrackableRoot =
    norm.startsWith('story-bible/') ||
    /^project\/chapter-\d+\/[^/]+$/i.test(norm) ||
    norm.startsWith('.condensed/') ||
    norm.startsWith('conversations/archive/');

  if (!isTrackableRoot || (ext !== '.md' && ext !== '.txt')) {
    return { ragStatus: 'untracked', authorityTier: null };
  }

  let authorityTier = 3;
  if (norm.startsWith('story-bible/')) authorityTier = 1;
  else if (norm.startsWith('project/') || norm.startsWith('.condensed/')) authorityTier = 2;

  const isPaid = isPaidTier(config);
  const isExplicitFree = config?.apiTier === 'free' || (Boolean(config?.apiTier) && !isPaid);
  if (isExplicitFree && !isIntendedFreeTierFile(norm)) {
    return { ragStatus: 'omitted-free-tier', authorityTier };
  }

  const savedHash = state?.fileHashes?.[norm];
  if (savedHash && currentHash && savedHash === currentHash) {
    return { ragStatus: 'indexed', authorityTier };
  }
  return { ragStatus: 'stale', authorityTier };
}

async function scanDirectoryTree(dirFullPath, cwd, config, state, { includeHidden = false } = {}) {
  let entries;
  try {
    entries = await fs.readdir(dirFullPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const sorted = [...entries].sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });

  const nodes = [];
  for (const entry of sorted) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.sf') continue;
    const fullPath = path.join(dirFullPath, entry.name);
    const relPath = normalizeRelPath(path.relative(cwd, fullPath));

    if (relPath === '.quillbot/index' || relPath.startsWith('.quillbot/.corrupted_index')) continue;
    if (!includeHidden && (
      relPath === '.quillbot/config.json' ||
      relPath === '.quillbot/state.json' ||
      relPath === '.quillbot/backups' ||
      relPath === 'logs'
    )) continue;

    if (entry.isDirectory()) {
      const children = await scanDirectoryTree(fullPath, cwd, config, state, { includeHidden });
      nodes.push({
        type: 'dir',
        name: entry.name,
        path: relPath,
        children
      });
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        continue;
      }

      let wordCount = 0;
      let hash = null;
      if (ext === '.md' || ext === '.txt' || ext === '.json' || ext === '.log') {
        const cached = fileMetaCache.get(fullPath);
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          wordCount = cached.wordCount;
          hash = cached.hash;
        } else {
          try {
            const text = await fs.readFile(fullPath, 'utf8');
            wordCount = countWords(text);
            if (ext === '.md' || ext === '.txt') {
              hash = crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
            }
            if (fileMetaCache.size > 2000) fileMetaCache.clear();
            fileMetaCache.set(fullPath, { mtimeMs: stat.mtimeMs, size: stat.size, wordCount, hash });
          } catch {}
        }
      }

      const { ragStatus, authorityTier } = getRagStatusForFile(relPath, hash, config, state);
      nodes.push({
        type: 'file',
        name: entry.name,
        path: relPath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        wordCount,
        ragStatus,
        authorityTier
      });
    }
  }
  return nodes;
}

/**
 * Builds both the structured Novel Explorer view and full raw workspace directory tree.
 */
export async function getWorkspaceTree(cwd, config = {}) {
  const state = await loadState(cwd);

  const storyBible = await scanDirectoryTree(path.join(cwd, 'story-bible'), cwd, config, state);
  const condensed = await scanDirectoryTree(path.join(cwd, '.condensed'), cwd, config, state);
  const exportsList = await scanDirectoryTree(path.join(cwd, 'exports'), cwd, config, state);
  const rawTree = await scanDirectoryTree(cwd, cwd, config, state, { includeHidden: false });

  // Build structured chapters list
  const projectDir = path.join(cwd, 'project');
  const chapters = [];
  try {
    const chEntries = await fs.readdir(projectDir, { withFileTypes: true });
    const chapterDirs = chEntries
      .filter((e) => e.isDirectory() && /^chapter-(\d+)$/i.test(e.name))
      .map((e) => {
        const m = e.name.match(/^chapter-(\d+)$/i);
        return { name: e.name, num: parseInt(m[1], 10), fullPath: path.join(projectDir, e.name) };
      })
      .sort((a, b) => a.num - b.num);

    for (const ch of chapterDirs) {
      const files = await scanDirectoryTree(ch.fullPath, cwd, config, state);
      let title = `Chapter ${ch.num}`;
      let plannedBeats = [];
      let writtenBeatNums = [];
      let proseWords = 0;

      try {
        const planRaw = await fs.readFile(path.join(ch.fullPath, 'plan.md'), 'utf8');
        const header = parseChapterPlanHeader(planRaw);
        if (header.title) title = header.title;
        plannedBeats = parseBeatsFromPlan(planRaw).map((b) => ({
          num: b.num,
          title: b.title,
          characters: b.characters,
          setting: b.setting || b.location
        }));
      } catch {}

      try {
        const chRaw = await fs.readFile(path.join(ch.fullPath, 'chapter.md'), 'utf8');
        proseWords = countWords(chRaw.replace(/<!-- BEAT \d+ -->/g, ''));
        const { beatsMap } = parseChapterBeats(chRaw);
        writtenBeatNums = Array.from(beatsMap.keys()).sort((a, b) => a - b);
      } catch {}

      chapters.push({
        num: ch.num,
        dirName: ch.name,
        path: `project/${ch.name}`,
        title,
        proseWords,
        plannedBeats,
        writtenBeatNums,
        files
      });
    }
  } catch {}

  const instructionsPath = path.join(cwd, '.quillbot', 'instructions.md');
  let instructionsFile = null;
  try {
    const stat = await fs.stat(instructionsPath);
    const text = await fs.readFile(instructionsPath, 'utf8');
    instructionsFile = {
      type: 'file',
      name: 'instructions.md',
      path: '.quillbot/instructions.md',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      wordCount: countWords(text),
      ragStatus: 'untracked',
      authorityTier: null
    };
  } catch {}

  const authorTastePath = path.join(cwd, '.quillbot', 'author-taste.md');
  let authorTasteFile = null;
  try {
    const stat = await fs.stat(authorTastePath);
    const text = await fs.readFile(authorTastePath, 'utf8');
    const hash = crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
    const { ragStatus, authorityTier } = getRagStatusForFile('.quillbot/author-taste.md', hash, config, state);
    authorTasteFile = {
      type: 'file',
      name: 'author-taste.md',
      path: '.quillbot/author-taste.md',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      wordCount: countWords(text),
      ragStatus,
      authorityTier
    };
  } catch {}

  const findFileNode = (nodes, relTarget) => {
    for (const n of nodes || []) {
      if (n.type === 'file' && n.path === relTarget) return n;
      if (n.type === 'dir' && n.children) {
        const hit = findFileNode(n.children, relTarget);
        if (hit) return hit;
      }
    }
    return null;
  };

  const buildEntityGroup = async (kind) => {
    const info = normalizeBibleEntityKind(kind);
    const fileNode = findFileNode(storyBible, info.relPath);
    if (!fileNode) {
      return {
        kind: info.kind,
        filePath: info.relPath,
        exists: false,
        ragStatus: 'untracked',
        entries: []
      };
    }
    let raw = '';
    try {
      raw = await fs.readFile(path.join(cwd, info.relPath), 'utf8');
    } catch {}
    const parsed = parseBibleEntries(raw).map((e) => ({
      id: e.id,
      name: e.name,
      wordCount: e.wordCount,
      headingLevel: e.headingLevel
    }));
    return {
      kind: info.kind,
      filePath: info.relPath,
      exists: true,
      ragStatus: fileNode.ragStatus || 'untracked',
      entries: parsed
    };
  };

  const [characters, locations] = await Promise.all([
    buildEntityGroup('characters'),
    buildEntityGroup('locations')
  ]);

  return {
    storyBible,
    characters,
    locations,
    chapters,
    condensed,
    exports: exportsList,
    instructionsFile,
    authorTasteFile,
    rawTree,
    activeChapter: state.activeChapter || 1,
    activeBeat: state.activeBeat || 1
  };
}

/**
 * Reads a workspace file and extracts beat metadata if it is a plan.md or chapter.md.
 */
export async function readWorkspaceFile(cwd, relPath) {
  const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, relPath);
  await assertRealPathInsideRoot(cwd, fullPath);
  const content = await fs.readFile(fullPath, 'utf8');
  const stat = await fs.stat(fullPath);

  const result = {
    path: normalized,
    name: path.basename(normalized),
    content,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    wordCount: countWords(content),
    lineCount: content.split(/\r?\n/).length
  };

  if (/^project\/chapter-\d+\/plan\.md$/i.test(normalized)) {
    result.fileKind = 'plan';
    result.planHeader = parseChapterPlanHeader(content);
    result.beats = parseBeatsFromPlan(content).map((b) => ({
      num: b.num,
      title: b.title,
      characters: b.characters,
      setting: b.setting || b.location,
      planningCreativity: b.planningCreativity
    }));
  } else if (/^project\/chapter-\d+\/chapter\.md$/i.test(normalized)) {
    result.fileKind = 'chapter';
    const { beatsMap } = parseChapterBeats(content);
    result.beats = Array.from(beatsMap.entries())
      .sort(([a], [b]) => a - b)
      .map(([num, prose]) => ({
        num,
        wordCount: countWords(prose),
        preview: prose.slice(0, 80)
      }));
  } else if (normalized.startsWith('story-bible/')) {
    result.fileKind = 'story-bible';
  } else if (normalized.startsWith('.condensed/')) {
    result.fileKind = 'condensed';
  } else {
    result.fileKind = 'markdown';
  }

  return result;
}

/**
 * Saves content to a workspace file after creating a timestamped backup in .quillbot/backups/.
 */
export async function writeWorkspaceFile(cwd, relPath, content = '', { skipBackup = false } = {}) {
  const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, relPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const backupPath = skipBackup ? null : await createBackup(fullPath, cwd);
  await fs.writeFile(fullPath, String(content ?? ''), 'utf8');
  const stat = await fs.stat(fullPath);

  return {
    path: normalized,
    wordCount: countWords(content),
    mtimeMs: stat.mtimeMs,
    backupPath: backupPath ? normalizeRelPath(path.relative(cwd, backupPath)) : null
  };
}

/**
 * Creates a new file or folder inside the workspace.
 */
export async function createWorkspaceEntry(cwd, relPath, { type = 'file', content = '' } = {}) {
  const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, relPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);
  try {
    await fs.access(fullPath);
    throw new Error(`"${normalized}" already exists.`);
  } catch (err) {
    if (err.message.includes('already exists')) throw err;
  }

  if (type === 'dir') {
    await fs.mkdir(fullPath, { recursive: true });
    return { path: normalized, type: 'dir' };
  }

  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const initialContent = content || (normalized.endsWith('.md')
    ? `# ${path.basename(normalized, '.md').replace(/[-_]/g, ' ')}\n\n`
    : '');
  await fs.writeFile(fullPath, initialContent, 'utf8');
  const stat = await fs.stat(fullPath);
  return {
    path: normalized,
    type: 'file',
    wordCount: countWords(initialContent),
    mtimeMs: stat.mtimeMs
  };
}

/**
 * Scaffolds an empty chapter directory project/chapter-XX/.
 */
export async function createChapterScaffold(cwd, chapterNum) {
  const num = Number(chapterNum);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error('Chapter number must be a positive integer.');
  }
  const padded = String(num).padStart(2, '0');
  const relDir = `project/chapter-${padded}`;
  const { fullPath } = resolveSafeWorkspacePath(cwd, relDir, { forWrite: true });
  await fs.mkdir(fullPath, { recursive: true });
  return { chapterNum: num, path: relDir };
}

export async function renameChapterTitle(cwd, chapterNum, rawNewTitle) {
  const num = Number(chapterNum);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error('Chapter number must be a positive integer.');
  }
  const newTitle = String(rawNewTitle || '').replace(/\r?\n/g, ' ').trim();
  if (!newTitle) {
    throw new Error('Chapter title cannot be empty.');
  }
  const padded = String(num).padStart(2, '0');
  const relPlan = `project/chapter-${padded}/plan.md`;
  const { fullPath: planFull } = resolveSafeWorkspacePath(cwd, relPlan, { forWrite: true });
  await assertRealPathInsideRoot(cwd, planFull);

  const changedPaths = [];
  let planExists = false;
  let planContent = '';
  try {
    planContent = await fs.readFile(planFull, 'utf8');
    planExists = true;
  } catch {}

  await fs.mkdir(path.dirname(planFull), { recursive: true });
  const headingLine = `# Chapter ${num}: ${newTitle}`;
  let updatedPlan = '';
  if (planExists) {
    await createBackup(planFull, cwd);
    if (/^#\s+Chapter\s+\d+[^\n]*$/m.test(planContent)) {
      updatedPlan = planContent.replace(/^#\s+Chapter\s+\d+[^\n]*$/m, headingLine);
    } else if (/^#\s+[^\n]*$/m.test(planContent)) {
      updatedPlan = planContent.replace(/^#\s+[^\n]*$/m, headingLine);
    } else {
      updatedPlan = `${headingLine}\n\n${planContent}`;
    }
  } else {
    updatedPlan = `${headingLine}\n\n## Chapter Summary\n\n## Beats\n`;
  }
  await fs.writeFile(planFull, updatedPlan, 'utf8');
  changedPaths.push(relPlan);

  const relChapter = `project/chapter-${padded}/chapter.md`;
  try {
    const { fullPath: chFull } = resolveSafeWorkspacePath(cwd, relChapter, { forWrite: true });
    const chContent = await fs.readFile(chFull, 'utf8');
    if (/^#\s+Chapter\s+\d+\s*:[^\n]*$/m.test(chContent)) {
      await createBackup(chFull, cwd);
      const updatedCh = chContent.replace(/^#\s+Chapter\s+\d+\s*:[^\n]*$/m, headingLine);
      await fs.writeFile(chFull, updatedCh, 'utf8');
      changedPaths.push(relChapter);
    }
  } catch {}

  return { chapterNum: num, title: newTitle, changedPaths };
}

/**
 * Renames or moves a workspace file/folder safely inside cwd.
 */
export async function renameWorkspaceEntry(cwd, oldRelPath, newRelPath) {
  const src = resolveSafeWorkspacePath(cwd, oldRelPath, { forWrite: true });
  const dst = resolveSafeWorkspacePath(cwd, newRelPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, src.fullPath);
  await assertRealPathInsideRoot(cwd, dst.fullPath);

  await fs.access(src.fullPath);
  if (dst.fullPath.startsWith(`${src.fullPath}${path.sep}`)) {
    throw new Error('Cannot move a directory into itself.');
  }
  try {
    await fs.access(dst.fullPath);
    throw new Error(`Target "${dst.normalized}" already exists.`);
  } catch (err) {
    if (err.message.includes('already exists')) throw err;
  }

  await fs.mkdir(path.dirname(dst.fullPath), { recursive: true });
  await fs.rename(src.fullPath, dst.fullPath);
  return { oldPath: src.normalized, newPath: dst.normalized };
}

/**
 * Backs up (for files) and deletes a workspace file or directory, purging any LanceDB chunks.
 */
export async function deleteWorkspaceEntry(cwd, relPath, vectorStore = null) {
  const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, relPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);
  const stat = await fs.stat(fullPath);
  let backupPath = null;

  if (stat.isFile()) {
    backupPath = await createBackup(fullPath, cwd);
    await fs.unlink(fullPath);
    if (vectorStore && typeof vectorStore.deleteBySourcePath === 'function') {
      await vectorStore.deleteBySourcePath(normalized);
    }
  } else if (stat.isDirectory()) {
    const queue = [fullPath];
    while (queue.length > 0) {
      const curr = queue.shift();
      const children = await fs.readdir(curr, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        const childFull = path.join(curr, child.name);
        if (child.isDirectory()) {
          queue.push(childFull);
        } else if (child.isFile()) {
          const bak = await createBackup(childFull, cwd).catch(() => null);
          if (!backupPath && bak) backupPath = bak;
        }
      }
    }
    await fs.rm(fullPath, { recursive: true, force: true });
    if (vectorStore && typeof vectorStore.deleteBySourcePrefix === 'function') {
      await vectorStore.deleteBySourcePrefix(normalized);
    } else if (vectorStore && typeof vectorStore.deleteBySourcePath === 'function') {
      await vectorStore.deleteBySourcePath(normalized);
    }
  }

  return {
    deletedPath: normalized,
    backupPath: backupPath ? normalizeRelPath(path.relative(cwd, backupPath)) : null
  };
}

/**
 * Uploads a reference document into story-bible/references/ (Paid tier only).
 */
export async function uploadReferenceFile(cwd, filename, content, config = {}) {
  const policy = config?.tierSimulation !== undefined && config?.tierSimulation !== ''
    ? getEffectiveTierPolicy(config)
    : { allowReferences: config?.apiTier === 'paid' || config?.apiTier === 'developer' };
  if (!policy.allowReferences) {
    throw new Error('Uploading external reference materials is disabled while simulating Free Tier. Switch Tier Simulation to Off or Paid.');
  }

  const base = path.basename(String(filename || 'reference'), path.extname(String(filename || '')));
  const sanitized = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || `reference-${Date.now()}`;
  const relPath = `story-bible/references/${sanitized}.md`;
  return writeWorkspaceFile(cwd, relPath, String(content || '').trim() + '\n');
}

/**
 * Reads a single character or location section from story-bible/characters.md or locations.md.
 */
export async function readBibleEntity(cwd, rawKind, name) {
  const info = normalizeBibleEntityKind(rawKind);
  const targetName = String(name || '').trim();
  if (!targetName) {
    throw new Error('Entity name is required.');
  }
  const { fullPath } = resolveSafeWorkspacePath(cwd, info.relPath);
  await assertRealPathInsideRoot(cwd, fullPath);
  const raw = await fs.readFile(fullPath, 'utf8');
  const stat = await fs.stat(fullPath);
  const entries = parseBibleEntries(raw);
  const match = entries.find((e) => e.name.toLowerCase() === targetName.toLowerCase());
  if (!match) {
    const err = new Error(`${info.kind === 'characters' ? 'Character' : 'Location'} "${targetName}" not found in ${info.relPath}.`);
    err.code = 'ENOENT';
    throw err;
  }
  return {
    kind: info.kind,
    filePath: info.relPath,
    id: match.id,
    name: match.name,
    content: match.rawBlock,
    wordCount: match.wordCount,
    headingLevel: match.headingLevel,
    mtimeMs: stat.mtimeMs
  };
}

/**
 * Safely creates, updates, or renames a single character/location section inside
 * story-bible/characters.md or story-bible/locations.md with a timestamped backup.
 */
export async function saveBibleEntity(cwd, rawKind, { originalName = '', content = '' } = {}) {
  const info = normalizeBibleEntityKind(rawKind);
  const { fullPath } = resolveSafeWorkspacePath(cwd, info.relPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);

  let existing = '';
  try {
    existing = await fs.readFile(fullPath, 'utf8');
  } catch {}

  const updated = upsertBibleEntryByHeading(existing, {
    originalName,
    entryBlock: content,
    defaultDocTitle: info.defaultDocTitle
  });

  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const backupPath = existing ? await createBackup(fullPath, cwd) : null;
  await fs.writeFile(fullPath, updated, 'utf8');
  const stat = await fs.stat(fullPath);
  const nextName = extractPrimaryHeadingName(content, originalName || 'Entry');

  return {
    kind: info.kind,
    filePath: info.relPath,
    name: nextName,
    content: String(content || '').trim(),
    wordCount: countWords(content),
    mtimeMs: stat.mtimeMs,
    backupPath: backupPath ? normalizeRelPath(path.relative(cwd, backupPath)) : null
  };
}

/**
 * Safely deletes a single character/location section from story-bible/characters.md
 * or story-bible/locations.md after creating a timestamped backup.
 */
export async function deleteBibleEntity(cwd, rawKind, name) {
  const info = normalizeBibleEntityKind(rawKind);
  const targetName = String(name || '').trim();
  if (!targetName) {
    throw new Error('Entity name is required.');
  }
  const { fullPath } = resolveSafeWorkspacePath(cwd, info.relPath, { forWrite: true });
  await assertRealPathInsideRoot(cwd, fullPath);
  const existing = await fs.readFile(fullPath, 'utf8');
  const existingEntries = parseBibleEntries(existing);
  const deletedEntry = existingEntries.find((e) => e.name.toLowerCase() === targetName.toLowerCase());
  const res = deleteBibleEntryByHeading(existing, targetName);
  if (!res.deleted) {
    const err = new Error(`${info.kind === 'characters' ? 'Character' : 'Location'} "${targetName}" not found.`);
    err.code = 'ENOENT';
    throw err;
  }
  const meta = deletedEntry ? extractEntryAliasesAndId(deletedEntry.rawBlock) : { id: '', aliases: [] };
  const deletedLineRange = deletedEntry
    ? { startLine: deletedEntry.lineStart, endLine: deletedEntry.lineEnd }
    : null;
  const backupPath = await createBackup(fullPath, cwd);
  await fs.writeFile(fullPath, res.content, 'utf8');
  return {
    kind: info.kind,
    filePath: info.relPath,
    deletedName: res.deletedName,
    deletedId: meta.id || '',
    deletedAliases: meta.aliases || [],
    deletedLineRange,
    deletedContent: deletedEntry?.rawBlock || '',
    backupPath: backupPath ? normalizeRelPath(path.relative(cwd, backupPath)) : null
  };
}

function detectBeatFromLines(lines, lineIdx) {
  for (let i = lineIdx; i >= 0; i--) {
    const l = lines[i];
    const commentMatch = l.match(/<!--\s*BEAT\s+(\d+)\s*-->/i);
    if (commentMatch) return parseInt(commentMatch[1], 10);
    const headingMatch = l.match(/^#{2,3}\s*Beat\s+(\d+)\b/i);
    if (headingMatch) return parseInt(headingMatch[1], 10);
  }
  return null;
}

function detectBibleEntityFromLines(relPath, lines, lineIdx) {
  const norm = normalizeRelPath(relPath).toLowerCase();
  let entityKind = null;
  if (norm === 'story-bible/characters.md') entityKind = 'characters';
  else if (norm === 'story-bible/locations.md') entityKind = 'locations';
  if (!entityKind) return { entityKind: null, entityName: null };

  for (let i = lineIdx; i >= 0; i--) {
    const m = lines[i].match(/^#{2,3}\s+(.+?)\s*$/);
    if (m) {
      return { entityKind, entityName: m[1].trim() };
    }
  }
  return { entityKind: null, entityName: null };
}

function makeLineSnippet(lineText, matchIdx, matchLen, maxLen = 140) {
  const clean = String(lineText || '').replace(/\t/g, ' ');
  if (clean.length <= maxLen) return clean.trim();
  const half = Math.floor((maxLen - matchLen) / 2);
  let start = Math.max(0, matchIdx - half);
  let end = Math.min(clean.length, start + maxLen);
  if (end - start < maxLen) {
    start = Math.max(0, end - maxLen);
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

/**
 * Fast case-insensitive exact substring search across workspace markdown/text files.
 * Excludes exports/ and conversations/archive/ by default unless includeArchives is true.
 */
export async function searchWorkspaceContent(
  cwd,
  rawQuery,
  { includeArchives = false, maxResults = 30, maxPerFile = 5, config = {} } = {}
) {
  const query = String(rawQuery || '').trim();
  if (!query || query.length < 2) return [];
  const lowerQuery = query.toLowerCase();

  const roots = [
    path.join(cwd, 'project'),
    path.join(cwd, 'story-bible'),
    path.join(cwd, '.condensed')
  ];
  const singleFiles = [
    path.join(cwd, '.quillbot', 'instructions.md'),
    path.join(cwd, '.quillbot', 'author-taste.md')
  ];
  if (includeArchives) {
    roots.push(path.join(cwd, 'exports'));
    roots.push(path.join(cwd, 'conversations', 'archive'));
  }

  const isPaid = isPaidTier(config);
  const candidateFiles = [];

  const walk = async (dir) => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.condensed') continue;
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        const rel = normalizeRelPath(path.relative(cwd, full));
        if (!isPaid && rel.toLowerCase().startsWith('story-bible/references/')) continue;
        candidateFiles.push({ full, rel });
      }
    }
  };

  for (const r of roots) {
    await walk(r);
  }
  for (const sf of singleFiles) {
    try {
      await fs.access(sf);
      candidateFiles.push({ full: sf, rel: normalizeRelPath(path.relative(cwd, sf)) });
    } catch {}
  }

  const hits = [];
  for (const { full, rel } of candidateFiles) {
    if (hits.length >= maxResults) break;
    let text = '';
    try {
      text = await fs.readFile(full, 'utf8');
    } catch {
      continue;
    }
    if (!text.toLowerCase().includes(lowerQuery)) continue;

    const lines = text.split(/\r?\n/);
    const isChapterOrPlan = /^project\/chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(rel);
    let perFileCount = 0;

    for (let i = 0; i < lines.length; i++) {
      if (hits.length >= maxResults || perFileCount >= maxPerFile) break;
      const line = lines[i];
      const col = line.toLowerCase().indexOf(lowerQuery);
      if (col === -1) continue;

      const beatNum = isChapterOrPlan ? detectBeatFromLines(lines, i) : null;
      const { entityKind, entityName } = detectBibleEntityFromLines(rel, lines, i);

      hits.push({
        path: rel,
        name: path.basename(rel),
        line: i + 1,
        column: col + 1,
        snippet: makeLineSnippet(line, col, query.length),
        beatNum,
        entityKind,
        entityName
      });
      perFileCount += 1;
    }
  }

  return hits;
}
