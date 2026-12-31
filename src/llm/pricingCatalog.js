import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProviderPreset, normalizeBaseUrl, formatModelRef } from './providers.js';

const MODELS_DEV_URL = 'https://models.dev/api.json';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FETCH_TIMEOUT_MS = 8000;

const MODELS_DEV_PROVIDER_MAP = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'gemini',
  groq: 'groq',
  openrouter: 'openrouter',
  deepseek: 'deepseek',
  mistral: 'mistral',
  xai: 'xai'
};

let bundledCache = null;

function loadBundledPricing() {
  if (bundledCache) return bundledCache;
  try {
    const filePath = new URL('./bundledPricing.json', import.meta.url);
    const raw = fsSync.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    bundledCache = parsed?.models || {};
  } catch {
    bundledCache = {};
  }
  return bundledCache;
}

export function getGlobalPricingCachePath() {
  return path.join(os.homedir(), '.quillbot', 'pricing-cache.json');
}

function normalizePriceNumber(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Parses `models.dev/api.json` payload into normalized `provider:model` entries.
 */
export function parseModelsDevCatalog(data = {}) {
  const models = {};
  if (!data || typeof data !== 'object') return models;

  for (const [devProviderId, providerObj] of Object.entries(data)) {
    const mappedId = MODELS_DEV_PROVIDER_MAP[devProviderId] || devProviderId;
    const providerModels = providerObj?.models;
    if (!providerModels || typeof providerModels !== 'object') continue;

    for (const [modelId, m] of Object.entries(providerModels)) {
      if (!m || typeof m !== 'object') continue;
      const cost = m.cost || {};
      const input = normalizePriceNumber(cost.input);
      const output = normalizePriceNumber(cost.output);
      const cachedInput = normalizePriceNumber(cost.cache_read);
      const cacheWrite = normalizePriceNumber(cost.cache_write);
      const contextWindow = normalizePriceNumber(m.limit?.context) || null;
      const maxOutput = normalizePriceNumber(m.limit?.output) || null;
      const key = formatModelRef(mappedId, modelId);

      models[key] = {
        provider: mappedId,
        id: modelId,
        name: m.name || modelId,
        input,
        output,
        cachedInput,
        cacheWrite,
        contextWindow,
        maxOutput,
        reasoning: Boolean(m.reasoning),
        source: 'models.dev'
      };
    }
  }
  return models;
}

/**
 * Parses OpenRouter `GET /api/v1/models` payload into normalized `openrouter:<id>` entries.
 * OpenRouter reports prices in USD per token, so multiply by 1,000,000 for $/1M tokens.
 */
export function parseOpenRouterCatalog(payload = {}) {
  const models = {};
  const list = Array.isArray(payload?.data) ? payload.data : [];
  for (const item of list) {
    if (!item?.id) continue;
    const p = item.pricing || {};
    const promptPerTok = normalizePriceNumber(p.prompt);
    const completionPerTok = normalizePriceNumber(p.completion);
    const cacheReadPerTok = normalizePriceNumber(p.input_cache_read);
    const cacheWritePerTok = normalizePriceNumber(p.input_cache_write);

    const roundPrice = (v) => (v === null ? null : Math.round(v * 1_000_000 * 100000) / 100000);
    const key = formatModelRef('openrouter', item.id);
    models[key] = {
      provider: 'openrouter',
      id: item.id,
      name: item.name || item.id,
      input: roundPrice(promptPerTok),
      output: roundPrice(completionPerTok),
      cachedInput: roundPrice(cacheReadPerTok),
      cacheWrite: roundPrice(cacheWritePerTok),
      contextWindow: normalizePriceNumber(item.context_length) || null,
      maxOutput: normalizePriceNumber(item.top_provider?.max_completion_tokens) || null,
      reasoning: Boolean(item.supported_parameters?.includes?.('reasoning')),
      source: 'openrouter'
    };
  }
  return models;
}

function stripDateSuffix(modelId = '') {
  return String(modelId || '').replace(/-(?:20\d{6}|\d{4}-\d{2}-\d{2})$/, '');
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      ...options,
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export class PricingCatalog {
  constructor({ cachePath = getGlobalPricingCachePath(), ttlMs = DEFAULT_CACHE_TTL_MS, fetchImpl = null } = {}) {
    this.cachePath = cachePath;
    this.ttlMs = ttlMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.liveModels = {};
    this.fetchedAt = 0;
    this.sources = [];
    this._loadedDisk = false;
    this._refreshPromise = null;
  }

  _loadDiskCacheSync() {
    if (this._loadedDisk) return;
    this._loadedDisk = true;
    try {
      const raw = fsSync.readFileSync(this.cachePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.models === 'object') {
        this.liveModels = parsed.models;
        this.fetchedAt = Number(parsed.fetchedAt) || 0;
        this.sources = Array.isArray(parsed.sources) ? parsed.sources : [];
      }
    } catch {
      // Cache absent or unreadable; fall back to bundled seed
    }
  }

  async _saveDiskCache() {
    try {
      await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
      const tmp = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
      const data = JSON.stringify({
        fetchedAt: this.fetchedAt,
        sources: this.sources,
        models: this.liveModels
      });
      await fs.writeFile(tmp, data, 'utf8');
      await fs.rename(tmp, this.cachePath);
    } catch {
      // Non-fatal
    }
  }

  isCacheFresh() {
    this._loadDiskCacheSync();
    return this.fetchedAt > 0 && (Date.now() - this.fetchedAt) < this.ttlMs;
  }

  async refreshCatalog({ force = false } = {}) {
    this._loadDiskCacheSync();
    if (!force && this.isCacheFresh() && Object.keys(this.liveModels).length > 0) {
      return {
        refreshed: false,
        count: Object.keys(this.liveModels).length,
        fetchedAt: this.fetchedAt,
        sources: this.sources
      };
    }

    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    this._refreshPromise = (async () => {
      const merged = { ...this.liveModels };
      const sources = [];
      const errors = [];

      const results = await Promise.allSettled([
        fetchJsonWithTimeout(MODELS_DEV_URL, {}, FETCH_TIMEOUT_MS, this.fetchImpl),
        fetchJsonWithTimeout(OPENROUTER_MODELS_URL, {}, FETCH_TIMEOUT_MS, this.fetchImpl)
      ]);

      if (results[0].status === 'fulfilled') {
        const parsed = parseModelsDevCatalog(results[0].value);
        if (Object.keys(parsed).length > 0) {
          Object.assign(merged, parsed);
          sources.push('models.dev');
        }
      } else {
        errors.push(`models.dev: ${results[0].reason?.message || results[0].reason}`);
      }

      if (results[1].status === 'fulfilled') {
        const parsed = parseOpenRouterCatalog(results[1].value);
        if (Object.keys(parsed).length > 0) {
          Object.assign(merged, parsed);
          sources.push('openrouter');
        }
      } else {
        errors.push(`openrouter: ${results[1].reason?.message || results[1].reason}`);
      }

      if (sources.length > 0) {
        this.liveModels = merged;
        this.fetchedAt = Date.now();
        this.sources = sources;
        await this._saveDiskCache();
      }

      return {
        refreshed: sources.length > 0,
        count: Object.keys(this.liveModels).length,
        fetchedAt: this.fetchedAt,
        sources: this.sources,
        errors
      };
    })();

    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  getCatalogSummary() {
    this._loadDiskCacheSync();
    const bundled = loadBundledPricing();
    return {
      liveCount: Object.keys(this.liveModels).length,
      bundledCount: Object.keys(bundled).length,
      fetchedAt: this.fetchedAt || null,
      sources: this.sources,
      isFresh: this.isCacheFresh()
    };
  }

  /**
   * Resolves pricing (USD per 1M tokens) for a given provider + model.
   * Precedence:
   * 1. Manual user override in `config.customPricing["provider:model"]`
   * 2. Live cached catalog (exact -> date-stripped -> cross-provider alias)
   * 3. Local presets (`ollama`, `lmstudio`) -> $0.00 exact
   * 4. Bundled offline seed JSON
   * 5. Unknown -> `{ unknown: true }`
   */
  resolveModelPricing(providerId = 'groq', modelId = '', config = {}) {
    this._loadDiskCacheSync();
    const p = String(providerId || 'groq').trim().toLowerCase();
    const m = String(modelId || '').trim();
    const key = formatModelRef(p, m);
    const stripped = stripDateSuffix(m);
    const customPricing = config?.customPricing || {};

    // 1. User manual override
    const override = customPricing[key] || customPricing[m];
    if (override && (Number.isFinite(Number(override.input)) || Number.isFinite(Number(override.output)))) {
      return {
        provider: p,
        model: m,
        inputPer1M: normalizePriceNumber(override.input) ?? 0,
        outputPer1M: normalizePriceNumber(override.output) ?? 0,
        cachedInputPer1M: normalizePriceNumber(override.cachedInput),
        cacheWritePer1M: normalizePriceNumber(override.cacheWrite),
        contextWindow: normalizePriceNumber(override.contextWindow),
        source: 'manual-override',
        unknown: false,
        isLocal: false
      };
    }

    // 2. Local free models
    const preset = getProviderPreset(p);
    if (preset.isLocal) {
      return {
        provider: p,
        model: m,
        inputPer1M: 0,
        outputPer1M: 0,
        cachedInputPer1M: 0,
        cacheWritePer1M: 0,
        contextWindow: null,
        source: 'local-free',
        unknown: false,
        isLocal: true
      };
    }

    const lookupIn = (map) => {
      if (!map) return null;
      if (map[key]) return map[key];
      if (stripped !== m && map[formatModelRef(p, stripped)]) return map[formatModelRef(p, stripped)];
      // OpenRouter fallback alias (e.g., openrouter:openai/gpt-4.1 -> openai:gpt-4.1)
      if (p === 'openrouter' && m.includes('/')) {
        const [subProvider, ...rest] = m.split('/');
        const subModel = rest.join('/');
        const mappedSub = subProvider === 'google' ? 'gemini' : subProvider;
        if (map[formatModelRef(mappedSub, subModel)]) return map[formatModelRef(mappedSub, subModel)];
      }
      // Match suffix for versioned Anthropic / OpenAI names
      const prefixKey = `${p}:`;
      for (const [entryKey, entryVal] of Object.entries(map)) {
        if (!entryKey.startsWith(prefixKey)) continue;
        const entryModel = entryKey.slice(prefixKey.length);
        if (stripDateSuffix(entryModel) === stripped) return entryVal;
      }
      return null;
    };

    // 3. Live catalog
    const liveHit = lookupIn(this.liveModels);
    if (liveHit && (liveHit.input !== null || liveHit.output !== null)) {
      return {
        provider: p,
        model: m,
        inputPer1M: liveHit.input ?? 0,
        outputPer1M: liveHit.output ?? 0,
        cachedInputPer1M: liveHit.cachedInput ?? null,
        cacheWritePer1M: liveHit.cacheWrite ?? null,
        contextWindow: liveHit.contextWindow ?? null,
        reasoning: Boolean(liveHit.reasoning),
        source: liveHit.source || 'catalog',
        unknown: false,
        isLocal: false
      };
    }

    // 4. Bundled offline fallback
    const bundledHit = lookupIn(loadBundledPricing());
    if (bundledHit) {
      return {
        provider: p,
        model: m,
        inputPer1M: bundledHit.input ?? 0,
        outputPer1M: bundledHit.output ?? 0,
        cachedInputPer1M: bundledHit.cachedInput ?? null,
        cacheWritePer1M: bundledHit.cacheWrite ?? null,
        contextWindow: bundledHit.contextWindow ?? null,
        reasoning: Boolean(bundledHit.reasoning),
        source: 'bundled',
        unknown: false,
        isLocal: false
      };
    }

    // 5. Unknown model
    return {
      provider: p,
      model: m,
      inputPer1M: null,
      outputPer1M: null,
      cachedInputPer1M: null,
      cacheWritePer1M: null,
      contextWindow: null,
      source: 'unknown',
      unknown: true,
      isLocal: false
    };
  }

  /**
   * Calculates USD cost for a single LLM request.
   * Handles OpenRouter exact `costUsd`, OpenAI/Gemini cached tokens (included in promptTokens),
   * and Anthropic cached tokens (excluded from promptTokens / `input_tokens`).
   */
  calculateRequestCost({ providerId = 'groq', modelId = '', usage = {}, config = {} } = {}) {
    if (usage?.costUsd !== null && usage?.costUsd !== undefined && Number.isFinite(Number(usage.costUsd)) && Number(usage.costUsd) >= 0) {
      return {
        costUsd: Number(usage.costUsd),
        source: 'provider-exact',
        unknown: false,
        pricing: this.resolveModelPricing(providerId, modelId, config)
      };
    }
    if (usage?.cost !== null && usage?.cost !== undefined && Number.isFinite(Number(usage.cost)) && Number(usage.cost) >= 0) {
      return {
        costUsd: Number(usage.cost),
        source: 'provider-exact',
        unknown: false,
        pricing: this.resolveModelPricing(providerId, modelId, config)
      };
    }

    const pricing = this.resolveModelPricing(providerId, modelId, config);
    if (pricing.unknown) {
      return {
        costUsd: null,
        source: 'unknown',
        unknown: true,
        pricing
      };
    }

    const promptTokens = Math.max(0, Number(usage?.promptTokens ?? usage?.prompt_tokens ?? 0));
    const completionTokens = Math.max(0, Number(usage?.completionTokens ?? usage?.completion_tokens ?? 0));
    const cachedInputTokens = Math.max(0, Number(usage?.cachedInputTokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0));
    const cacheWriteTokens = Math.max(0, Number(usage?.cacheWriteTokens ?? usage?.prompt_tokens_details?.cache_write_tokens ?? 0));

    // Anthropic reports `input_tokens` excluding cache reads/writes; OpenAI/Gemini/Groq include cached tokens in `prompt_tokens`
    const isExclusiveInput = Boolean(usage?.inputTokensExcludeCache);
    const uncachedInputTokens = isExclusiveInput
      ? promptTokens
      : Math.max(0, promptTokens - cachedInputTokens - cacheWriteTokens);

    const inRate = pricing.inputPer1M || 0;
    const outRate = pricing.outputPer1M || 0;
    const cacheReadRate = pricing.cachedInputPer1M !== null ? pricing.cachedInputPer1M : inRate;
    const cacheWriteRate = pricing.cacheWritePer1M !== null ? pricing.cacheWritePer1M : inRate;

    const costUsd = (
      (uncachedInputTokens * inRate) +
      (cachedInputTokens * cacheReadRate) +
      (cacheWriteTokens * cacheWriteRate) +
      (completionTokens * outRate)
    ) / 1_000_000;

    return {
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
      source: pricing.source,
      unknown: false,
      pricing
    };
  }

  /**
   * Lists models for a provider by querying its live `/models` endpoint (or Ollama `/api/tags`)
   * and enriching each entry with pricing metadata from cache/bundled catalog.
   */
  async listProviderModels({ providerId = 'groq', apiKey = '', baseUrl = '', config = {} } = {}) {
    this._loadDiskCacheSync();
    const preset = getProviderPreset(providerId);
    const resolvedBase = normalizeBaseUrl(providerId, baseUrl || config?.providers?.[providerId]?.baseUrl || preset.baseUrl);
    let rawModels = [];
    let liveListed = false;
    let error = null;

    const shouldFetch = Boolean(resolvedBase) && (!preset.requiresApiKey || Boolean(apiKey));
    if (shouldFetch) {
      try {
        if (preset.id === 'ollama') {
          const ollamaOrigin = resolvedBase.replace(/\/v1\/?$/, '');
          const data = await fetchJsonWithTimeout(`${ollamaOrigin}/api/tags`, {}, 5000, this.fetchImpl);
          rawModels = (Array.isArray(data?.models) ? data.models : []).map((m) => ({
            id: m.name || m.model,
            name: m.name || m.model
          })).filter((m) => m.id);
          liveListed = true;
        } else if (preset.id === 'anthropic') {
          const data = await fetchJsonWithTimeout(`${resolvedBase}/v1/models`, {
            headers: {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01'
            }
          }, FETCH_TIMEOUT_MS, this.fetchImpl);
          rawModels = (Array.isArray(data?.data) ? data.data : []).map((m) => ({
            id: m.id,
            name: m.display_name || m.id
          })).filter((m) => m.id);
          liveListed = true;
        } else {
          const modelsUrl = `${resolvedBase.replace(/\/+$/, '')}/models`;
          const headers = {};
          if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
          const data = await fetchJsonWithTimeout(modelsUrl, { headers }, FETCH_TIMEOUT_MS, this.fetchImpl);
          rawModels = (Array.isArray(data?.data) ? data.data : []).map((m) => ({
            id: m.id,
            name: m.name || m.id,
            contextWindow: normalizePriceNumber(m.context_length ?? m.context_window),
            pricing: m.pricing || null
          })).filter((m) => m.id);
          liveListed = true;

          // If OpenRouter returns inline pricing, update in-memory live catalog
          if (preset.id === 'openrouter' && Array.isArray(data?.data)) {
            Object.assign(this.liveModels, parseOpenRouterCatalog(data));
          }
        }
      } catch (err) {
        error = err?.message || String(err);
      }
    }

    // Fallback to suggested + catalog models if live fetch unavailable
    const seen = new Set();
    const result = [];
    const pushModel = (id, name = id, extra = {}) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      const pricing = this.resolveModelPricing(preset.id, id, config);
      result.push({
        provider: preset.id,
        id,
        name: name || id,
        contextWindow: extra.contextWindow ?? pricing.contextWindow ?? null,
        inputPer1M: pricing.inputPer1M,
        outputPer1M: pricing.outputPer1M,
        cachedInputPer1M: pricing.cachedInputPer1M,
        cacheWritePer1M: pricing.cacheWritePer1M,
        pricingSource: pricing.source,
        unknownPricing: pricing.unknown,
        reasoning: Boolean(pricing.reasoning)
      });
    };

    for (const m of rawModels) {
      pushModel(m.id, m.name, { contextWindow: m.contextWindow });
    }
    if (result.length === 0) {
      for (const id of preset.suggestedModels || []) {
        pushModel(id, id);
      }
      // Also include any live catalog entries matching this provider
      const prefix = `${preset.id}:`;
      for (const [k, v] of Object.entries(this.liveModels)) {
        if (k.startsWith(prefix)) {
          pushModel(v.id, v.name, { contextWindow: v.contextWindow });
        }
      }
    }

    result.sort((a, b) => a.id.localeCompare(b.id));
    return {
      providerId: preset.id,
      liveListed,
      error,
      models: result
    };
  }
}

export const defaultPricingCatalog = new PricingCatalog();
