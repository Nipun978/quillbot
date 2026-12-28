import { Groq } from 'groq-sdk';
import { logLlmPayload } from '../config/logger.js';
import { QuotaManager, quotaManager as defaultQuotaManager, getModelLimits } from './quotaManager.js';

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

function isReasoningModel(modelId = '') {
  const lower = String(modelId).toLowerCase();
  return lower.includes('gpt-oss') || lower.includes('deepseek-r1') || lower.includes('qwq') || lower.includes('reasoning');
}

function isTransientNetworkError(err) {
  const status = err?.status ?? err?.response?.status;
  if ([408, 500, 502, 503, 504].includes(Number(status))) {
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

function stripThinkingTags(rawText = '') {
  let clean = String(rawText || '');
  if (!clean) return '';
  if (clean.includes('</think>')) {
    clean = clean.slice(clean.indexOf('</think>') + 8);
  } else if (clean.includes('<think>')) {
    clean = clean.slice(0, clean.indexOf('<think>'));
  }
  return clean.trim();
}

function extractJsonFromText(rawText = '') {
  let clean = stripThinkingTags(rawText);
  if (!clean) return null;
  const fenceMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    clean = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(clean);
  } catch {
    const firstBrace = clean.indexOf('{');
    const lastBrace = clean.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(clean.slice(firstBrace, lastBrace + 1));
    }
    throw new SyntaxError('Unable to parse JSON object from model response');
  }
}

function extractJsonValidateFailed(err) {
  const errCode = err?.error?.error?.code || err?.error?.code || err?.code || '';
  const msg = String(err?.message || '');
  const isValidateErr =
    errCode === 'json_validate_failed' ||
    msg.includes('json_validate_failed') ||
    msg.includes('Failed to validate JSON');

  if (!isValidateErr) {
    return { matched: false, failedGeneration: '' };
  }

  let failedGeneration =
    err?.error?.error?.failed_generation ??
    err?.error?.failed_generation ??
    '';

  if (!failedGeneration && msg.includes('{')) {
    try {
      const parsedBody = JSON.parse(msg.slice(msg.indexOf('{')));
      failedGeneration = parsedBody?.error?.failed_generation ?? parsedBody?.failed_generation ?? '';
    } catch {}
  }

  return {
    matched: true,
    failedGeneration: typeof failedGeneration === 'string' ? failedGeneration : ''
  };
}

export class GroqClient {
  constructor(config, cwd = process.cwd(), quotaManager = null) {
    this.config = config;
    this.cwd = cwd;
    this.apiKey = config.groqApiKey;
    this.baseURL = config.groqBaseUrl || config.baseUrl || undefined;
    this.retryBaseDelayMs = config.retryBaseDelayMs !== undefined ? Number(config.retryBaseDelayMs) : 1000;
    this.client = new Groq({
      apiKey: this.apiKey,
      ...(this.baseURL ? { baseURL: this.baseURL } : {})
    });
    this.quotaManager = quotaManager || new QuotaManager(config, cwd);
    this.onRetryWait = null; // optional hook for testing or Web UI
    this.onQuotaUpdate = null; // optional hook for live quota events
    this.activeSignal = null; // optional AbortSignal for active session cancellation
  }

  updateConfig(config) {
    this.config = config;
    this.apiKey = config.groqApiKey;
    this.baseURL = config.groqBaseUrl || config.baseUrl || undefined;
    if (config.retryBaseDelayMs !== undefined) {
      this.retryBaseDelayMs = Number(config.retryBaseDelayMs);
    }
    this.client = new Groq({
      apiKey: this.apiKey,
      ...(this.baseURL ? { baseURL: this.baseURL } : {})
    });
    if (this.quotaManager) {
      this.quotaManager.updateConfig(config);
    }
  }

  resolveModel(modelKeyOrId) {
    if (modelKeyOrId === 'small') {
      return this.config.models.small || 'openai/gpt-oss-20b';
    }
    if (modelKeyOrId === 'large') {
      return this.config.models.large || 'openai/gpt-oss-120b';
    }
    return modelKeyOrId;
  }

  async _countdownWait(seconds, model, requestedWait, signal = this.activeSignal) {
    let spinner = null;
    if (process.stdout?.isTTY) {
      try {
        const { createSpinner } = await import('../ui/renderer.js');
        spinner = createSpinner(`Rate limit reached (429) on ${model}. Groq requested wait: ${requestedWait}s. Retrying in ${seconds}s...`).start();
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
        spinner.text = `Rate limit reached (429) on ${model}. Groq requested wait: ${requestedWait}s. Retrying in ${s}s...`;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (spinner) {
      spinner.stop();
    }
  }

  _resolveReasoningEffort(resolvedModel, explicitEffort, workflow) {
    if (!isReasoningModel(resolvedModel)) return undefined;
    if (explicitEffort) return explicitEffort;
    if (UTILITY_REASONING_WORKFLOWS.has(workflow)) {
      return 'low';
    }
    return undefined;
  }

  _clampMaxTokensForModel(resolvedModel, requestedMaxTokens = 4096) {
    const isPaid = this.quotaManager?.isPaidTier?.() || this.config?.apiTier === 'paid' || this.config?.apiTier === 'developer';
    const rawMax = Math.max(1, Number(requestedMaxTokens) || 4096);
    if (isPaid) return rawMax;
    const limits = getModelLimits(resolvedModel, this.config?.apiTier || 'free');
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

  async _waitForTpmIfNeeded(resolvedModel, messages = [], maxTokens = 4096, signal = this.activeSignal, onRetryWait = this.onRetryWait) {
    if (!this.quotaManager || typeof this.quotaManager.getTpmWaitSeconds !== 'function') return;
    if (this.quotaManager.isPaidTier?.()) return;
    const promptEst = messages.reduce((acc, m) => acc + Math.ceil((String(m?.content || '').length) / 4), 0);
    const estimatedTokens = Math.min(3000, Math.max(400, promptEst + Math.min(Number(maxTokens) || 1024, 1500)));
    const tpmWait = this.quotaManager.getTpmWaitSeconds(resolvedModel, estimatedTokens);
    if (tpmWait <= 0) return;

    if (typeof onRetryWait === 'function') {
      await onRetryWait(tpmWait, resolvedModel, tpmWait, 0, signal, 'tpm_buffer');
    } else {
      await this._countdownWait(tpmWait, resolvedModel, tpmWait, signal);
    }
  }

  async _executeWithRetry(fn, { model, workflow, maxRetries = 3, signal = this.activeSignal, onRetryWait = this.onRetryWait }) {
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
        // Fail fast on HTTP 413 / single-request token-ceiling rejections even when
        // provider error codes contain "rate_limit_exceeded".
        if (this._isNonRetryableSizeError(err)) {
          throw err;
        }
        const is429 = err?.status === 429 ||
                      err?.message?.includes('429') ||
                      err?.message?.toLowerCase().includes('rate limit') ||
                      err?.message?.toLowerCase().includes('rate_limit');

        if (is429 && attempt < maxRetries) {
          attempt++;
          const retryHeader = (typeof err.headers?.get === 'function' ? err.headers.get('retry-after') : err.headers?.['retry-after']) ||
                              (typeof err.response?.headers?.get === 'function' ? err.response.headers.get('retry-after') : err.response?.headers?.['retry-after']);
          const msgMatch = (err.message || '').match(/try again in ([\d\.]+)s/i);
          const waitSeconds = Math.ceil(parseFloat(retryHeader || msgMatch?.[1] || '8'));
          const targetWait = waitSeconds + 1;

          const retryHandler = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;
          if (typeof retryHandler === 'function') {
            await retryHandler(targetWait, model, waitSeconds, attempt, signal, 'rate_limit_429');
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

  async chatCompletion({
    model = 'large',
    messages = [],
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    sessionId = 'current',
    workflow = 'chatCompletion'
  }) {
    const resolvedModel = this.resolveModel(model);
    let effectiveMaxTokens = this._clampMaxTokensForModel(resolvedModel, maxTokens);
    let effectiveEffort = this._resolveReasoningEffort(resolvedModel, reasoningEffort, workflow);
    let boostedAfterLength = false;
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    try {
      await this._waitForTpmIfNeeded(resolvedModel, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
      return await this._executeWithRetry(async () => {
        while (true) {
          const payload = {
            model: resolvedModel,
            messages,
            temperature,
            max_tokens: effectiveMaxTokens,
            ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
          };

          const reqOpts = effectiveSignal ? { signal: effectiveSignal } : undefined;
          const createPromise = this.client.chat.completions.create(payload, reqOpts);

          let response;
          let headers;
          if (typeof createPromise.withResponse === 'function') {
            const withRes = await createPromise.withResponse();
            response = withRes.data;
            headers = withRes.response?.headers;
          } else {
            response = await createPromise;
            headers = response?.headers || response?.response?.headers;
          }

          const usage = response?.usage;
          if (this.quotaManager) {
            await this.quotaManager.recordHeaders(resolvedModel, headers, usage, this.cwd);
            if (typeof this.onQuotaUpdate === 'function') {
              this.onQuotaUpdate(resolvedModel, this.quotaManager.getModelSnapshot(resolvedModel));
            }
          }

          const choice = response?.choices?.[0];
          const finishReason = choice?.finish_reason;
          let result = choice?.message?.content || '';
          if (typeof result === 'string' && (result.includes('</think>') || result.includes('<think>'))) {
            const cleaned = stripThinkingTags(result);
            if (cleaned || result.includes('<think>')) {
              result = cleaned;
            }
          }

          // Recover transparently if a reasoning model spent its entire budget on hidden thinking tokens
          if (!result.trim() && finishReason === 'length' && !boostedAfterLength) {
            boostedAfterLength = true;
            effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 2048);
            if (isReasoningModel(resolvedModel)) {
              effectiveEffort = 'low';
            }
            continue;
          }

          await logLlmPayload({
            cwd: this.cwd,
            sessionId,
            workflow,
            model: resolvedModel,
            temperature,
            maxTokens: effectiveMaxTokens,
            messages,
            response: result
          });
          return result;
        }
      }, { model: resolvedModel, workflow, signal: effectiveSignal });
    } catch (err) {
      await logLlmPayload({
        cwd: this.cwd,
        sessionId,
        workflow,
        model: resolvedModel,
        temperature,
        maxTokens,
        messages,
        error: err
      });
      this._handleGroqError(err, resolvedModel);
    }
  }

  async jsonCompletion({
    model = 'small',
    messages = [],
    temperature = 0.2,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    sessionId = 'current',
    workflow = 'jsonCompletion'
  }) {
    const resolvedModel = this.resolveModel(model);
    let effectiveMaxTokens = this._clampMaxTokensForModel(resolvedModel, maxTokens);
    let effectiveEffort = this._resolveReasoningEffort(resolvedModel, reasoningEffort, workflow);
    let boostedAfterLength = false;
    let useResponseFormat = true;
    let retriedWithoutJsonMode = false;
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    try {
      await this._waitForTpmIfNeeded(resolvedModel, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
      return await this._executeWithRetry(async () => {
        while (true) {
          const reqOpts = effectiveSignal ? { signal: effectiveSignal } : undefined;
          const requestMessages = useResponseFormat
            ? messages
            : [
                ...messages,
                {
                  role: 'user',
                  content: 'Output ONLY a valid raw JSON object matching the required schema. Do not wrap in markdown fences or add any text outside the JSON.'
                }
              ];

          let response;
          let headers;
          try {
            const createPromise = this.client.chat.completions.create({
              model: resolvedModel,
              messages: requestMessages,
              temperature,
              max_tokens: effectiveMaxTokens,
              ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
              ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
            }, reqOpts);

            if (typeof createPromise.withResponse === 'function') {
              const withRes = await createPromise.withResponse();
              response = withRes.data;
              headers = withRes.response?.headers;
            } else {
              response = await createPromise;
              headers = response?.headers || response?.response?.headers;
            }
          } catch (apiErr) {
            const validateInfo = extractJsonValidateFailed(apiErr);
            if (validateInfo.matched) {
              if (validateInfo.failedGeneration.trim()) {
                try {
                  const salvaged = extractJsonFromText(validateInfo.failedGeneration);
                  if (salvaged && typeof salvaged === 'object') {
                    if (this.quotaManager) {
                      const errHeaders = apiErr?.headers || apiErr?.response?.headers || null;
                      await this.quotaManager.recordHeaders(resolvedModel, errHeaders, null, this.cwd);
                      if (typeof this.onQuotaUpdate === 'function') {
                        this.onQuotaUpdate(resolvedModel, this.quotaManager.getModelSnapshot(resolvedModel));
                      }
                    }
                    await logLlmPayload({
                      cwd: this.cwd,
                      sessionId,
                      workflow,
                      model: resolvedModel,
                      temperature,
                      maxTokens: effectiveMaxTokens,
                      messages: requestMessages,
                      response: salvaged
                    });
                    return salvaged;
                  }
                } catch {}
              }
              if (!retriedWithoutJsonMode) {
                retriedWithoutJsonMode = true;
                useResponseFormat = false;
                effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
                if (isReasoningModel(resolvedModel)) {
                  effectiveEffort = 'low';
                }
                continue;
              }
            }
            throw apiErr;
          }

          const usage = response?.usage;
          if (this.quotaManager) {
            await this.quotaManager.recordHeaders(resolvedModel, headers, usage, this.cwd);
            if (typeof this.onQuotaUpdate === 'function') {
              this.onQuotaUpdate(resolvedModel, this.quotaManager.getModelSnapshot(resolvedModel));
            }
          }

          const choice = response?.choices?.[0];
          const finishReason = choice?.finish_reason;
          const content = choice?.message?.content || '';

          if (!content.trim()) {
            if (finishReason === 'length' && !boostedAfterLength) {
              boostedAfterLength = true;
              effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
              if (isReasoningModel(resolvedModel)) {
                effectiveEffort = 'low';
              }
              continue;
            }
            throw new Error(`Empty JSON response from model '${resolvedModel}' (finish_reason: ${finishReason || 'unknown'})`);
          }

          let parsed;
          try {
            parsed = extractJsonFromText(content);
          } catch (jsonErr) {
            if (finishReason === 'length' && !boostedAfterLength) {
              boostedAfterLength = true;
              effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
              if (isReasoningModel(resolvedModel)) {
                effectiveEffort = 'low';
              }
              continue;
            }
            throw jsonErr;
          }

          await logLlmPayload({
            cwd: this.cwd,
            sessionId,
            workflow,
            model: resolvedModel,
            temperature,
            maxTokens: effectiveMaxTokens,
            messages: requestMessages,
            response: parsed
          });
          return parsed;
        }
      }, { model: resolvedModel, workflow, signal: effectiveSignal });
    } catch (err) {
      await logLlmPayload({
        cwd: this.cwd,
        sessionId,
        workflow,
        model: resolvedModel,
        temperature,
        maxTokens,
        messages,
        error: err
      });
      this._handleGroqError(err, resolvedModel);
    }
  }

  async streamChatCompletion({
    model = 'large',
    messages = [],
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onRetryWait = undefined,
    onChunk = () => {},
    sessionId = 'current',
    workflow = 'streamChatCompletion'
  }) {
    const resolvedModel = this.resolveModel(model);
    let effectiveMaxTokens = this._clampMaxTokensForModel(resolvedModel, maxTokens);
    let effectiveEffort = this._resolveReasoningEffort(resolvedModel, reasoningEffort, workflow);
    let boostedAfterLength = false;
    const effectiveSignal = signal || this.activeSignal;
    const effectiveOnRetryWait = onRetryWait !== undefined ? onRetryWait : this.onRetryWait;

    try {
      await this._waitForTpmIfNeeded(resolvedModel, messages, effectiveMaxTokens, effectiveSignal, effectiveOnRetryWait);
      return await this._executeWithRetry(async () => {
        while (true) {
          const reqOpts = effectiveSignal ? { signal: effectiveSignal } : undefined;
          const createPromise = this.client.chat.completions.create({
            model: resolvedModel,
            messages,
            temperature,
            max_tokens: effectiveMaxTokens,
            stream: true,
            ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
          }, reqOpts);

          let stream;
          let headers;
          if (typeof createPromise.withResponse === 'function') {
            const withRes = await createPromise.withResponse();
            stream = withRes.data;
            headers = withRes.response?.headers;
          } else {
            stream = await createPromise;
            headers = stream?.headers || stream?.response?.headers;
          }

          let fullText = '';
          let lastUsage = null;
          let lastFinishReason = null;
          let emittedAny = false;
          let thinkBuffer = '';
          let thinkState = 'checking'; // 'checking' | 'inside' | 'done'

          for await (const chunk of stream) {
            if (effectiveSignal?.aborted) {
              const abortErr = new Error('Request aborted');
              abortErr.name = 'AbortError';
              throw abortErr;
            }
            const choice = chunk.choices?.[0];
            if (choice?.finish_reason) {
              lastFinishReason = choice.finish_reason;
            }
            const delta = choice?.delta?.content || '';
            if (delta) {
              if (thinkState === 'done') {
                fullText += delta;
                emittedAny = true;
                onChunk(delta);
              } else {
                thinkBuffer += delta;
                if (thinkState === 'checking') {
                  const trimmedLeft = thinkBuffer.trimStart();
                  if (trimmedLeft.startsWith('<think>')) {
                    thinkState = 'inside';
                  } else if (trimmedLeft.length >= 7 || (trimmedLeft.length > 0 && !'<think>'.startsWith(trimmedLeft))) {
                    thinkState = 'done';
                    fullText += thinkBuffer;
                    emittedAny = true;
                    onChunk(thinkBuffer);
                    thinkBuffer = '';
                  }
                }
                if (thinkState === 'inside') {
                  const endIdx = thinkBuffer.indexOf('</think>');
                  if (endIdx !== -1) {
                    const after = thinkBuffer.slice(endIdx + 8).replace(/^\s+/, '');
                    thinkState = 'done';
                    thinkBuffer = '';
                    if (after) {
                      fullText += after;
                      emittedAny = true;
                      onChunk(after);
                    }
                  }
                }
              }
            }
            if (chunk.usage || chunk.x_groq?.usage) {
              lastUsage = chunk.usage || chunk.x_groq?.usage;
            }
          }

          if (thinkBuffer) {
            if (thinkState === 'inside') {
              // Unclosed <think> tag: avoid emitting raw reasoning unless nothing else exists
              if (!fullText.trim()) {
                const fallback = thinkBuffer.replace(/<\/?think>/g, '').trim();
                if (fallback) {
                  fullText += fallback;
                  emittedAny = true;
                  onChunk(fallback);
                }
              }
            } else {
              fullText += thinkBuffer;
              emittedAny = true;
              onChunk(thinkBuffer);
            }
          }

          // Recover transparently if reasoning model exhausted stream budget before producing content
          if (!fullText.trim() && !emittedAny && lastFinishReason === 'length' && !boostedAfterLength) {
            boostedAfterLength = true;
            effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 2048);
            if (isReasoningModel(resolvedModel)) {
              effectiveEffort = 'low';
            }
            continue;
          }

          const usage = lastUsage || {
            total_tokens: Math.ceil(fullText.length / 4) + messages.reduce((acc, m) => acc + Math.ceil((m.content?.length || 0) / 4), 0)
          };

          if (this.quotaManager) {
            await this.quotaManager.recordHeaders(resolvedModel, headers, usage, this.cwd);
            if (typeof this.onQuotaUpdate === 'function') {
              this.onQuotaUpdate(resolvedModel, this.quotaManager.getModelSnapshot(resolvedModel));
            }
          }

          await logLlmPayload({
            cwd: this.cwd,
            sessionId,
            workflow,
            model: resolvedModel,
            temperature,
            maxTokens: effectiveMaxTokens,
            messages,
            response: fullText
          });
          return fullText;
        }
      }, { model: resolvedModel, workflow, signal: effectiveSignal });
    } catch (err) {
      await logLlmPayload({
        cwd: this.cwd,
        sessionId,
        workflow,
        model: resolvedModel,
        temperature,
        maxTokens: effectiveMaxTokens,
        messages,
        error: err
      });
      this._handleGroqError(err, resolvedModel);
    }
  }

  _handleGroqError(err, model) {
    if (err?.name === 'AbortError') {
      throw err;
    }
    const message = err?.message || String(err);
    if (this._isNonRetryableSizeError(err)) {
      throw new Error(`Groq Request Too Large (${model}): ${message}. Reduce prompt context or max_tokens.`);
    }
    if (message.includes('401') || message.includes('invalid_api_key')) {
      throw new Error(`Groq Authentication Failed: Invalid API key. Please run /config or check .quillbot/config.json.`);
    }
    if (message.includes('429') || message.includes('rate_limit')) {
      throw new Error(`Groq Rate Limit Exceeded on model '${model}'. Please wait a moment and retry.`);
    }
    if (message.includes('model_not_found') || message.includes('does not exist')) {
      throw new Error(`Groq model '${model}' not found on your account. Check model names via /config.`);
    }
    throw new Error(`Groq API Error (${model}): ${message}`);
  }
}
