import OpenAI from 'openai';
import {
  getProviderPreset,
  normalizeBaseUrl,
  resolveTokenLimitParam,
  supportsReasoningEffortParam
} from '../providers.js';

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

export function extractJsonFromText(rawText = '') {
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

function isUnsupportedParamError(err, paramName) {
  const status = Number(err?.status ?? err?.response?.status);
  if (status !== 400 && status !== 422) return false;
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes(paramName.toLowerCase()) || msg.includes('unknown parameter') || msg.includes('unsupported') || msg.includes('unrecognized');
}

function normalizeUsage(rawUsage, fallbackPromptEst = 0, fallbackCompletionEst = 0) {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return {
      promptTokens: fallbackPromptEst,
      completionTokens: fallbackCompletionEst,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: fallbackPromptEst + fallbackCompletionEst,
      cost: null,
      estimated: true,
      inputTokensExcludeCache: false
    };
  }
  const promptTokens = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? fallbackPromptEst) || 0;
  const completionTokens = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? fallbackCompletionEst) || 0;
  const cachedInputTokens = Number(rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? 0) || 0;
  const cacheWriteTokens = Number(rawUsage.prompt_tokens_details?.cache_write_tokens ?? 0) || 0;
  const reasoningTokens = Number(rawUsage.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(rawUsage.total_tokens) || (promptTokens + completionTokens);
  const cost = Number.isFinite(Number(rawUsage.cost)) ? Number(rawUsage.cost) : null;

  return {
    promptTokens,
    completionTokens,
    cachedInputTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    cost,
    estimated: false,
    inputTokensExcludeCache: false,
    // Keep snake_case aliases for backwards compat with callers reading response.usage
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens
  };
}

function estimatePromptTokens(messages = []) {
  return messages.reduce((acc, m) => acc + Math.ceil((String(m?.content || '').length) / 4), 0);
}

export class OpenAiCompatAdapter {
  constructor({ providerId = 'groq', apiKey = '', baseUrl = '', timeout = 120000 } = {}) {
    this.providerId = providerId;
    this.preset = getProviderPreset(providerId);
    this.baseURL = normalizeBaseUrl(providerId, baseUrl || this.preset.baseUrl);
    this.apiKey = apiKey || (this.preset.isLocal ? (providerId === 'lmstudio' ? 'lm-studio' : 'ollama') : 'not-set');

    const defaultHeaders = {};
    if (providerId === 'openrouter') {
      defaultHeaders['HTTP-Referer'] = 'https://github.com/quillbot-studio';
      defaultHeaders['X-OpenRouter-Title'] = 'Quillbot Novel Studio';
    }

    // maxRetries: 0 so LlmClient._executeWithRetry owns all retry/backoff & UI hooks deterministically
    this.client = new OpenAI({
      apiKey: this.apiKey,
      baseURL: this.baseURL,
      timeout,
      maxRetries: 0,
      ...(Object.keys(defaultHeaders).length > 0 ? { defaultHeaders } : {})
    });
  }

  _buildTokenLimitPayload(model, maxTokens) {
    const param = resolveTokenLimitParam(this.providerId, model);
    return { [param]: maxTokens };
  }

  async chatCompletion({
    model,
    messages,
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null
  }) {
    let effectiveMaxTokens = maxTokens;
    let effectiveEffort = supportsReasoningEffortParam(this.providerId, model) ? reasoningEffort : undefined;
    let boostedAfterLength = false;
    let useEffort = Boolean(effectiveEffort);

    while (true) {
      const payload = {
        model,
        messages,
        temperature,
        ...this._buildTokenLimitPayload(model, effectiveMaxTokens),
        ...(useEffort && effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
      };

      const reqOpts = signal ? { signal } : undefined;
      let response;
      let headers;
      try {
        const createPromise = this.client.chat.completions.create(payload, reqOpts);
        if (typeof createPromise.withResponse === 'function') {
          const withRes = await createPromise.withResponse();
          response = withRes.data;
          headers = withRes.response?.headers;
        } else {
          response = await createPromise;
          headers = response?.headers || response?.response?.headers;
        }
      } catch (err) {
        if (useEffort && isUnsupportedParamError(err, 'reasoning_effort')) {
          useEffort = false;
          continue;
        }
        throw err;
      }

      const choice = response?.choices?.[0];
      const finishReason = choice?.finish_reason;
      let text = choice?.message?.content || '';
      if (typeof text === 'string' && (text.includes('</think>') || text.includes('<think>'))) {
        const cleaned = stripThinkingTags(text);
        if (cleaned || text.includes('<think>')) {
          text = cleaned;
        }
      }

      if (!text.trim() && finishReason === 'length' && !boostedAfterLength) {
        boostedAfterLength = true;
        effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 2048);
        if (supportsReasoningEffortParam(this.providerId, model)) {
          effectiveEffort = 'low';
          useEffort = true;
        }
        continue;
      }

      const usage = normalizeUsage(response?.usage, estimatePromptTokens(messages), Math.ceil(text.length / 4));
      return { text, usage, headers, finishReason };
    }
  }

  async jsonCompletion({
    model,
    messages,
    temperature = 0.2,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null
  }) {
    let effectiveMaxTokens = maxTokens;
    let effectiveEffort = supportsReasoningEffortParam(this.providerId, model) ? reasoningEffort : undefined;
    let boostedAfterLength = false;
    let useResponseFormat = this.preset.supportsJsonMode !== false;
    let retriedWithoutJsonMode = false;
    let useEffort = Boolean(effectiveEffort);

    while (true) {
      const requestMessages = useResponseFormat
        ? messages
        : [
            ...messages,
            {
              role: 'user',
              content: 'Output ONLY a valid raw JSON object matching the required schema. Do not wrap in markdown fences or add any text outside the JSON.'
            }
          ];

      const payload = {
        model,
        messages: requestMessages,
        temperature,
        ...this._buildTokenLimitPayload(model, effectiveMaxTokens),
        ...(useResponseFormat ? { response_format: { type: 'json_object' } } : {}),
        ...(useEffort && effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
      };

      const reqOpts = signal ? { signal } : undefined;
      let response;
      let headers;
      try {
        const createPromise = this.client.chat.completions.create(payload, reqOpts);
        if (typeof createPromise.withResponse === 'function') {
          const withRes = await createPromise.withResponse();
          response = withRes.data;
          headers = withRes.response?.headers;
        } else {
          response = await createPromise;
          headers = response?.headers || response?.response?.headers;
        }
      } catch (apiErr) {
        if (useEffort && isUnsupportedParamError(apiErr, 'reasoning_effort')) {
          useEffort = false;
          continue;
        }
        const validateInfo = extractJsonValidateFailed(apiErr);
        if (validateInfo.matched) {
          if (validateInfo.failedGeneration.trim()) {
            try {
              const salvaged = extractJsonFromText(validateInfo.failedGeneration);
              if (salvaged && typeof salvaged === 'object') {
                const errHeaders = apiErr?.headers || apiErr?.response?.headers || null;
                return {
                  data: salvaged,
                  usage: normalizeUsage(null, estimatePromptTokens(requestMessages), Math.ceil(validateInfo.failedGeneration.length / 4)),
                  headers: errHeaders
                };
              }
            } catch {}
          }
          if (!retriedWithoutJsonMode) {
            retriedWithoutJsonMode = true;
            useResponseFormat = false;
            effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
            if (supportsReasoningEffortParam(this.providerId, model)) {
              effectiveEffort = 'low';
              useEffort = true;
            }
            continue;
          }
        }
        if (useResponseFormat && !retriedWithoutJsonMode && isUnsupportedParamError(apiErr, 'response_format')) {
          retriedWithoutJsonMode = true;
          useResponseFormat = false;
          continue;
        }
        throw apiErr;
      }

      const choice = response?.choices?.[0];
      const finishReason = choice?.finish_reason;
      const content = choice?.message?.content || '';

      if (!content.trim()) {
        if (finishReason === 'length' && !boostedAfterLength) {
          boostedAfterLength = true;
          effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
          if (supportsReasoningEffortParam(this.providerId, model)) {
            effectiveEffort = 'low';
            useEffort = true;
          }
          continue;
        }
        throw new Error(`Empty JSON response from model '${model}' (finish_reason: ${finishReason || 'unknown'})`);
      }

      let parsed;
      try {
        parsed = extractJsonFromText(content);
      } catch (jsonErr) {
        if (finishReason === 'length' && !boostedAfterLength) {
          boostedAfterLength = true;
          effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 4096);
          if (supportsReasoningEffortParam(this.providerId, model)) {
            effectiveEffort = 'low';
            useEffort = true;
          }
          continue;
        }
        throw jsonErr;
      }

      const usage = normalizeUsage(response?.usage, estimatePromptTokens(requestMessages), Math.ceil(content.length / 4));
      return { data: parsed, usage, headers };
    }
  }

  async streamChatCompletion({
    model,
    messages,
    temperature = 0.7,
    maxTokens = 4096,
    reasoningEffort = undefined,
    signal = null,
    onChunk = () => {}
  }) {
    let effectiveMaxTokens = maxTokens;
    let effectiveEffort = supportsReasoningEffortParam(this.providerId, model) ? reasoningEffort : undefined;
    let boostedAfterLength = false;
    let useStreamOptions = this.preset.supportsStreamUsage !== false;
    let useEffort = Boolean(effectiveEffort);

    while (true) {
      const payload = {
        model,
        messages,
        temperature,
        ...this._buildTokenLimitPayload(model, effectiveMaxTokens),
        stream: true,
        ...(useStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(useEffort && effectiveEffort ? { reasoning_effort: effectiveEffort } : {})
      };

      const reqOpts = signal ? { signal } : undefined;
      let stream;
      let headers;
      try {
        const createPromise = this.client.chat.completions.create(payload, reqOpts);
        if (typeof createPromise.withResponse === 'function') {
          const withRes = await createPromise.withResponse();
          stream = withRes.data;
          headers = withRes.response?.headers;
        } else {
          stream = await createPromise;
          headers = stream?.headers || stream?.response?.headers;
        }
      } catch (err) {
        if (useStreamOptions && isUnsupportedParamError(err, 'stream_options')) {
          useStreamOptions = false;
          continue;
        }
        if (useEffort && isUnsupportedParamError(err, 'reasoning_effort')) {
          useEffort = false;
          continue;
        }
        throw err;
      }

      let fullText = '';
      let lastUsage = null;
      let lastFinishReason = null;
      let emittedAny = false;
      let thinkBuffer = '';
      let thinkState = 'checking';

      for await (const chunk of stream) {
        if (signal?.aborted) {
          const abortErr = new Error('Request aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (chunk.usage || chunk.x_groq?.usage) {
          lastUsage = chunk.usage || chunk.x_groq?.usage;
        }
        if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) {
          continue;
        }
        const choice = chunk.choices[0];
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
      }

      if (thinkBuffer) {
        if (thinkState === 'inside') {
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

      if (!fullText.trim() && !emittedAny && lastFinishReason === 'length' && !boostedAfterLength) {
        boostedAfterLength = true;
        effectiveMaxTokens = Math.max(effectiveMaxTokens * 2, 2048);
        if (supportsReasoningEffortParam(this.providerId, model)) {
          effectiveEffort = 'low';
          useEffort = true;
        }
        continue;
      }

      const usage = normalizeUsage(lastUsage, estimatePromptTokens(messages), Math.ceil(fullText.length / 4));
      return { text: fullText, usage, headers, finishReason: lastFinishReason };
    }
  }
}
