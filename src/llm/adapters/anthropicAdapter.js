import { normalizeBaseUrl } from '../providers.js';
import { extractJsonFromText } from './openaiCompatAdapter.js';

const ANTHROPIC_VERSION = '2023-06-01';

function splitSystemAndMessages(messages = []) {
  const systemParts = [];
  const converted = [];

  for (const m of messages) {
    if (!m) continue;
    const role = String(m.role || 'user').toLowerCase();
    const text = typeof m.content === 'string' ? m.content : String(m.content || '');
    if (role === 'system') {
      if (text.trim()) {
        systemParts.push(text);
      }
      continue;
    }
    const anthropicRole = role === 'assistant' ? 'assistant' : 'user';
    // Merge adjacent identical roles because Anthropic Messages API requires alternating user/assistant turns
    if (converted.length > 0 && converted[converted.length - 1].role === anthropicRole) {
      converted[converted.length - 1].content += `\n\n${text}`;
    } else {
      converted.push({ role: anthropicRole, content: text });
    }
  }

  if (converted.length === 0) {
    converted.push({ role: 'user', content: 'Continue.' });
  } else if (converted[0].role !== 'user') {
    converted.unshift({ role: 'user', content: 'Continue.' });
  }

  const systemText = systemParts.join('\n\n').trim();
  const systemBlocks = systemText
    ? [{ type: 'text', text: systemText, cache_control: { type: 'ephemeral' } }]
    : undefined;

  return { systemBlocks, messages: converted };
}

function normalizeAnthropicUsage(rawUsage, fallbackPromptEst = 0, fallbackCompletionEst = 0) {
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
      inputTokensExcludeCache: true
    };
  }
  const inputTokens = Number(rawUsage.input_tokens) || 0;
  const cacheReadTokens = Number(rawUsage.cache_read_input_tokens) || 0;
  const cacheWriteTokens = Number(rawUsage.cache_creation_input_tokens) || 0;
  const outputTokens = Number(rawUsage.output_tokens) || 0;
  const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;

  return {
    promptTokens: inputTokens,
    completionTokens: outputTokens,
    cachedInputTokens: cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens: 0,
    totalTokens,
    cost: null,
    estimated: false,
    // Crucial: Anthropic's input_tokens EXCLUDES cache read/write tokens!
    inputTokensExcludeCache: true,
    prompt_tokens: inputTokens + cacheReadTokens + cacheWriteTokens,
    completion_tokens: outputTokens,
    total_tokens: totalTokens
  };
}

function buildHttpError(status, bodyText, headers) {
  let msg = bodyText || `HTTP ${status}`;
  try {
    const parsed = JSON.parse(bodyText);
    msg = parsed?.error?.message || msg;
  } catch {}
  const err = new Error(msg);
  err.status = status;
  err.headers = headers;
  return err;
}

function estimatePromptTokens(messages = []) {
  return messages.reduce((acc, m) => acc + Math.ceil((String(m?.content || '').length) / 4), 0);
}

export class AnthropicAdapter {
  constructor({ apiKey = '', baseUrl = '', fetchImpl = null } = {}) {
    this.providerId = 'anthropic';
    this.apiKey = apiKey;
    this.baseURL = normalizeBaseUrl('anthropic', baseUrl || 'https://api.anthropic.com');
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  _headers() {
    return {
      'content-type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': ANTHROPIC_VERSION
    };
  }

  _endpoint() {
    return `${this.baseURL.replace(/\/+$/, '')}/v1/messages`;
  }

  async chatCompletion({
    model,
    messages,
    temperature = 0.7,
    maxTokens = 4096,
    signal = null
  }) {
    const { systemBlocks, messages: anthropicMessages } = splitSystemAndMessages(messages);
    const body = {
      model,
      max_tokens: Math.max(1, Number(maxTokens) || 4096),
      temperature: Number.isFinite(Number(temperature)) ? Math.max(0, Math.min(1, Number(temperature))) : 0.7,
      messages: anthropicMessages,
      ...(systemBlocks ? { system: systemBlocks } : {})
    };

    const res = await this.fetchImpl(this._endpoint(), {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
      ...(signal ? { signal } : {})
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw buildHttpError(res.status, errText, res.headers);
    }

    const data = await res.json();
    const text = Array.isArray(data?.content)
      ? data.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
      : '';
    const usage = normalizeAnthropicUsage(data?.usage, estimatePromptTokens(messages), Math.ceil(text.length / 4));
    return { text, usage, headers: res.headers, finishReason: data?.stop_reason || 'stop' };
  }

  async jsonCompletion({
    model,
    messages,
    temperature = 0.2,
    maxTokens = 4096,
    signal = null
  }) {
    const jsonMessages = [
      ...messages,
      {
        role: 'user',
        content: 'Output ONLY a valid raw JSON object matching the required schema. Do not wrap in markdown fences or add any text outside the JSON.'
      }
    ];
    const result = await this.chatCompletion({
      model,
      messages: jsonMessages,
      temperature,
      maxTokens,
      signal
    });
    const parsed = extractJsonFromText(result.text);
    return {
      data: parsed,
      usage: result.usage,
      headers: result.headers
    };
  }

  async streamChatCompletion({
    model,
    messages,
    temperature = 0.7,
    maxTokens = 4096,
    signal = null,
    onChunk = () => {}
  }) {
    const { systemBlocks, messages: anthropicMessages } = splitSystemAndMessages(messages);
    const body = {
      model,
      max_tokens: Math.max(1, Number(maxTokens) || 4096),
      temperature: Number.isFinite(Number(temperature)) ? Math.max(0, Math.min(1, Number(temperature))) : 0.7,
      messages: anthropicMessages,
      stream: true,
      ...(systemBlocks ? { system: systemBlocks } : {})
    };

    const res = await this.fetchImpl(this._endpoint(), {
      method: 'POST',
      headers: this._headers(),
      body: JSON.stringify(body),
      ...(signal ? { signal } : {})
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw buildHttpError(res.status, errText, res.headers);
    }

    const reader = res.body?.getReader?.();
    if (!reader) {
      // Fallback if mock response lacks readable stream
      const text = await res.text();
      const parsed = JSON.parse(text);
      const out = Array.isArray(parsed?.content)
        ? parsed.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
        : '';
      if (out) onChunk(out);
      const usage = normalizeAnthropicUsage(parsed?.usage, estimatePromptTokens(messages), Math.ceil(out.length / 4));
      return { text: out, usage, headers: res.headers, finishReason: parsed?.stop_reason || 'stop' };
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let fullText = '';
    let finishReason = 'stop';
    const rawUsage = {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0
    };
    let sawUsage = false;

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') return;
      let evt;
      try {
        evt = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (evt.type === 'message_start' && evt.message?.usage) {
        sawUsage = true;
        rawUsage.input_tokens = Number(evt.message.usage.input_tokens) || 0;
        rawUsage.cache_read_input_tokens = Number(evt.message.usage.cache_read_input_tokens) || 0;
        rawUsage.cache_creation_input_tokens = Number(evt.message.usage.cache_creation_input_tokens) || 0;
      } else if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta' && evt.delta.text) {
        fullText += evt.delta.text;
        onChunk(evt.delta.text);
      } else if (evt.type === 'message_delta') {
        if (evt.delta?.stop_reason) {
          finishReason = evt.delta.stop_reason;
        }
        if (evt.usage) {
          sawUsage = true;
          if (evt.usage.output_tokens !== undefined) {
            rawUsage.output_tokens = Number(evt.usage.output_tokens) || rawUsage.output_tokens;
          }
          if (evt.usage.input_tokens !== undefined) {
            rawUsage.input_tokens = Number(evt.usage.input_tokens) || rawUsage.input_tokens;
          }
        }
      } else if (evt.type === 'error') {
        const msg = evt.error?.message || 'Anthropic stream error';
        throw new Error(msg);
      }
    };

    try {
      while (true) {
        if (signal?.aborted) {
          const abortErr = new Error('Request aborted');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          processLine(line);
        }
      }
      if (buffer.trim()) {
        processLine(buffer);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }

    const usage = normalizeAnthropicUsage(
      sawUsage ? rawUsage : null,
      estimatePromptTokens(messages),
      Math.ceil(fullText.length / 4)
    );
    return { text: fullText, usage, headers: res.headers, finishReason };
  }
}
