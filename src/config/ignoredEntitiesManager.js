import fs from 'node:fs/promises';
import path from 'node:path';

export const IGNORED_ENTITIES_REL_PATH = '.quillbot/ignored-entities.json';

function normalizeKind(rawKind = '') {
  const lower = String(rawKind || '').toLowerCase().trim();
  if (lower === 'character' || lower === 'characters') return 'characters';
  if (lower === 'location' || lower === 'locations') return 'locations';
  throw new Error('Entity kind must be "characters" or "locations".');
}

export function normalizeEntityKey(name = '') {
  return String(name || '')
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getIgnoredEntitiesPath(cwd = process.cwd()) {
  return path.join(cwd, '.quillbot', 'ignored-entities.json');
}

function normalizeList(items = []) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const rawName = typeof item === 'string' ? item : item?.name;
    const name = String(rawName || '').trim();
    const key = normalizeEntityKey(typeof item === 'object' && item?.key ? item.key : name);
    if (!name || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      key,
      ignoredAt: typeof item === 'object' && item?.ignoredAt ? String(item.ignoredAt) : new Date().toISOString()
    });
  }
  return out;
}

export async function loadIgnoredEntities(cwd = process.cwd()) {
  const filePath = getIgnoredEntitiesPath(cwd);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: 1,
      characters: normalizeList(parsed?.characters),
      locations: normalizeList(parsed?.locations)
    };
  } catch {
    return { version: 1, characters: [], locations: [] };
  }
}

export async function saveIgnoredEntities(cwd = process.cwd(), data = {}) {
  const filePath = getIgnoredEntitiesPath(cwd);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const normalized = {
    version: 1,
    characters: normalizeList(data?.characters),
    locations: normalizeList(data?.locations)
  };
  await fs.writeFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return normalized;
}

export function getIgnoredEntityKeySet(ignored = null) {
  const characters = new Set();
  const locations = new Set();
  if (Array.isArray(ignored?.characters)) {
    for (const item of ignored.characters) {
      const k = normalizeEntityKey(typeof item === 'string' ? item : (item?.key || item?.name));
      if (k) characters.add(k);
    }
  }
  if (Array.isArray(ignored?.locations)) {
    for (const item of ignored.locations) {
      const k = normalizeEntityKey(typeof item === 'string' ? item : (item?.key || item?.name));
      if (k) locations.add(k);
    }
  }
  return { characters, locations };
}

export function isEntityIgnored(ignored, rawKind, name) {
  if (!ignored || !name) return false;
  let kind;
  try {
    kind = normalizeKind(rawKind);
  } catch {
    return false;
  }
  const key = normalizeEntityKey(name);
  if (!key) return false;
  const list = Array.isArray(ignored[kind]) ? ignored[kind] : [];
  return list.some((item) => normalizeEntityKey(typeof item === 'string' ? item : (item?.key || item?.name)) === key);
}

export async function addIgnoredEntity(cwd = process.cwd(), { kind, name } = {}) {
  const normalizedKind = normalizeKind(kind);
  const cleanName = String(name || '').trim();
  const key = normalizeEntityKey(cleanName);
  if (!cleanName || !key) {
    throw new Error('Entity name is required.');
  }

  const current = await loadIgnoredEntities(cwd);
  const existingIdx = current[normalizedKind].findIndex((item) => item.key === key);
  if (existingIdx === -1) {
    current[normalizedKind].push({
      name: cleanName,
      key,
      ignoredAt: new Date().toISOString()
    });
    return saveIgnoredEntities(cwd, current);
  }
  return current;
}

export async function removeIgnoredEntity(cwd = process.cwd(), { kind, name } = {}) {
  const normalizedKind = normalizeKind(kind);
  const key = normalizeEntityKey(name);
  if (!key) {
    throw new Error('Entity name is required.');
  }

  const current = await loadIgnoredEntities(cwd);
  const nextList = current[normalizedKind].filter((item) => item.key !== key);
  if (nextList.length !== current[normalizedKind].length) {
    current[normalizedKind] = nextList;
    return saveIgnoredEntities(cwd, current);
  }
  return current;
}
