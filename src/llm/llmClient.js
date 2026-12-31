import { logLlmPayload } from '../config/logger.js';
import { resolveProviderApiKey } from '../config/keyVault.js';
import {
  getProviderPreset,
  isReasoningModel,
  normalizeBaseUrl,
  parseModelRef,
  formatModelRef
} from './providers.js';
import { getEffectiveTierPolicy } from './tierPolicy.js';
import { QuotaManager, getModelLimits, getHeaderValue } from './quotaManager.js';
import { defaultPricingCatalog } from './pricingCatalog.js';
import { UsageLedger } from './usageLedger.js';
import { OpenAiCompatAdapter } from './adapters/openaiCompatAdapter.js';
import { AnthropicAdapter } from './adapters/anthropicAdapter.js';

const UTILITY_REASONING_WORKFLOWS = new Set([
  'INIT_CONDENSE',
  'CONDENSE_BEAT',
  'CONDENSE_BEAT_PROSE',
  'UPDATE_STORY_SO_FAR',
  'IMPROVISE_BIBLE_QUERY',
  'IMPROVISE_GENERAL_QUERY',
  'QUERY_REWRITE',
  'CONTINUITY_CRITIC',
  'COMPRESS_CONVERSATION_TURNS',
  'BIBLE_SAVE_EXTRACT',
  'CHAPTER_SUMMARY',
  'LEARN_AUTHOR_TASTE',
  'AGENT_INTENT_ROUTER',
  'PLAN_CRITIC',
  'BUTTERFLY_AUDIT'
]);

function isTransientNetworkError(err) {
  const status = err?.status ?? err?.response?.status;
  if ([408, 500, 502, 503, 504, 529].includes(Number(status))) {
    return true;
  }
  const msg = `${err?.name || ''} ${err?.message || ''} ${err?.cause?.message || ''} ${err?.cause?.code || ''} ${err?.code || ''}`.toLowerCase();
  return (
    msg.includes('connection error') ||
    msg.includes('apiconnectionerror') ||
    msg.includes('apiconnectiontimeouterror') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('eai_again') ||
    msg.includes('socket hang up') ||
    msg.includes('fetch failed')
  );
}

function isFallbackEligibleError(err) {
  if (!err || err.name === 'AbortError') return false;
  const status = Number(err?.status ?? err?.response?.status);
  if (status === 400 || status === 401 || status === 403 || status === 404 || status === 413 || status === 422) {
    return false;
  }
  if (status === 429 || status === 408 || status >= 500) {
    return true;
  }
  return isTransientNetworkError(err);
}

export class LlmClient {
  constructor(config = {}, cwd = process.cwd(), quotaManager = null, options = {}) {
    this.config = config;
    this.cwd = cwd;
    this.retryBaseDelayMs = config.retryBaseDelayMs !== undefined ? Number(config.retryBaseDelayMs) : 1000;
    this.quotaManager = quotaManager || new QuotaManager(config, cwd);
    this.usageLedger = options.usageLedger || new UsageLedger(cwd);
    this.pricingCatalog = options.pricingCatalog || defaultPricingCatalog;
    this.hostKeys = options.hostKeys || null;
    this.adapters = new Map();

    // Legacy compatibility fields
    this.apiKey = config.groqApiKey || '';
    this.baseURL = config.groqBaseUrl || config.baseUrl || undefined;
    this.onRetryWait = null;
    this.onQuotaUpdate = null;
    this.onUsageUpdate = null;
    this.activeSignal = null;
  }

  updateConfig(config = {}, options = {}) {
    this.config = config;
    this.apiKey = config.groqApiKey || '';
    this.baseURL = config.groqBaseUrl || config.baseUrl || undefined;
    if (options.hostKeys !== undefined) {
      this.hostKeys = options.hostKeys;
    }
    if (config.retryBaseDelayMs !== undefined) {
      this.retryBaseDelayMs = Number(config.retryBaseDelayMs);
    }
    this.adapters.clear();
    if (this.quotaManager) {
      this.quotaManager.updateConfig(config);
    }
  }

  resolveTarget(modelKeyOrRef = 'large') {
    const slots = this.config?.modelSlots || {};
    const legacyModels = this.config?.models || {};

    if (modelKeyOrRef === 'small') {
      if (slots.small?.provider && slots.small?.model) {
        return {
          provider: String(slots.small.provider).toLowerCase(),
          model: String(slots.small.model).trim()
        };
      }
      return parseModelRef(legacyModels.small || 'openai/gpt-oss-20b', 'groq');
    }

    if (modelKeyOrRef === 'large') {
      if (slots.large?.provider && slots.large?.model) {
        return {
          provider: String(slots.large.provider).toLowerCase(),
          model: String(slots.large.model).trim()
        };
      }
      return parseModelRef(legacyModels.large || 'openai/gpt-oss-120b', 'groq');
    }

    return parseModelRef(modelKeyOrRef, slots.large?.provider || 'groq');
  }

  resolveModel(modelKeyOrRef) {
    return this.resolveTarget(modelKeyOrRef).model;
  }

  getFallbackTarget(primaryTarget) {
    const fb = this.config?.fallbackModel;
    if (!fb || !fb.enabled || !fb.provider || !fb.model) return null;
    const target = {
      provider: String(fb.provider).toLowerCase(),
      model: String(fb.model).trim()
    };
    if (target.provider === primaryTarget.provider && target.model === primaryTarget.model) {
      return null;
    }
    return target;
  }

  _getProviderConnection(providerId) {
    const preset = getProviderPreset(providerId);
    const resolvedKey = resolveProviderApiKey(preset.id, this.config, { hostKeys: this.hostKeys });
    const configuredBase =
      this.config?.providers?.[preset.id]?.baseUrl ||
      (preset.id === 'groq' ? (this.config?.groqBaseUrl || this.config?.baseUrl) : '') ||
      preset.baseUrl;
    const baseUrl = normalizeBaseUrl(preset.id, configuredBase);
    return {
      preset,
      apiKey: resolvedKey.apiKey,
      keySource: resolvedKey.source,
      baseUrl
    };
  }

  _getAdapter(providerId) {
    const conn = this._getProviderConnection(providerId);
    // Support legacy unit tests injecting `groqClient.client = mockSdk` directly
    if (this.client && conn.preset.adapter === 'openai-compat') {
      const injected = new OpenAiCompatAdapter({
        providerId: conn.preset.id,
        apiKey: conn.apiKey || 'injected',
        baseUrl: conn.baseUrl
      });
      injected.client = this.client;
      return injected;
    }
    const cacheKey = `${conn.preset.id}::${conn.baseUrl}::${conn.apiKey ? conn.apiKey.slice(-6) : 'none'}`;
    if (this.adapters.has(cacheKey)) {
      return this.adapters.get(cacheKey);
    }

    let adapter;
    if (conn.preset.adapter === 'anthropic-native') {
      adapter = new AnthropicAdapter({
        apiKey: conn.apiKey,
        baseUrl: conn.baseUrl
      });
    } else {
      adapter = new OpenAiCompatAdapter({
        providerId: conn.preset.id,
        apiKey: conn.apiKey,
        baseUrl: conn.baseUrl
      });
    }

    this.adapters.set(cacheKey, adapter);
    return adapter;
  }

  _isRestrictedFreeMode() {
    if (this.config && Object.prototype.hasOwnProperty.call(this.config, 'tierSimulation') && this.config.tierSimulation !== undefined) {
      return getEffectiveTierPolicy(this.config).enforceQuotaLimits;
    }
    return this.quotaManager ? !this.quotaManager.isPaidTier() : false;
  }

  _resolveReasoningEffort(modelId, explicitEffort, workflow) {
    if (!isReasoningModel(modelId)) return undefined;
    if (explicitEffort) return explicitEffort;
    if (UTILITY_REASONING_WORKFLOWS.has(workflow)) {
      return 'low';
    }
    return undefined;
  }

  _clampMaxTokensForModel(providerIdOrModel, resolvedModelOrMax, maybeRequestedMaxTokens) {
    // Support both legacy 2-arg `(modelId, maxTokens)` and 3-arg `(providerId, modelId, maxTokens)`
    let providerId = 'groq';
    let resolvedModel = resolvedModelOrMax;
    let requestedMaxTokens = maybeRequestedMaxTokens;
    if (maybeRequestedMaxTokens === undefined) {
      resolvedModel = providerIdOrModel;
      requestedMaxTokens = resolvedModelOrMax;
    } else {
      providerId = providerIdOrModel;
    }
    const rawMax = Math.max(1, Number(requestedMaxTokens) || 4096);
    if (!this._isRestrictedFreeMode() || providerId !== 'groq') return rawMax;
    const limits = getModelLimits(resolvedModel, 'free');
    if (Number.isFinite(limits.otpm) && limits.otpm > 100) {
      return Math.min(rawMax, limits.otpm - 50);
    }
    return rawMax;
  }

  _isNonRetryableSizeError(err) {
    const status = Number(err?.status ?? err?.response?.status);
    const msg = String(err?.message || '').toLowerCase();
    return (
      status === 413 ||
      msg.includes('request too large') ||
      msg.includes('payload too large') ||
      msg.includes('expected output tokens exceed') ||
      msg.includes('please reduce your message size') ||
      msg.includes('reduce max_tokens')
    );
  }

  async _countdownWait(seconds, model, requestedWait, signal = this.activeSignal) {
    let spinner = null;
    if (process.stdout?.isTTY) {
      try {
        const { createSpinner } = await import('../ui/renderer.js');
        spinner = createSpinner(`Rate limit reached (429) on ${model}. Requested wait: ${requestedWait}s. Retrying in ${seconds}s...`).start();
      } catch {}
    }

    for (let s = seconds; s > 0; s--) {
      if (signal?.aborted) {
        if (spinner) spinner.stop();
        const abortErr = new Error('Request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (spinner) {
        spinner.text = `Rate limit reached (429) on ${model}. Requested wait: ${requestedWait}s. Retrying in ${s}s...`;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (spinner) spinner.stop();
  }

  async _waitForTpmIfNeeded(providerId, resolvedModel, messages = [], maxTokens = 4096, signal = this.activeSignal, onRetryWait = this.onRetryWait) {
    if (!this.quotaManager || typeof this.quotaManager.getTpmWaitSeconds !== 'function') return;
    if (!this._isRestrictedFreeMode()) return;
    const promptEst = messages.reduce((acc, m) => acc + Math.ceil((String(m?.content || '').length) / 4), 0);
    const estimatedTokens = Math.min(3000, Math.max(400, promptEst + Math.min(Number(maxTokens) || 1024, 1500)));
    const tpmWait = this.quotaManager.getTpmWaitSeconds(resolvedModel, estimatedTokens);
    if (tpmWait <= 0) return;

    if (typeof onRetryWait === 'function') {
      await onRetryWait(tpmWait, resolvedModel, tpmWait, 0, signal, 'tpm_buffer', providerId);
    } else {
      await this._countdownWait(tpmWait, resolvedModel, tpmWait, signal);
    }
  }

  async _executeWithRetry(fn, { providerId, model, workflow, maxRetries = 3, signal = this.activeSignal, onRetryWait = this.onRetryWait }) {
    let attempt = 0;
    while (true) {
      if (signal?.aborted) {
        const abortErr = new Error('Request aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      try {
        return await fn();
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw err;
        }
        if (this._isNonRetryableSizeError(err)) {
          throw err;
        }
        const is429 = err?.status === 429 ||
          err?.message?.includes('429') ||
          err?.message?.toLowerCase().includes('rate limit') ||
          err?.message?.toLowerCase().includes('rate_limit');

        if (is429 && attempt < maxRetries) {
          attempt++;
          const retryHeader = getHeaderValue(err.headers, 'retry-after') || getHeaderValue(err.response?.headers, 'retry-after');
          const msgMatch = (err.message || '').match(/try again in ([\d.]+)s/i);
          const waitSeconds = Math.ceil(parseFloat(retryHeader || msgMatch?.[1] || '8'));
          const targetWait = waitSeconds + 1;

          // BUG FIX: always honor per-call onRetryWait passed into _executeWithRetry
          const retryHandler = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;
          if (typeof retryHandler === 'function') {
            await retryHandler(targetWait, model, waitSeconds, attempt, signal, 'rate_limit_429', providerId);
          } else {
            await this._countdownWait(targetWait, model, waitSeconds, signal);
          }
          continue;
        }

        if (isTransientNetworkError(err) && attempt < maxRetries) {
          attempt++;
          const backoffMs = Math.min(this.retryBaseDelayMs * Math.pow(2, attempt - 1), 8000);
          if (backoffMs > 0) {
            await new Promise((resolve, reject) => {
              if (signal?.aborted) {
                const abortErr = new Error('Request aborted');
                abortErr.name = 'AbortError';
                reject(abortErr);
                return;
              }
              const timer = setTimeout(() => {
                signal?.removeEventListener?.('abort', onAbort);
                resolve();
              }, backoffMs);
              const onAbort = () => {
                clearTimeout(timer);
                const abortErr = new Error('Request aborted');
                abortErr.name = 'AbortError';
                reject(abortErr);
              };
              signal?.addEventListener?.('abort', onAbort, { once: true });
            });
          }
          continue;
        }

        throw err;
      }
    }
  }

  async _recordTelemetry({ providerId, model, workflow, headers, usage, usedFallback = false, onQuotaUpdate, onUsageUpdate }) {
    if (this.quotaManager) {
      await this.quotaManager.recordHeaders(model, headers, usage, this.cwd);
      const qHook = onQuotaUpdate || this.onQuotaUpdate;
      if (typeof qHook === 'function') {
        qHook(model, this.quotaManager.getModelSnapshot(model));
      }
    }

    const costInfo = this.pricingCatalog.calculateRequestCost({
      providerId,
      modelId: model,
      usage,
      config: this.config
    });

    let ledgerEntry = null;
    try {
      const recorded = await this.usageLedger.recordUsage({
        providerId,
        modelId: model,
        workflow,
        usage,
        costUsd: costInfo.costUsd,
        costSource: costInfo.source,
        usedFallback,
        cwd: this.cwd
      });
      ledgerEntry = recorded.entry;
      const uHook = onUsageUpdate || this.onUsageUpdate;
      if (typeof uHook === 'function') {
        const summary = await this.usageLedger.getSummary(this.config, this.cwd);
        uHook(ledgerEntry, summary);
      }
    } catch {
      // Non-fatal telemetry failure
    }
    return ledgerEntry;
  }

  async _runWithOptionalFallback(primaryTarget, runner, { signal, onRetryWait, workflow }) {
    try {
      return await runner(primaryTarget, false);
    } catch (err) {
      const fallback = this.getFallbackTarget(primaryTarget);
      if (!fallback || !isFallbackEligibleError(err) || signal?.aborted) {
        throw err;
      }
      if (typeof onRetryWait === 'function') {
        // Optional subtle notification; ignore failures
        try {
          await onRetryWait(0, fallback.model, 0, 1, signal, 'fallback_switch', fallback.provider);
        } catch {}
      }
      return await runner(fallback, true);
    }
  }

  _formatError(err, providerId, model) {
    if (err?.name === 'AbortError') return err;
    const preset = getProviderPreset(providerId);
    const label = preset.label || providerId;
    const message = err?.message || String(err);

    if (this._isNonRetryableSizeError(err)) {
      return new Error(`${label} Request Too Large (${model}): ${message}. Reduce prompt context or max_tokens.`);
    }
    if (err?.status === 401 || message.includes('401') || message.toLowerCase().includes('invalid_api_key') || message.toLowerCase().includes('invalid x-api-key')) {
      return new Error(`${label} Authentication Failed: Invalid API key. Please check Settings or run /config.`);
    }
    if (err?.status === 429 || message.includes('429') || message.toLowerCase().includes('rate_limit') || message.toLowerCase().includes('rate limit')) {
      return new Error(`${label} Rate Limit Exceeded on model '${model}'. Please wait a moment and retry.`);
    }
    if (err?.status === 404 || message.toLowerCase().includes('model_not_found') || message.toLowerCase().includes('does not exist')) {
      return new Error(`${label} model '${model}' not found on your account. Check model ID in Settings or /config.`);
    }
    return new Error(`${label} API Error (${model}): ${message}`);
  }

  async chatCompletion({
    model = 'large',
    messages = [],
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    onQuotaUpdate = undefined,
    onUsageUpdate = undefined,
    sessionId = 'current',
    workflow = 'chatCompletion'
  }) {
    const primaryTarget = this.resolveTarget(model);
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    return this._runWithOptionalFallback(primaryTarget, async (target, usedFallback) => {
      const effectiveMaxTokens = this._clampMaxTokensForModel(target.provider, target.model, maxTokens);
      const effectiveEffort = this._resolveReasoningEffort(target.model, reasoningEffort, workflow);
      const adapter = this._getAdapter(target.provider);

      try {
        await this._waitForTpmIfNeeded(target.provider, target.model, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
        const res = await this._executeWithRetry(
          () => adapter.chatCompletion({
            model: target.model,
            messages,
            temperature,
            maxTokens: effectiveMaxTokens,
            reasoningEffort: effectiveEffort,
            signal: effectiveSignal
          }),
          {
            providerId: target.provider,
            model: target.model,
            workflow,
            signal: effectiveSignal,
            onRetryWait: effectiveOnRetryWait
          }
        );

        await this._recordTelemetry({
          providerId: target.provider,
          model: target.model,
          workflow,
          headers: res.headers,
          usage: res.usage,
          usedFallback,
          onQuotaUpdate,
          onUsageUpdate
        });

        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          response: res.text
        });
        return res.text;
      } catch (err) {
        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          error: err
        });
        throw this._formatError(err, target.provider, target.model);
      }
    }, { signal: effectiveSignal, onRetryWait: effectiveOnRetryWait, workflow });
  }

  async jsonCompletion({
    model = 'small',
    messages = [],
    temperature = 0.2,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    onQuotaUpdate = undefined,
    onUsageUpdate = undefined,
    sessionId = 'current',
    workflow = 'jsonCompletion'
  }) {
    const primaryTarget = this.resolveTarget(model);
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    return this._runWithOptionalFallback(primaryTarget, async (target, usedFallback) => {
      const effectiveMaxTokens = this._clampMaxTokensForModel(target.provider, target.model, maxTokens);
      const effectiveEffort = this._resolveReasoningEffort(target.model, reasoningEffort, workflow);
      const adapter = this._getAdapter(target.provider);

      try {
        await this._waitForTpmIfNeeded(target.provider, target.model, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
        const res = await this._executeWithRetry(
          () => adapter.jsonCompletion({
            model: target.model,
            messages,
            temperature,
            maxTokens: effectiveMaxTokens,
            reasoningEffort: effectiveEffort,
            signal: effectiveSignal
          }),
          {
            providerId: target.provider,
            model: target.model,
            workflow,
            signal: effectiveSignal,
            onRetryWait: effectiveOnRetryWait
          }
        );

        await this._recordTelemetry({
          providerId: target.provider,
          model: target.model,
          workflow,
          headers: res.headers,
          usage: res.usage,
          usedFallback,
          onQuotaUpdate,
          onUsageUpdate
        });

        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          response: res.data
        });
        return res.data;
      } catch (err) {
        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          error: err
        });
        throw this._formatError(err, target.provider, target.model);
      }
    }, { signal: effectiveSignal, onRetryWait: effectiveOnRetryWait, workflow });
  }

  async streamChatCompletion({
    model = 'large',
    messages = [],
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    onQuotaUpdate = undefined,
    onUsageUpdate = undefined,
    onChunk = () => {},
    sessionId = 'current',
    workflow = 'streamChatCompletion'
  }) {
    const primaryTarget = this.resolveTarget(model);
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    return this._runWithOptionalFallback(primaryTarget, async (target, usedFallback) => {
      const effectiveMaxTokens = this._clampMaxTokensForModel(target.provider, target.model, maxTokens);
      const effectiveEffort = this._resolveReasoningEffort(target.model, reasoningEffort, workflow);
      const adapter = this._getAdapter(target.provider);

      try {
        await this._waitForTpmIfNeeded(target.provider, target.model, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
        const res = await this._executeWithRetry(
          () => adapter.streamChatCompletion({
            model: target.model,
            messages,
            temperature,
            maxTokens: effectiveMaxTokens,
            reasoningEffort: effectiveEffort,
            signal: effectiveSignal,
            onChunk
          }),
          {
            providerId: target.provider,
            model: target.model,
            workflow,
            signal: effectiveSignal,
            onRetryWait: effectiveOnRetryWait
          }
        );

        await this._recordTelemetry({
          providerId: target.provider,
          model: target.model,
          workflow,
          headers: res.headers,
          usage: res.usage,
          usedFallback,
          onQuotaUpdate,
          onUsageUpdate
        });

        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          response: res.text
        });
        return res.text;
      } catch (err) {
        await logLlmPayload({
          cwd: this.cwd,
          sessionId,
          workflow,
          model: formatModelRef(target.provider, target.model),
          temperature,
          maxTokens: effectiveMaxTokens,
          messages,
          error: err
        });
        throw this._formatError(err, target.provider, target.model);
      }
    }, { signal: effectiveSignal, onRetryWait: effectiveOnRetryWait, workflow });
  }

  /**
   * Probes any supported provider by listing models or issuing a minimal 1-token completion.
   */
  async probeProvider({ providerId = 'groq', apiKey = '', model = '', baseUrl = '' } = {}) {
    const preset = getProviderPreset(providerId);
    const keyToUse = (apiKey && apiKey.trim()) || this._getProviderConnection(preset.id).apiKey;
    const baseToUse = normalizeBaseUrl(preset.id, baseUrl || this._getProviderConnection(preset.id).baseUrl);

    if (preset.requiresApiKey && !keyToUse) {
      return { valid: false, providerId: preset.id, error: `${preset.label} API key is empty` };
    }

    try {
      const modelsRes = await this.pricingCatalog.listProviderModels({
        providerId: preset.id,
        apiKey: keyToUse,
        baseUrl: baseToUse,
        config: this.config
      });

      if (preset.isLocal) {
        if (!modelsRes.liveListed) {
          return {
            valid: false,
            providerId: preset.id,
            error: modelsRes.error || `Could not reach ${preset.label} at ${baseToUse}`,
            models: []
          };
        }
        return {
          valid: true,
          providerId: preset.id,
          tier: 'paid',
          models: modelsRes.models,
          limits: { tpm: Infinity, rpd: Infinity, rpm: Infinity, tpd: Infinity },
          remaining: { tpm: Infinity, rpd: Infinity }
        };
      }

      const probeModel = model || preset.defaultModels.small || modelsRes.models?.[0]?.id;
      let headers = null;
      if (preset.id === 'anthropic') {
        const adapter = new AnthropicAdapter({ apiKey: keyToUse, baseUrl: baseToUse });
        const r = await adapter.chatCompletion({
          model: probeModel,
          messages: [{ role: 'user', content: 'hi' }],
          maxTokens: 1,
          temperature: 0
        });
        headers = r.headers;
      } else {
        const adapter = new OpenAiCompatAdapter({
          providerId: preset.id,
          apiKey: keyToUse,
          baseUrl: baseToUse,
          timeout: 15000
        });
        const r = await adapter.chatCompletion({
          model: probeModel,
          messages: [{ role: 'user', content: 'probe' }],
          maxTokens: 1,
          temperature: 0
        });
        headers = r.headers;
      }

      const limitTokens = parseInt(getHeaderValue(headers, 'x-ratelimit-limit-tokens'), 10);
      const remTokens = parseInt(getHeaderValue(headers, 'x-ratelimit-remaining-tokens'), 10);
      const limitReqs = parseInt(getHeaderValue(headers, 'x-ratelimit-limit-requests'), 10);
      const remReqs = parseInt(getHeaderValue(headers, 'x-ratelimit-remaining-requests'), 10);

      const limits = {
        tpm: Number.isFinite(limitTokens) ? limitTokens : null,
        rpd: Number.isFinite(limitReqs) ? limitReqs : null,
        rpm: null,
        tpd: null
      };
      const remaining = {
        tpm: Number.isFinite(remTokens) ? remTokens : limits.tpm,
        rpd: Number.isFinite(remReqs) ? remReqs : limits.rpd
      };

      // Infer Groq tier strictly for informational badge
      let tier = 'paid';
      if (preset.id === 'groq' && Number.isFinite(limitTokens) && limitTokens <= 12000) {
        tier = 'free';
      }

      return {
        valid: true,
        providerId: preset.id,
        tier,
        models: modelsRes.models || [],
        limits,
        remaining,
        resetTokens: getHeaderValue(headers, 'x-ratelimit-reset-tokens') || '',
        resetRequests: getHeaderValue(headers, 'x-ratelimit-reset-requests') || ''
      };
    } catch (err) {
      return {
        valid: false,
        providerId: preset.id,
        error: err?.message || `Failed to verify ${preset.label} key`,
        status: err?.status
      };
    }
  }
}
