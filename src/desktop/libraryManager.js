import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  hasConfig,
  loadConfig,
  saveConfig,
  getDefaultConfig,
  ensureProjectDirectories,
  updateInstructionsFile
} from '../config/configManager.js';
import { loadState } from '../config/stateManager.js';

export const LIBRARY_META_DIR = '.quillbot-library';
export const LIBRARY_META_FILE = 'library.json';

function isPathInside(parentDir, childDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childDir));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function slugifyProjectName(name = '') {
  const slug = String(name || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'untitled-novel';
}

function countWords(text = '') {
  const cleaned = String(text || '').replace(/<!--\s*BEAT\s+\d+\s*-->/gi, ' ');
  const tokens = cleaned.trim().split(/\s+/).filter(Boolean);
  return tokens.length;
}

export function getLibraryMetaPath(libraryDir) {
  return path.join(path.resolve(libraryDir), LIBRARY_META_DIR, LIBRARY_META_FILE);
}

async function readLibraryMetaRaw(libraryDir) {
  const metaPath = getLibraryMetaPath(libraryDir);
  try {
    const raw = await fs.readFile(metaPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: 1,
      createdAt: parsed.createdAt || new Date().toISOString(),
      updatedAt: parsed.updatedAt || new Date().toISOString(),
      projects: Array.isArray(parsed.projects) ? parsed.projects : []
    };
  } catch {
    return null;
  }
}

async function writeLibraryMeta(libraryDir, meta) {
  const metaDir = path.join(path.resolve(libraryDir), LIBRARY_META_DIR);
  await fs.mkdir(metaDir, { recursive: true });
  const payload = {
    version: 1,
    createdAt: meta.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    projects: Array.isArray(meta.projects) ? meta.projects : []
  };
  await fs.writeFile(getLibraryMetaPath(libraryDir), JSON.stringify(payload, null, 2), 'utf8');
  return payload;
}

/**
 * Ensures a Workspace Library folder is initialized and auto-discovers any
 * standard Quillbot novel subfolders inside it.
 */
export async function ensureLibrary(libraryDir) {
  const resolvedLib = path.resolve(libraryDir);
  await fs.mkdir(resolvedLib, { recursive: true });
  let meta = await readLibraryMetaRaw(resolvedLib);
  if (!meta) {
    meta = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      projects: []
    };
  }

  // Keep valid entries whose directories still exist
  const validEntries = [];
  const knownDirs = new Set();
  for (const entry of meta.projects) {
    const entryDir = entry.isExternal
      ? path.resolve(entry.dir || '')
      : path.resolve(resolvedLib, entry.slug || entry.dir || '');
    try {
      const stat = await fs.stat(entryDir);
      if (stat.isDirectory()) {
        const normalizedDir = path.resolve(entryDir);
        if (!knownDirs.has(normalizedDir)) {
          knownDirs.add(normalizedDir);
          validEntries.push({
            id: entry.id || crypto.randomUUID(),
            slug: entry.slug || path.basename(normalizedDir),
            dir: normalizedDir,
            isExternal: !isPathInside(resolvedLib, normalizedDir),
            createdAt: entry.createdAt || stat.birthtime?.toISOString?.() || new Date().toISOString(),
            pendingInitSynopsis: entry.pendingInitSynopsis || ''
          });
        }
      }
    } catch {
      // Directory no longer exists; prune stale entry
    }
  }

  // Auto-discover any direct child folder with .quillbot/config.json
  try {
    const dirents = await fs.readdir(resolvedLib, { withFileTypes: true });
    for (const d of dirents) {
      if (!d.isDirectory()) continue;
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      const childDir = path.resolve(resolvedLib, d.name);
      if (knownDirs.has(childDir)) continue;
      if (await hasConfig(childDir)) {
        knownDirs.add(childDir);
        validEntries.push({
          id: crypto.randomUUID(),
          slug: d.name,
          dir: childDir,
          isExternal: false,
          createdAt: new Date().toISOString(),
          pendingInitSynopsis: ''
        });
      }
    }
  } catch {}

  meta.projects = validEntries;
  return writeLibraryMeta(resolvedLib, meta);
}

/**
 * Inspects a single novel project directory to compute summary metrics for the Library Hub.
 */
export async function getProjectSummary(projectDir, metaEntry = {}) {
  const resolvedDir = path.resolve(projectDir);
  const configured = await hasConfig(resolvedDir);
  const config = configured ? await loadConfig(resolvedDir) : getDefaultConfig();
  const state = await loadState(resolvedDir);

  let hasStoryBible = false;
  try {
    const sbFiles = await fs.readdir(path.join(resolvedDir, 'story-bible'));
    hasStoryBible = sbFiles.some((f) => /\.(md|txt)$/i.test(f));
  } catch {}

  let chaptersCount = 0;
  let wordCount = 0;
  let latestMtime = 0;

  try {
    const stat = await fs.stat(path.join(resolvedDir, '.quillbot', 'config.json'));
    latestMtime = Math.max(latestMtime, stat.mtimeMs);
  } catch {}
  try {
    const stat = await fs.stat(path.join(resolvedDir, '.quillbot', 'state.json'));
    latestMtime = Math.max(latestMtime, stat.mtimeMs);
  } catch {}

  try {
    const projectEntries = await fs.readdir(path.join(resolvedDir, 'project'), { withFileTypes: true });
    for (const entry of projectEntries) {
      if (!entry.isDirectory() || !/^chapter-\d+/i.test(entry.name)) continue;
      chaptersCount += 1;
      const chDir = path.join(resolvedDir, 'project', entry.name);
      for (const candidate of ['chapter.md', 'chapter.txt']) {
        try {
          const filePath = path.join(chDir, candidate);
          const stat = await fs.stat(filePath);
          latestMtime = Math.max(latestMtime, stat.mtimeMs);
          const text = await fs.readFile(filePath, 'utf8');
          wordCount += countWords(text);
          break;
        } catch {}
      }
    }
  } catch {}

  const updatedAt = latestMtime > 0
    ? new Date(latestMtime).toISOString()
    : (metaEntry.createdAt || new Date().toISOString());

  return {
    id: metaEntry.id || crypto.createHash('sha1').update(resolvedDir).digest('hex').slice(0, 12),
    slug: metaEntry.slug || path.basename(resolvedDir),
    dir: resolvedDir,
    title: config.projectTitle || metaEntry.slug || path.basename(resolvedDir),
    writingStyle: config.writingStyle || '',
    apiTier: config.apiTier || 'free',
    chaptersCount,
    wordCount,
    activeChapter: state.activeChapter || 1,
    activeBeat: state.activeBeat || 1,
    hasStoryBible,
    configured,
    isExternal: Boolean(metaEntry.isExternal),
    pendingInitSynopsis: metaEntry.pendingInitSynopsis || '',
    createdAt: metaEntry.createdAt || updatedAt,
    updatedAt
  };
}

export async function listLibraryProjects(libraryDir) {
  const meta = await ensureLibrary(libraryDir);
  const summaries = [];
  for (const entry of meta.projects) {
    try {
      summaries.push(await getProjectSummary(entry.dir, entry));
    } catch {}
  }
  summaries.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return summaries;
}

async function resolveUniqueProjectDir(libraryDir, baseSlug) {
  const resolvedLib = path.resolve(libraryDir);
  let candidateSlug = baseSlug;
  let counter = 2;
  while (true) {
    const candidateDir = path.join(resolvedLib, candidateSlug);
    try {
      await fs.access(candidateDir);
      candidateSlug = `${baseSlug}-${counter}`;
      counter += 1;
    } catch {
      return { slug: candidateSlug, projectDir: candidateDir };
    }
  }
}

/**
 * Creates a brand-new Quillbot novel project subfolder inside the Workspace Library,
 * inheriting global/library Groq & Ollama defaults.
 */
export async function createLibraryProject({
  libraryDir,
  title,
  writingStyle = '',
  reasoningEffort = 'medium',
  synopsis = '',
  autoLaunchInit = false,
  defaults = {}
}) {
  const resolvedLib = path.resolve(libraryDir);
  const meta = await ensureLibrary(resolvedLib);

  const cleanTitle = String(title || '').trim() || 'Untitled Novel';
  const baseSlug = slugifyProjectName(cleanTitle);
  const { slug, projectDir } = await resolveUniqueProjectDir(resolvedLib, baseSlug);

  const baseConfig = getDefaultConfig();
  const tierSimulation = defaults.tierSimulation || baseConfig.tierSimulation || 'off';
  const apiTier = defaults.apiTier || baseConfig.apiTier;
  const isPaid = tierSimulation === 'free' ? false : (tierSimulation === 'paid' || tierSimulation === 'off' ? true : (apiTier === 'paid' || apiTier === 'developer'));
  const safeEffort = !isPaid && reasoningEffort === 'high' ? 'medium' : (reasoningEffort || 'medium');

  const cleanSynopsis = String(synopsis || '').trim();
  const projectConfig = {
    ...baseConfig,
    projectTitle: cleanTitle,
    writingStyle: String(writingStyle || '').trim() || baseConfig.writingStyle,
    enhancedWritingStyle: '',
    synopsis: cleanSynopsis,
    groqApiKey: '',
    tierSimulation,
    apiTier,
    cooldownSeconds: defaults.cooldownSeconds !== undefined
      ? defaults.cooldownSeconds
      : (isPaid ? 0 : baseConfig.cooldownSeconds),
    rateLimits: defaults.rateLimits || baseConfig.rateLimits,
    models: {
      ...baseConfig.models,
      ...(defaults.models || {})
    },
    modelSlots: defaults.modelSlots || baseConfig.modelSlots,
    providers: defaults.providers ? { ...baseConfig.providers, ...defaults.providers } : baseConfig.providers,
    ollama: {
      ...baseConfig.ollama,
      ...(defaults.ollama || {})
    },
    rag: {
      ...baseConfig.rag,
      ...(defaults.rag || {})
    },
    generation: {
      ...baseConfig.generation,
      ...(defaults.generation || {}),
      defaultReasoningEffort: safeEffort
    }
  };

  await fs.mkdir(projectDir, { recursive: true });
  await saveConfig(projectConfig, projectDir);
  await ensureProjectDirectories(projectDir, projectConfig);
  await updateInstructionsFile(projectDir, {
    projectTitle: projectConfig.projectTitle,
    writingStyle: projectConfig.writingStyle
  });

  const pendingInitSynopsis = autoLaunchInit && String(synopsis || '').trim()
    ? String(synopsis).trim()
    : '';

  const entry = {
    id: crypto.randomUUID(),
    slug,
    dir: projectDir,
    isExternal: false,
    createdAt: new Date().toISOString(),
    pendingInitSynopsis
  };

  meta.projects.push(entry);
  await writeLibraryMeta(resolvedLib, meta);

  const summary = await getProjectSummary(projectDir, entry);
  return { project: summary, projectDir };
}

/**
 * Registers or copies an existing novel folder into the Workspace Library.
 */
export async function importExistingProject({
  libraryDir,
  sourceDir,
  copyIntoLibrary = false,
  defaults = {}
}) {
  const resolvedLib = path.resolve(libraryDir);
  const resolvedSource = path.resolve(sourceDir);
  const stat = await fs.stat(resolvedSource);
  if (!stat.isDirectory()) {
    throw new Error('Selected path is not a folder.');
  }

  let targetDir = resolvedSource;
  let slug = path.basename(resolvedSource);

  if (copyIntoLibrary && !isPathInside(resolvedLib, resolvedSource)) {
    if (isPathInside(resolvedSource, resolvedLib)) {
      throw new Error('Cannot copy a folder into a library located inside itself.');
    }
    const unique = await resolveUniqueProjectDir(resolvedLib, slugifyProjectName(slug));
    targetDir = unique.projectDir;
    slug = unique.slug;
    if (isPathInside(resolvedSource, targetDir)) {
      throw new Error('Cannot copy a folder into itself.');
    }
    await fs.cp(resolvedSource, targetDir, { recursive: true });
  }

  if (!(await hasConfig(targetDir))) {
    const baseConfig = getDefaultConfig();
    const tierSimulation = defaults.tierSimulation || baseConfig.tierSimulation || 'off';
    const apiTier = defaults.apiTier || baseConfig.apiTier;
    const isPaid = tierSimulation === 'free' ? false : (tierSimulation === 'paid' || tierSimulation === 'off' ? true : (apiTier === 'paid' || apiTier === 'developer'));
    const newConfig = {
      ...baseConfig,
      projectTitle: path.basename(targetDir),
      groqApiKey: '',
      tierSimulation,
      apiTier,
      cooldownSeconds: defaults.cooldownSeconds !== undefined
        ? defaults.cooldownSeconds
        : (isPaid ? 0 : baseConfig.cooldownSeconds),
      rateLimits: defaults.rateLimits || baseConfig.rateLimits,
      ollama: { ...baseConfig.ollama, ...(defaults.ollama || {}) },
      rag: { ...baseConfig.rag, ...(defaults.rag || {}) },
      generation: { ...baseConfig.generation, ...(defaults.generation || {}) },
      models: { ...baseConfig.models, ...(defaults.models || {}) },
      modelSlots: defaults.modelSlots || baseConfig.modelSlots,
      providers: defaults.providers ? { ...baseConfig.providers, ...defaults.providers } : baseConfig.providers
    };
    await saveConfig(newConfig, targetDir);
    await ensureProjectDirectories(targetDir, newConfig);
  }

  const meta = await ensureLibrary(resolvedLib);
  const existing = meta.projects.find((p) => path.resolve(p.dir) === path.resolve(targetDir));
  if (existing) {
    return { project: await getProjectSummary(targetDir, existing) };
  }

  const entry = {
    id: crypto.randomUUID(),
    slug,
    dir: targetDir,
    isExternal: !isPathInside(resolvedLib, targetDir),
    createdAt: new Date().toISOString(),
    pendingInitSynopsis: ''
  };
  meta.projects.push(entry);
  await writeLibraryMeta(resolvedLib, meta);
  return { project: await getProjectSummary(targetDir, entry) };
}

export async function renameLibraryProject({ libraryDir, projectIdOrDir, newTitle }) {
  const cleanTitle = String(newTitle || '').trim();
  if (!cleanTitle) {
    throw new Error('Project title cannot be empty.');
  }
  const meta = await ensureLibrary(libraryDir);
  const target = meta.projects.find(
    (p) => p.id === projectIdOrDir || path.resolve(p.dir) === path.resolve(String(projectIdOrDir || ''))
  );
  if (!target) {
    throw new Error('Project not found in Workspace Library.');
  }
  const config = await loadConfig(target.dir);
  config.projectTitle = cleanTitle;
  await saveConfig(config, target.dir);
  await writeLibraryMeta(libraryDir, meta);
  return getProjectSummary(target.dir, target);
}

export async function removeLibraryProject({ libraryDir, projectIdOrDir, deleteFiles = false }) {
  const resolvedLib = path.resolve(libraryDir);
  const meta = await ensureLibrary(resolvedLib);
  const idx = meta.projects.findIndex(
    (p) => p.id === projectIdOrDir || path.resolve(p.dir) === path.resolve(String(projectIdOrDir || ''))
  );
  if (idx === -1) {
    throw new Error('Project not found in Workspace Library.');
  }
  const [removed] = meta.projects.splice(idx, 1);
  await writeLibraryMeta(resolvedLib, meta);

  if (deleteFiles && !removed.isExternal && isPathInside(resolvedLib, removed.dir)) {
    await fs.rm(removed.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
  }
  return { removedId: removed.id, deletedFiles: Boolean(deleteFiles && !removed.isExternal) };
}

export async function consumePendingInitSynopsis(libraryDir, projectDir) {
  if (!libraryDir || !projectDir) return '';
  const meta = await ensureLibrary(libraryDir);
  const target = meta.projects.find((p) => path.resolve(p.dir) === path.resolve(projectDir));
  if (!target || !target.pendingInitSynopsis) return '';
  const synopsis = target.pendingInitSynopsis;
  target.pendingInitSynopsis = '';
  await writeLibraryMeta(libraryDir, meta);
  return synopsis;
}
