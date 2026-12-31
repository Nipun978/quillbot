import { recordDailyTokens, getDailyTokens } from '../config/stateManager.js';
import { getEffectiveTierPolicy, getTierSimulationMode } from './tierPolicy.js';
import { normalizeBaseUrl } from './providers.js';

export const GROQ_OFFICIAL_QUOTAS = {
  'openai/gpt-oss-120b': {
    free: { rpm: 30, tpm: 8000, rpd: 1000, tpd: 200000 },
    developer: { rpm: 1000, tpm: 250000, rpd: Infinity, tpd: Infinity }
  },
  'openai/gpt-oss-20b': {
    free: { rpm: 30, tpm: 8000, rpd: 1000, tpd: 200000 },
    developer: { rpm: 1000, tpm: 250000, rpd: Infinity, tpd: Infinity }
  },
  'llama-3.1-8b-instant': {
    free: { rpm: 30, tpm: 6000, rpd: 14400, tpd: 500000 },
    developer: { rpm: 1000, tpm: 250000, rpd: Infinity, tpd: Infinity }
  },
  'llama-3.3-70b-versatile': {
    free: { rpm: 30, tpm: 12000, rpd: 1000, tpd: 100000 },
    developer: { rpm: 1000, tpm: 250000, rpd: Infinity, tpd: Infinity }
  },
  'qwen/qwen3.8-27b': {
    free: { rpm: 30, tpm: 8000, otpm: 1000, rpd: 100, tpd: 200000 },
    developer: { rpm: 1000, tpm: 250000, otpm: Infinity, rpd: Infinity, tpd: Infinity }
  }
};

export const DEFAULT_QUOTA = {
  free: { rpm: 30, tpm: 6000, rpd: 1000, tpd: 100000 },
  developer: { rpm: 1000, tpm: 250000, rpd: Infinity, tpd: Infinity }
};

export function getModelLimits(modelId = '', apiTier = 'free') {
  const isPaid = apiTier === 'paid' || apiTier === 'developer';
  const entry = GROQ_OFFICIAL_QUOTAS[modelId] || DEFAULT_QUOTA;
  const limits = isPaid ? entry.developer : entry.free;
  return {
    rpm: limits.rpm,
    tpm: limits.tpm,
    otpm: Number.isFinite(limits.otpm) ? limits.otpm : Infinity,
    rpd: limits.rpd,
    tpd: limits.tpd
  };
}

export function parseResetDurationSeconds(raw = '') {
  const str = String(raw || '').trim().toLowerCase();
  if (!str) return 0;
  let totalSec = 0;
  let matched = false;
  const hourMatch = str.match(/(\d+(?:\.\d+)?)h/);
  const minMatch = str.match(/(\d+(?:\.\d+)?)m(?!s)/);
  const secMatch = str.match(/(\d+(?:\.\d+)?)s/);
  const msMatch = str.match(/(\d+(?:\.\d+)?)ms/);
  if (hourMatch) { totalSec += parseFloat(hourMatch[1]) * 3600; matched = true; }
  if (minMatch) { totalSec += parseFloat(minMatch[1]) * 60; matched = true; }
  if (secMatch) { totalSec += parseFloat(secMatch[1]); matched = true; }
  if (msMatch) { totalSec += parseFloat(msMatch[1]) / 1000; matched = true; }
  if (!matched && /^\d+(?:\.\d+)?$/.test(str)) {
    totalSec = parseFloat(str);
  }
  return Math.max(0, Math.ceil(totalSec));
}

export function getHeaderValue(headers, key) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    return headers.get(key) || headers.get(key.toLowerCase()) || undefined;
  }
  const lower = key.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) {
      return headers[k];
    }
  }
  return undefined;
}

export async function probeApiKey({ apiKey, model = 'openai/gpt-oss-20b', baseUrl = undefined, clientFactory = null }) {
  if (!apiKey || !apiKey.trim()) {
    return { valid: false, error: 'API key is empty' };
  }

  try {
    let client;
    if (clientFactory) {
      client = clientFactory({ apiKey: apiKey.trim() });
    } else {
      const { default: OpenAI } = await import('openai');
      client = new OpenAI({
        apiKey: apiKey.trim(),
        baseURL: normalizeBaseUrl('groq', baseUrl),
        maxRetries: 0
      });
    }

    const reqPromise = client.chat.completions.create({
      model,
      messages: [{ role: 'user', content: 'probe' }],
      max_tokens: 1
    });

    let resData;
    let resHeaders;

    if (typeof reqPromise.withResponse === 'function') {
      const withRes = await reqPromise.withResponse();
      resData = withRes.data;
      resHeaders = withRes.response?.headers;
    } else {
      const direct = await reqPromise;
      resData = direct.data || direct;
      resHeaders = direct.headers || direct.response?.headers;
    }

    const limitTokensRaw = getHeaderValue(resHeaders, 'x-ratelimit-limit-tokens');
    const remainingTokensRaw = getHeaderValue(resHeaders, 'x-ratelimit-remaining-tokens');
    const resetTokens = getHeaderValue(resHeaders, 'x-ratelimit-reset-tokens') || '';
    const limitRequestsRaw = getHeaderValue(resHeaders, 'x-ratelimit-limit-requests');
    const remainingRequestsRaw = getHeaderValue(resHeaders, 'x-ratelimit-remaining-requests');
    const resetRequests = getHeaderValue(resHeaders, 'x-ratelimit-reset-requests') || '';

    const limitTokens = limitTokensRaw ? parseInt(limitTokensRaw, 10) : undefined;
    const remainingTokens = remainingTokensRaw ? parseInt(remainingTokensRaw, 10) : undefined;
    const limitRequests = limitRequestsRaw ? parseInt(limitRequestsRaw, 10) : undefined;
    const remainingRequests = remainingRequestsRaw ? parseInt(remainingRequestsRaw, 10) : undefined;

    const validLimitTokens = Number.isFinite(limitTokens) ? limitTokens : undefined;
    const validRemainingTokens = Number.isFinite(remainingTokens) ? remainingTokens : undefined;
    const validLimitRequests = Number.isFinite(limitRequests) ? limitRequests : undefined;
    const validRemainingRequests = Number.isFinite(remainingRequests) ? remainingRequests : undefined;

    const isKnownModel = Object.prototype.hasOwnProperty.call(GROQ_OFFICIAL_QUOTAS, model);
    const official = GROQ_OFFICIAL_QUOTAS[model] || DEFAULT_QUOTA;

    let tier = 'free';
    if (validLimitTokens !== undefined && validLimitTokens >= official.developer.tpm) {
      tier = 'developer';
    } else if (isKnownModel && validLimitTokens !== undefined && validLimitTokens > official.free.tpm) {
      tier = 'developer';
    }

    const tierQuota = tier === 'developer' ? official.developer : official.free;

    const limits = {
      tpm: validLimitTokens ?? tierQuota.tpm,
      rpd: validLimitRequests ?? tierQuota.rpd,
      rpm: tierQuota.rpm,
      tpd: tierQuota.tpd
    };

    const remaining = {
      tpm: validRemainingTokens ?? limits.tpm,
      rpd: validRemainingRequests ?? limits.rpd
    };

    return {
      valid: true,
      tier,
      limits,
      remaining,
      limitTpm: limits.tpm,
      limitRpd: limits.rpd,
      resetTokens,
      resetRequests
    };
  } catch (err) {
    return {
      valid: false,
      error: err?.message || 'Invalid API Key',
      status: err?.status || (err?.message?.includes('401') ? 401 : undefined)
    };
  }
}

export class QuotaManager {
  constructor(config = {}, cwd = process.cwd()) {
    this.config = config;
    this.cwd = cwd;
    this.tierSimulation = getTierSimulationMode(config);
    this.tier = config.apiTier || 'free';
    this.modelStats = new Map();
    this.lastGenerationTime = null;
    this.onCooldownWait = null; // optional test hook
  }

  updateConfig(config) {
    this.config = config;
    this.tierSimulation = getTierSimulationMode(config);
    this.tier = config.apiTier || 'free';
  }

  isPaidTier() {
    if (this.config && Object.prototype.hasOwnProperty.call(this.config, 'tierSimulation') && this.config.tierSimulation !== undefined && this.config.tierSimulation !== '') {
      return getEffectiveTierPolicy(this.config).isPaid;
    }
    return this.tier === 'developer' || this.tier === 'paid';
  }

  recordGenerationEnd() {
    this.lastGenerationTime = Date.now();
  }

  getRemainingCooldown(cooldownSeconds = 45) {
    if (this.isPaidTier() || !this.lastGenerationTime || cooldownSeconds <= 0) {
      return 0;
    }
    const elapsedSec = Math.floor((Date.now() - this.lastGenerationTime) / 1000);
    return Math.max(0, cooldownSeconds - elapsedSec);
  }

  async enforceGenerationCooldown({ cooldownSeconds = 45, isPaid = false, onWait = null, signal = null, totalSeconds = undefined } = {}) {
    if (isPaid || this.isPaidTier() || cooldownSeconds <= 0) {
      return 0;
    }

    const remaining = this.getRemainingCooldown(cooldownSeconds);
    if (remaining <= 0) {
      return 0;
    }

    const total = totalSeconds !== undefined ? totalSeconds : cooldownSeconds;
    const waitHandler = onWait || this.onCooldownWait;
    if (typeof waitHandler === 'function') {
      await waitHandler(remaining, total, signal);
    } else {
      let spinner = null;
      try {
        const { createSpinner } = await import('../ui/renderer.js');
        spinner = createSpinner(`Rate limit buffer: enforcing ${total}s cooldown between consecutive generations. Ready in ${remaining}s...`).start();
      } catch {}

      for (let s = remaining; s > 0; s--) {
        if (signal?.aborted) {
          if (spinner) spinner.stop();
          const abortErr = new Error('Cooldown aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (spinner) {
          spinner.text = `Rate limit buffer: enforcing ${total}s cooldown between consecutive generations. Ready in ${s}s...`;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      if (spinner) {
        spinner.stop();
      }
    }

    this.lastGenerationTime = null;
    return remaining;
  }

  getTpmWaitSeconds(model, estimatedTokens = 1200) {
    if (this.isPaidTier() || !model || !this.modelStats.has(model)) {
      return 0;
    }
    const stats = this.modelStats.get(model);
    if (!stats || !stats.lastHeaderAt) {
      return 0;
    }
    const elapsedSec = Math.floor((Date.now() - stats.lastHeaderAt) / 1000);
    if (elapsedSec >= 60) {
      return 0;
    }
    if (stats.remainingTpm >= estimatedTokens) {
      return 0;
    }
    const parsedReset = parseResetDurationSeconds(stats.resetTokens);
    const resetTarget = parsedReset > 0 ? parsedReset : 15;
    return Math.max(1, resetTarget - elapsedSec + 1);
  }

  async enforceSmartRateLimit({
    modelKey = 'large',
    resolvedModel = '',
    cooldownSeconds = 45,
    isPaid = false,
    estimatedTokens = 1200,
    onWait = null,
    signal = null
  } = {}) {
    if (isPaid || this.isPaidTier()) {
      return 0;
    }

    const cooldownRemaining = modelKey === 'large' && cooldownSeconds > 0
      ? this.getRemainingCooldown(cooldownSeconds)
      : 0;
    const tpmWait = resolvedModel
      ? this.getTpmWaitSeconds(resolvedModel, estimatedTokens)
      : 0;
    const remaining = Math.max(cooldownRemaining, tpmWait);

    if (remaining <= 0) {
      return 0;
    }

    const total = Math.max(remaining, modelKey === 'large' ? (Number(cooldownSeconds) || 0) : remaining);
    const waitHandler = onWait || this.onCooldownWait;
    if (typeof waitHandler === 'function') {
      await waitHandler(remaining, total, signal);
    } else {
      let spinner = null;
      try {
        const { createSpinner } = await import('../ui/renderer.js');
        spinner = createSpinner(`Rate limit buffer: waiting ${remaining}s for free-tier quota/cooldown...`).start();
      } catch {}

      for (let s = remaining; s > 0; s--) {
        if (signal?.aborted) {
          if (spinner) spinner.stop();
          const abortErr = new Error('Cooldown aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (spinner) {
          spinner.text = `Rate limit buffer: waiting ${s}s for free-tier quota/cooldown...`;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      if (spinner) {
        spinner.stop();
      }
    }

    if (cooldownRemaining > 0) {
      this.lastGenerationTime = null;
    }
    return remaining;
  }

  _getModelStats(model) {
    if (!this.modelStats.has(model)) {
      const official = GROQ_OFFICIAL_QUOTAS[model] || DEFAULT_QUOTA;
      const tierQuota = this.isPaidTier() ? official.developer : official.free;
      this.modelStats.set(model, {
        limitTpm: tierQuota.tpm,
        remainingTpm: tierQuota.tpm,
        lastRequestTokens: 0,
        lastHeaderAt: 0,
        resetTokens: '',
        limitRpd: tierQuota.rpd,
        remainingRpd: tierQuota.rpd,
        hasHeaderRpd: false,
        resetRequests: '',
        limitRpm: tierQuota.rpm,
        limitTpd: tierQuota.tpd,
        requestTimestamps: []
      });
    }
    return this.modelStats.get(model);
  }

  async recordHeaders(model, headers, usage = null, cwd = this.cwd) {
    const stats = this._getModelStats(model);

    if (headers) {
      const limitTokens = getHeaderValue(headers, 'x-ratelimit-limit-tokens');
      const remTokens = getHeaderValue(headers, 'x-ratelimit-remaining-tokens');
      const resetTokens = getHeaderValue(headers, 'x-ratelimit-reset-tokens');
      const limitRequests = getHeaderValue(headers, 'x-ratelimit-limit-requests');
      const remRequests = getHeaderValue(headers, 'x-ratelimit-remaining-requests');
      const resetRequests = getHeaderValue(headers, 'x-ratelimit-reset-requests');

      const parseFinite = (raw) => {
        if (raw === undefined || raw === null || raw === '') return undefined;
        const n = parseInt(raw, 10);
        return Number.isFinite(n) ? n : undefined;
      };
      const parsedLimitTpm = parseFinite(limitTokens);
      const parsedRemTpm = parseFinite(remTokens);
      const parsedLimitRpd = parseFinite(limitRequests);
      const parsedRemRpd = parseFinite(remRequests);
      if (parsedLimitTpm !== undefined) stats.limitTpm = parsedLimitTpm;
      if (parsedRemTpm !== undefined) stats.remainingTpm = Math.max(0, parsedRemTpm);
      if (resetTokens !== undefined) stats.resetTokens = resetTokens;
      if (parsedLimitRpd !== undefined) stats.limitRpd = parsedLimitRpd;
      if (parsedRemRpd !== undefined) {
        stats.remainingRpd = Math.max(0, parsedRemRpd);
        stats.hasHeaderRpd = true;
      }
      if (resetRequests !== undefined) stats.resetRequests = resetRequests;
      stats.lastHeaderAt = Date.now();
    }

    // Record request timestamp for rolling 60s RPM tracking
    const now = Date.now();
    stats.requestTimestamps.push(now);
    stats.requestTimestamps = stats.requestTimestamps.filter((t) => now - t < 60000);

    // Record daily tokens in stateManager
    const tokens = usage?.total_tokens ?? ((usage?.prompt_tokens || 0) + (usage?.completion_tokens || 0));
    stats.lastRequestTokens = Number(tokens) || 0;
    try {
      await recordDailyTokens(model, tokens, cwd);
    } catch {
      // Non-fatal if state file inaccessible
    }

    return stats;
  }

  getRollingRpm(model) {
    const stats = this._getModelStats(model);
    const now = Date.now();
    stats.requestTimestamps = stats.requestTimestamps.filter((t) => now - t < 60000);
    return stats.requestTimestamps.length;
  }

  getModelSnapshot(model) {
    const stats = this._getModelStats(model);
    const now = Date.now();
    stats.requestTimestamps = stats.requestTimestamps.filter((t) => now - t < 60000);
    const usedTpm = Math.max(0, stats.limitTpm - stats.remainingTpm);
    return { ...stats, usedTpm, rollingRpm: stats.requestTimestamps.length };
  }

  async getDashboardData(cwd = this.cwd) {
    const smallModel = this.config?.modelSlots?.small?.model || this.config?.models?.small || 'openai/gpt-oss-20b';
    const largeModel = this.config?.modelSlots?.large?.model || this.config?.models?.large || 'openai/gpt-oss-120b';
    const targetModels = new Set([smallModel, largeModel, ...this.modelStats.keys()]);

    const tierPolicy = this.config?.tierSimulation
      ? getEffectiveTierPolicy(this.config)
      : {
          mode: this.isPaidTier() ? 'paid' : 'free',
          isSimulated: false,
          isRestricted: !this.isPaidTier(),
          isPaid: this.isPaidTier(),
          enforceQuotaLimits: !this.isPaidTier()
        };

    const result = {
      tier: this.tier,
      tierSimulation: tierPolicy.mode,
      effectiveMode: tierPolicy.mode,
      isSimulated: tierPolicy.isSimulated,
      isRestricted: tierPolicy.isRestricted,
      isPaid: this.isPaidTier(),
      models: []
    };

    for (const model of targetModels) {
      const stats = this._getModelStats(model);
      const usedRpm = this.getRollingRpm(model);
      const remainingRpm = Math.max(0, stats.limitRpm - usedRpm);

      let daily = { tokens: 0, requests: 0 };
      try {
        daily = await getDailyTokens(model, cwd);
      } catch {}

      const usedTpd = daily.tokens || 0;
      const remainingTpd = stats.limitTpd === Infinity ? Infinity : Math.max(0, stats.limitTpd - usedTpd);

      const usedRpd = daily.requests || 0;
      const remainingRpd = stats.hasHeaderRpd && stats.remainingRpd !== undefined
        ? stats.remainingRpd
        : (stats.limitRpd === Infinity ? Infinity : Math.max(0, stats.limitRpd - usedRpd));

      const usedTpm = Math.max(0, stats.limitTpm - stats.remainingTpm);

      let label = 'Model';
      if (model === smallModel && model === largeModel) {
        label = 'Primary';
      } else if (model === smallModel) {
        label = 'Small / Fast';
      } else if (model === largeModel) {
        label = 'Large / Prose & Plan';
      }

      result.models.push({
        model,
        label,
        limitTpm: stats.limitTpm,
        usedTpm,
        remainingTpm: stats.remainingTpm,
        resetTokens: stats.resetTokens,
        limitTpd: stats.limitTpd,
        usedTpd,
        remainingTpd,
        limitRpm: stats.limitRpm,
        usedRpm,
        remainingRpm,
        limitRpd: stats.limitRpd,
        usedRpd,
        remainingRpd,
        resetRequests: stats.resetRequests
      });
    }

    let minPct = Infinity;
    let bottleneckModel = null;
    let bottleneckMetric = null;

    if (!result.isPaid) {
      for (const m of result.models) {
        if (Number.isFinite(m.limitTpd) && m.limitTpd > 0 && Number.isFinite(m.remainingTpd)) {
          const tpdPct = Math.max(0, Math.min(100, (m.remainingTpd / m.limitTpd) * 100));
          if (tpdPct < minPct) {
            minPct = tpdPct;
            bottleneckModel = m.model;
            bottleneckMetric = 'TPD';
          }
        }
        if (Number.isFinite(m.limitRpd) && m.limitRpd > 0 && Number.isFinite(m.remainingRpd)) {
          const rpdPct = Math.max(0, Math.min(100, (m.remainingRpd / m.limitRpd) * 100));
          if (rpdPct < minPct) {
            minPct = rpdPct;
            bottleneckModel = m.model;
            bottleneckMetric = 'RPD';
          }
        }
      }
    }

    const isUncapped = result.isPaid || minPct === Infinity;
    result.isUncapped = isUncapped;
    result.dailyRemainingPct = isUncapped ? 100 : Math.max(0, Math.min(100, Math.round(minPct)));
    result.bottleneckModel = isUncapped ? null : bottleneckModel;
    result.bottleneckMetric = isUncapped ? null : bottleneckMetric;

    return result;
  }
}

// Global default instance for convenience
export const quotaManager = new QuotaManager();

export function recordHeaders(model, headers, usage = null, cwd = process.cwd()) {
  return quotaManager.recordHeaders(model, headers, usage, cwd);
}

export function isPaidTier() {
  return quotaManager.isPaidTier();
}

export function recordGenerationEnd() {
  return quotaManager.recordGenerationEnd();
}

export function getRemainingCooldown(cooldownSeconds = 45) {
  return quotaManager.getRemainingCooldown(cooldownSeconds);
}

export function enforceGenerationCooldown(options = {}) {
  return quotaManager.enforceGenerationCooldown(options);
}

export function getDashboardData(cwd = process.cwd()) {
  return quotaManager.getDashboardData(cwd);
}

/**
 * Shared workflow helper that enforces free-tier generation cooldown and TPM header waits.
 */
export async function enforceWorkflowCooldown({
  groqClient,
  config = {},
  activeUi = null,
  modelKey = 'large',
  estimatedTokens = 1200
} = {}) {
  const qm = groqClient?.quotaManager;
  if (!qm) return 0;

  const isPaid = config?.tierSimulation !== undefined && config?.tierSimulation !== ''
    ? getEffectiveTierPolicy(config).isPaid
    : Boolean(
        config?.apiTier === 'paid' ||
        config?.apiTier === 'developer' ||
        qm.isPaidTier?.()
      );
  if (isPaid) return 0;

  const defaultCooldown = activeUi?.isInteractive === false ? 0 : 45;
  const rawCooldown = Number(config?.cooldownSeconds);
  const cooldownSeconds = (config?.cooldownSeconds !== undefined && config?.cooldownSeconds !== '' && config?.cooldownSeconds !== null && Number.isFinite(rawCooldown))
    ? Math.max(0, rawCooldown)
    : defaultCooldown;

  const resolvedModel = modelKey === 'small'
    ? (groqClient?.resolveModel?.('small') || config?.modelSlots?.small?.model || config?.models?.small || 'openai/gpt-oss-20b')
    : (groqClient?.resolveModel?.('large') || config?.modelSlots?.large?.model || config?.models?.large || 'openai/gpt-oss-120b');

  const onWait = typeof activeUi?.createCooldownHandler === 'function'
    ? activeUi.createCooldownHandler({ isPaid, model: resolvedModel, reason: 'cooldown' })
    : undefined;

  if (typeof qm.enforceSmartRateLimit === 'function') {
    return qm.enforceSmartRateLimit({
      modelKey,
      resolvedModel,
      cooldownSeconds,
      isPaid,
      estimatedTokens,
      onWait,
      signal: activeUi?.signal
    });
  }

  if (modelKey === 'large' && typeof qm.enforceGenerationCooldown === 'function') {
    return qm.enforceGenerationCooldown({
      cooldownSeconds,
      isPaid,
      onWait,
      signal: activeUi?.signal
    });
  }
  return 0;
}
