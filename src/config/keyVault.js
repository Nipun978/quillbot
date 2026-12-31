import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProviderPreset, PROVIDER_IDS } from '../llm/providers.js';

export function getGlobalKeysPath() {
  return path.join(os.homedir(), '.quillbot', 'keys.json');
}

export function maskSecret(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '••••••••';
  return `${s.slice(0, 4)}••••••••••••${s.slice(-4)}`;
}

function isLikelyPlaceholderEnvKey(val = '') {
  const s = String(val || '').trim();
  if (!s || s.length < 16) return true;
  return /^(none|null|undefined|unset|todo|placeholder|test|dummy|your[_-]?api[_-]?key|changeme|x+|0+)$/i.test(s);
}

/**
 * Loads global user keys from `~/.quillbot/keys.json` (used by CLI / standalone Web IDE).
 */
export function loadGlobalKeysFileSync(filePath = getGlobalKeysPath()) {
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      keys: parsed?.keys && typeof parsed.keys === 'object' ? parsed.keys : {},
      clearedProviders: Array.isArray(parsed?.clearedProviders) ? parsed.clearedProviders : []
    };
  } catch {
    return { keys: {}, clearedProviders: [] };
  }
}

export async function saveGlobalKeysFile({ keys = {}, clearedProviders = [] } = {}, filePath = getGlobalKeysPath()) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const payload = JSON.stringify({ keys, clearedProviders }, null, 2);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(tmp, filePath);
  } catch {
    try { await fs.unlink(tmp); } catch {}
    await fs.writeFile(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  }
  try {
    if (process.platform !== 'win32') {
      await fs.chmod(filePath, 0o600);
    }
  } catch {}
  return { keys, clearedProviders };
}

export async function setGlobalProviderKey(providerId, apiKey, filePath = getGlobalKeysPath()) {
  const p = String(providerId || '').trim().toLowerCase();
  const data = loadGlobalKeysFileSync(filePath);
  const clearedSet = new Set(data.clearedProviders || []);
  if (apiKey === '' || apiKey === null) {
    delete data.keys[p];
    clearedSet.add(p);
  } else {
    data.keys[p] = String(apiKey).trim();
    clearedSet.delete(p);
  }
  return saveGlobalKeysFile({ keys: data.keys, clearedProviders: [...clearedSet] }, filePath);
}

/**
 * Resolves an API key for `providerId` using precedence:
 * 1. Explicit Electron safeStorage / host vault callback (`config._vaultKeys` or `hostKeys`)
 * 2. Project config override (`config.providerKeys[providerId]` or legacy `config.groqApiKey`)
 * 3. Global user file (`~/.quillbot/keys.json`)
 * 4. Environment variable (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GROQ_API_KEY`, ...)
 *    unless `providerId` is listed in `clearedProviders`!
 */
export function resolveProviderApiKey(providerId = 'groq', config = {}, { globalKeysData = null, hostKeys = null } = {}) {
  const p = String(providerId || 'groq').trim().toLowerCase();
  const preset = getProviderPreset(p);
  const globalData = globalKeysData || loadGlobalKeysFileSync();
  const cleared = new Set([
    ...(Array.isArray(config?.clearedProviders) ? config.clearedProviders : []),
    ...(Array.isArray(globalData?.clearedProviders) ? globalData.clearedProviders : [])
  ].map((s) => String(s).toLowerCase()));

  // 1. Electron safeStorage / injected host vault
  const fromHost = hostKeys?.[p] ?? config?._vaultKeys?.[p];
  if (typeof fromHost === 'string' && fromHost.trim()) {
    return { apiKey: fromHost.trim(), source: 'vault' };
  }

  // 2. Project config explicit providerKeys or legacy groqApiKey
  const fromProject = config?.providerKeys?.[p] ?? (p === 'groq' ? config?.groqApiKey : '');
  if (typeof fromProject === 'string' && fromProject.trim()) {
    return { apiKey: fromProject.trim(), source: 'project' };
  }

  // 3. Global user file (~/.quillbot/keys.json)
  const fromGlobal = globalData?.keys?.[p];
  if (typeof fromGlobal === 'string' && fromGlobal.trim()) {
    return { apiKey: fromGlobal.trim(), source: 'global' };
  }

  // 4. Environment variable (unless explicitly cleared or obviously a short placeholder)
  if (!cleared.has(p) && preset.envKey && process.env[preset.envKey]) {
    const envVal = String(process.env[preset.envKey] || '').trim();
    if (envVal && !isLikelyPlaceholderEnvKey(envVal)) {
      return { apiKey: envVal, source: 'env' };
    }
  }

  return { apiKey: '', source: 'none' };
}

export function getAllProviderKeyStatuses(config = {}, options = {}) {
  const globalKeysData = options.globalKeysData || loadGlobalKeysFileSync();
  const result = {};
  for (const id of PROVIDER_IDS) {
    const preset = getProviderPreset(id);
    const resolved = resolveProviderApiKey(id, config, { globalKeysData, hostKeys: options.hostKeys });
    result[id] = {
      configured: preset.isLocal ? true : Boolean(resolved.apiKey),
      hasApiKey: Boolean(resolved.apiKey),
      maskedKey: maskSecret(resolved.apiKey),
      source: resolved.source,
      requiresApiKey: preset.requiresApiKey,
      isLocal: preset.isLocal,
      baseUrl: config?.providers?.[id]?.baseUrl || preset.baseUrl
    };
  }
  return result;
}
