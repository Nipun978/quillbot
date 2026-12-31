import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { LlmClient } from '../src/llm/llmClient.js';
import { PricingCatalog, parseModelsDevCatalog, parseOpenRouterCatalog } from '../src/llm/pricingCatalog.js';
import { UsageLedger } from '../src/llm/usageLedger.js';
import { normalizeBaseUrl, parseModelRef, resolveTokenLimitParam, supportsReasoningEffortParam } from '../src/llm/providers.js';
import { resolveProviderApiKey, maskSecret, saveGlobalKeysFile, loadGlobalKeysFileSync } from '../src/config/keyVault.js';
import { AnthropicAdapter } from '../src/llm/adapters/anthropicAdapter.js';

async function startMockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('providers.js normalizes baseUrls, parses model refs, and detects reasoning token param', () => {
  assert.equal(normalizeBaseUrl('groq', 'http://127.0.0.1:9999'), 'http://127.0.0.1:9999/openai/v1');
  assert.equal(normalizeBaseUrl('groq', 'http://127.0.0.1:9999/openai/v1'), 'http://127.0.0.1:9999/openai/v1');
  assert.equal(normalizeBaseUrl('anthropic', 'https://api.anthropic.com/v1/messages'), 'https://api.anthropic.com');
  assert.equal(normalizeBaseUrl('ollama', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1');

  assert.deepEqual(parseModelRef('anthropic:claude-sonnet-4-20250514', 'groq'), {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514'
  });
  assert.deepEqual(parseModelRef('openai/gpt-oss-120b', 'groq'), {
    provider: 'groq',
    model: 'openai/gpt-oss-120b'
  });

  assert.equal(resolveTokenLimitParam('openai', 'o3-mini'), 'max_completion_tokens');
  assert.equal(resolveTokenLimitParam('openai', 'gpt-5'), 'max_completion_tokens');
  assert.equal(resolveTokenLimitParam('openai', 'gpt-4o'), 'max_tokens');
  assert.equal(supportsReasoningEffortParam('anthropic', 'claude-sonnet-4-20250514'), false);
  assert.equal(supportsReasoningEffortParam('groq', 'openai/gpt-oss-120b'), true);
});

test('PricingCatalog parses models.dev & OpenRouter, handles overrides, exact cost, and unknown models', () => {
  const devParsed = parseModelsDevCatalog({
    google: {
      models: {
        'gemini-2.5-flash': {
          name: 'Gemini 2.5 Flash',
          cost: { input: 0.3, output: 2.5, cache_read: 0.075 },
          limit: { context: 1048576 },
          reasoning: true
        }
      }
    }
  });
  assert.equal(devParsed['gemini:gemini-2.5-flash'].input, 0.3);
  assert.equal(devParsed['gemini:gemini-2.5-flash'].cachedInput, 0.075);

  const orParsed = parseOpenRouterCatalog({
    data: [{
      id: 'openai/gpt-4.1',
      name: 'GPT-4.1',
      context_length: 1047576,
      pricing: { prompt: '0.000002', completion: '0.000008' }
    }]
  });
  assert.equal(orParsed['openrouter:openai/gpt-4.1'].input, 2);
  assert.equal(orParsed['openrouter:openai/gpt-4.1'].output, 8);

  const catalog = new PricingCatalog({ cachePath: path.join(os.tmpdir(), `nonexistent-${Date.now()}.json`) });

  // OpenRouter exact usage.cost always wins
  const exact = catalog.calculateRequestCost({
    providerId: 'openrouter',
    modelId: 'openai/gpt-4.1',
    usage: { cost: 0.01234, promptTokens: 100, completionTokens: 100 }
  });
  assert.equal(exact.source, 'provider-exact');
  assert.equal(exact.costUsd, 0.01234);

  // Manual override beats bundled/live catalog
  const override = catalog.calculateRequestCost({
    providerId: 'openai',
    modelId: 'gpt-4o',
    usage: { promptTokens: 1_000_000, completionTokens: 0 },
    config: { customPricing: { 'openai:gpt-4o': { input: 9.99, output: 19.99 } } }
  });
  assert.equal(override.source, 'manual-override');
  assert.equal(override.costUsd, 9.99);

  // Anthropic exclusive cache accounting
  const anth = catalog.calculateRequestCost({
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-20250514',
    usage: {
      promptTokens: 1000, // uncached only
      cachedInputTokens: 10000,
      cacheWriteTokens: 0,
      completionTokens: 1000,
      inputTokensExcludeCache: true
    }
  });
  // (1000 * 3 + 10000 * 0.30 + 1000 * 15) / 1M = (3000 + 3000 + 15000)/1M = 0.021
  assert.equal(anth.costUsd, 0.021);

  // Local models are $0
  const local = catalog.calculateRequestCost({
    providerId: 'ollama',
    modelId: 'llama3.2',
    usage: { promptTokens: 5000, completionTokens: 1000 }
  });
  assert.equal(local.costUsd, 0);
  assert.equal(local.source, 'local-free');

  // Unknown model returns unknown: true (not fake $0)
  const unk = catalog.calculateRequestCost({
    providerId: 'custom',
    modelId: 'mystery-model-xyz',
    usage: { promptTokens: 500, completionTokens: 500 }
  });
  assert.equal(unk.unknown, true);
  assert.equal(unk.costUsd, null);
});

test('keyVault respects precedence, clearedProviders env blocking, and short-key masking', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-vault-'));
  const keysFile = path.join(tmpDir, 'keys.json');
  const prevEnv = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-env-secret-12345';

  try {
    assert.equal(maskSecret('short'), '••••••••');
    assert.equal(maskSecret('sk-1234567890abcdef'), 'sk-1••••••••••••cdef');

    await saveGlobalKeysFile({ keys: { openai: 'sk-global-key-999' }, clearedProviders: [] }, keysFile);
    const loaded = loadGlobalKeysFileSync(keysFile);

    assert.equal(resolveProviderApiKey('openai', {}, { globalKeysData: loaded }).apiKey, 'sk-global-key-999');
    assert.equal(resolveProviderApiKey('openai', { providerKeys: { openai: 'sk-proj' } }, { globalKeysData: loaded }).apiKey, 'sk-proj');
    assert.equal(resolveProviderApiKey('openai', { _vaultKeys: { openai: 'sk-vault' } }, { globalKeysData: loaded }).apiKey, 'sk-vault');

    // Cleared provider blocks env fallback
    const clearedRes = resolveProviderApiKey('openai', { clearedProviders: ['openai'] }, { globalKeysData: { keys: {}, clearedProviders: ['openai'] } });
    assert.equal(clearedRes.apiKey, '');
    assert.equal(clearedRes.source, 'none');

    // Short / placeholder env vars are ignored instead of showing as configured
    const prevAnth = process.env.ANTHROPIC_API_KEY;
    const prevGem = process.env.GEMINI_API_KEY;
    process.env.ANTHROPIC_API_KEY = '123456789';
    process.env.GEMINI_API_KEY = 'your_api_key';
    try {
      const anthRes = resolveProviderApiKey('anthropic', {}, { globalKeysData: { keys: {}, clearedProviders: [] } });
      assert.equal(anthRes.apiKey, '');
      assert.equal(anthRes.source, 'none');
      const gemRes = resolveProviderApiKey('gemini', {}, { globalKeysData: { keys: {}, clearedProviders: [] } });
      assert.equal(gemRes.apiKey, '');
      assert.equal(gemRes.source, 'none');
    } finally {
      if (prevAnth === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnth;
      if (prevGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGem;
    }
  } finally {
    if (prevEnv === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevEnv;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AnthropicAdapter handles native system cache_control, SSE streaming, and exclusive usage', async () => {
  let capturedBody = null;
  const mock = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      capturedBody = JSON.parse(raw);
      if (capturedBody.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Claude!' } })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } })}\n\n`);
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          content: [{ type: 'text', text: '{"ok":true}' }],
          usage: { input_tokens: 50, cache_read_input_tokens: 200, output_tokens: 10 },
          stop_reason: 'end_turn'
        }));
      }
    });
  });

  try {
    const adapter = new AnthropicAdapter({ apiKey: 'sk-ant-test', baseUrl: mock.url });
    const chunks = [];
    const streamed = await adapter.streamChatCompletion({
      model: 'claude-sonnet-4-20250514',
      messages: [
        { role: 'system', content: 'You are a novelist.' },
        { role: 'user', content: 'Write a line.' }
      ],
      onChunk: (d) => chunks.push(d)
    });

    assert.equal(capturedBody.system[0].cache_control.type, 'ephemeral');
    assert.equal(streamed.text, 'Hello Claude!');
    assert.deepEqual(chunks, ['Hello ', 'Claude!']);
    assert.equal(streamed.usage.promptTokens, 100);
    assert.equal(streamed.usage.cachedInputTokens, 500);
    assert.equal(streamed.usage.completionTokens, 12);
    assert.equal(streamed.usage.inputTokensExcludeCache, true);

    const jsonRes = await adapter.jsonCompletion({
      model: 'claude-sonnet-4-20250514',
      messages: [{ role: 'user', content: 'return json' }]
    });
    assert.deepEqual(jsonRes.data, { ok: true });
  } finally {
    await mock.close();
  }
});

test('LlmClient honors per-call onRetryWait on 429, records UsageLedger costs, and keeps fallback OFF by default', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-llm-'));
  let hits = 0;
  const mock = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      hits += 1;
      const body = JSON.parse(raw);
      if (hits === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '0' });
        res.end(JSON.stringify({ error: { message: 'rate_limit_exceeded: try again in 0.01s' } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Draft ok' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }
        }));
      }
    });
  });

  try {
    const ledger = new UsageLedger(tmpDir);
    const catalog = new PricingCatalog({ cachePath: path.join(tmpDir, 'cache.json') });
    const client = new LlmClient({
      tierSimulation: 'off',
      retryBaseDelayMs: 1,
      providers: {
        openai: { baseUrl: `${mock.url}/v1` },
        custom: { baseUrl: `${mock.url}/v1` }
      },
      providerKeys: { openai: 'sk-test-key' },
      modelSlots: {
        large: { provider: 'openai', model: 'gpt-4o-mini' },
        small: { provider: 'openai', model: 'gpt-4o-mini' }
      },
      fallbackModel: { enabled: false, provider: 'custom', model: 'backup' },
      budget: { warningThresholdUsd: 0.0001, warningScope: 'session' }
    }, tmpDir, null, { usageLedger: ledger, pricingCatalog: catalog });

    let retryCalled = 0;
    const text = await client.streamChatCompletion({
      model: 'large',
      messages: [{ role: 'user', content: 'hi' }],
      workflow: 'WRITE_BEAT',
      onRetryWait: async (_t, _m, _r, _a, _s, reason) => {
        if (reason === 'rate_limit_429') retryCalled += 1;
      }
    });

    assert.equal(text, 'Draft ok');
    assert.equal(retryCalled, 1, 'per-call onRetryWait must fire during _executeWithRetry 429 backoff');

    const summary = await ledger.getSummary(client.config, tmpDir);
    assert.equal(summary.session.requests, 1);
    assert.equal(summary.session.totalTokens, 1500);
    // gpt-4o-mini: (1000 * 0.15 + 500 * 0.60) / 1M = 0.00045
    assert.equal(summary.session.costUsd, 0.00045);
    assert.equal(summary.byWorkflow.WRITE_BEAT.requests, 1);
    assert.ok(summary.budgetWarning, 'soft budget warning should trigger');
  } finally {
    await mock.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
