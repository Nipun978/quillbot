import fs from 'node:fs/promises';
import path from 'node:path';

const STATE_DIR = '.quillbot';
const STATE_FILE = 'state.json';
const stateLocks = new Map();

export async function withStateLock(cwd = process.cwd(), fn) {
  const key = path.resolve(cwd);
  const prev = stateLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  stateLocks.set(key, next);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (stateLocks.get(key) === next) {
      stateLocks.delete(key);
    }
  }
}

export function getStatePath(cwd = process.cwd()) {
  return path.join(cwd, STATE_DIR, STATE_FILE);
}

export async function hasState(cwd = process.cwd()) {
  try {
    await fs.access(getStatePath(cwd));
    return true;
  } catch {
    return false;
  }
}

export function getTodayDateString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getDefaultState() {
  const now = new Date();
  const timestamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return {
    initialized: true,
    activeChapter: 1,
    activeBeat: 1,
    activeConversationId: `conv_${timestamp}`,
    fileHashes: {},
    dailyUsage: {}
  };
}

export async function loadState(cwd = process.cwd()) {
  const filePath = getStatePath(cwd);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...getDefaultState(),
      ...parsed,
      fileHashes: parsed.fileHashes || {},
      dailyUsage: parsed.dailyUsage || {}
    };
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[stateManager] Failed to parse ${filePath} (${err?.message || err}); falling back to default state.`);
    }
    return getDefaultState();
  }
}

export async function saveState(state, cwd = process.cwd()) {
  const dirPath = path.join(cwd, STATE_DIR);
  await fs.mkdir(dirPath, { recursive: true });
  const filePath = getStatePath(cwd);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = JSON.stringify(state, null, 2);
  try {
    await fs.writeFile(tmpPath, serialized, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch {
    try { await fs.unlink(tmpPath); } catch {}
    await fs.writeFile(filePath, serialized, 'utf8');
  }
  return state;
}

export async function updateFileHash(relativePath, hash, cwd = process.cwd()) {
  return withStateLock(cwd, async () => {
    const state = await loadState(cwd);
    state.fileHashes[relativePath] = hash;
    await saveState(state, cwd);
    return state;
  });
}

export async function removeFileHash(relativePath, cwd = process.cwd()) {
  return withStateLock(cwd, async () => {
    const state = await loadState(cwd);
    delete state.fileHashes[relativePath];
    await saveState(state, cwd);
    return state;
  });
}

export async function setActiveBeat(chapter, beat, cwd = process.cwd()) {
  return withStateLock(cwd, async () => {
    const state = await loadState(cwd);
    state.activeChapter = Number(chapter);
    state.activeBeat = Number(beat);
    await saveState(state, cwd);
    return state;
  });
}

export async function recordDailyTokens(model, tokens = 0, cwd = process.cwd()) {
  return withStateLock(cwd, async () => {
    const state = await loadState(cwd);
    const today = getTodayDateString();
    if (!state.dailyUsage || typeof state.dailyUsage !== 'object') {
      state.dailyUsage = {};
    }
    // Automatically reset old dates on date change
    if (!state.dailyUsage[today]) {
      state.dailyUsage = { [today]: {} };
    }
    if (!state.dailyUsage[today][model]) {
      state.dailyUsage[today][model] = { tokens: 0, requests: 0 };
    }
    state.dailyUsage[today][model].tokens += (Number(tokens) || 0);
    state.dailyUsage[today][model].requests += 1;
    await saveState(state, cwd);
    return state.dailyUsage[today][model];
  });
}

export async function getDailyTokens(model, cwd = process.cwd()) {
  const state = await loadState(cwd);
  const today = getTodayDateString();
  if (!state.dailyUsage || !state.dailyUsage[today] || !state.dailyUsage[today][model]) {
    return { tokens: 0, requests: 0 };
  }
  return state.dailyUsage[today][model];
}
