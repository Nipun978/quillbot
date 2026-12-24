import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackup } from '../config/backupManager.js';
import { loadState } from '../config/stateManager.js';
import { isIntendedFreeTierFile } from '../rag/fileSync.js';
import { parseBeatsFromPlan, parseChapterPlanHeader, parseChapterBeats } from '../workflows/writeChapter.js';

const BLOCKED_PATH_PREFIXES = ['.git', 'node_modules', '.quillbot/index', '.quillbot/backups'];
const PROTECTED_WRITE_FILES = new Set(['.quillbot/config.json', '.quillbot/state.json']);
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
      if (fsSync.existsSync(candidate)) {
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

  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';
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

  return {
    storyBible,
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
  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';
  if (!isPaid) {
    throw new Error('Uploading external reference materials requires a Paid / Developer tier Groq API key.');
  }

  const base = path.basename(String(filename || 'reference'), path.extname(String(filename || '')));
  const sanitized = base
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || `reference-${Date.now()}`;
  const relPath = `story-bible/references/${sanitized}.md`;
  return writeWorkspaceFile(cwd, relPath, String(content || '').trim() + '\n');
}
