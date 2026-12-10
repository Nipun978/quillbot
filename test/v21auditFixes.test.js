import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { updateFileHash, loadState } from '../src/config/stateManager.js';
import { saveConfig, validateAndSaveConfigUpdate, ensureProjectDirectories } from '../src/config/configManager.js';
import {
  saveCondensedBeatPlan,
  pruneCondensedBeatsNotIn,
  loadWritingContinuityContext
} from '../src/config/condensedManager.js';
import { parseBeatsFromPlan, updateBeatInPlan } from '../src/parsers/planParser.js';
import { cleanChapterProse } from '../src/workflows/exportManuscript.js';
import { handleBibleCreate, handleBibleEdit } from '../src/workflows/chatBible.js';
import { GroqClient } from '../src/llm/groqClient.js';
import { CrossEncoderReranker } from '../src/rag/reranker.js';
import { ConversationManager } from '../src/workflows/conversationMgr.js';
import { QuotaManager } from '../src/llm/quotaManager.js';
import { createIdeServer } from '../src/server/server.js';

test('stateManager updateFileHash serializes concurrent updates without losing entries', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-statelock-'));
  try {
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        updateFileHash(`story-bible/file-${idx}.md`, `hash-${idx}`, cwd)
      )
    );
    const state = await loadState(cwd);
    assert.equal(Object.keys(state.fileHashes).length, 12);
    for (let i = 0; i < 12; i++) {
      assert.equal(state.fileHashes[`story-bible/file-${i}.md`], `hash-${i}`);
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('planParser parses flexible beat headings and Unicode/contraction dialogue tags cleanly', () => {
  const plan = `# Chapter 2: Obsidian Tide

## Chapter Summary
A storm hits the wharf.

## Beats

## Beat 1 - Confrontation at Pier 9
- **Characters:** Renée Morales, Jean-Luc
- **Setting:** Pier Nine
- **Beat Outline:**
  1. Renée Morales to Jean-Luc (quietly): "Don't look back—it's already too late!"
  2. Jean-Luc to Dr. O'Connor: “We've lost the ledger.”
- **Beat Instructions:** Keep tension taut.
`;

  const beats = parseBeatsFromPlan(plan);
  assert.equal(beats.length, 1);
  assert.equal(beats[0].num, 1);
  assert.equal(beats[0].title, 'Confrontation at Pier 9');
  assert.equal(beats[0].dialogueTags.length, 2);
  assert.equal(beats[0].dialogueTags[0].speaker, 'Renée Morales');
  assert.equal(beats[0].dialogueTags[0].line, "Don't look back—it's already too late!");
  assert.equal(beats[0].dialogueTags[1].listener, "Dr. O'Connor");

  const updated = updateBeatInPlan(
    plan,
    2,
    '### Beat 2: Aftermath\n- **Characters:** Renée\n- **Beat Outline:** Escape.'
  );
  assert.equal(parseBeatsFromPlan(updated).length, 2);
});

test('cleanChapterProse strips leading # Chapter heading without stripping scene subheadings', () => {
  const raw = `# Chapter 1: Harbor Noir

<!-- BEAT 1 -->
## Dockside
Rain drummed on iron.

<!-- BEAT 2 -->
Footsteps echoed down the pier.`;

  const cleaned = cleanChapterProse(raw, { useSceneBreaks: true });
  assert.equal(cleaned.startsWith('# Chapter 1'), false);
  assert.match(cleaned, /^## Dockside/);
  assert.match(cleaned, /\n\* \* \*\n/);
});

test('condensedManager pruneCondensedBeatsNotIn removes deleted beats and detects sparse finale beat', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-prune-'));
  try {
    await saveCondensedBeatPlan({
      chapterNum: 1,
      beatNum: 1,
      beatTitle: 'Opening',
      planText: 'Opening beat.',
      cwd
    });
    await saveCondensedBeatPlan({
      chapterNum: 1,
      beatNum: 3,
      beatTitle: 'Climax',
      planText: 'Finale beat.',
      cwd
    });

    // With non-contiguous beats [1, 3], beat 3 is finale while beat 2 was removed
    const sparseCtx = await loadWritingContinuityContext({
      chapterNum: 1,
      activeBeatNum: 3,
      beatsList: [{ num: 1 }, { num: 3 }],
      cwd
    });
    assert.equal(sparseCtx.isFinaleBeat, true);

    await pruneCondensedBeatsNotIn(1, [1], cwd);
    const condensedFile = path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md');
    const content = await fs.readFile(condensedFile, 'utf8');
    assert.match(content, /### Beat 1: Opening/);
    assert.equal(/### Beat 3\b/.test(content), false);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('validateAndSaveConfigUpdate auto-resets default cooldown on tier upgrade to paid', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-tiercd-'));
  try {
    await saveConfig({ groqApiKey: 'gsk_existing_1234', apiTier: 'free', cooldownSeconds: 45 }, cwd);
    const res = await validateAndSaveConfigUpdate(cwd, {
      apiTier: 'paid',
      cooldownSeconds: 45
    });
    assert.equal(res.config.cooldownSeconds, 0);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('GroqClient streamChatCompletion strips cross-chunk <think> blocks and respects AbortSignal', async () => {
  const client = new GroqClient({
    groqApiKey: 'gsk_test_1234',
    apiTier: 'paid',
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' }
  });

  client.client = {
    chat: {
      completions: {
        create: () => ({
          withResponse: async () => ({
            response: { headers: {} },
            data: (async function* () {
              yield { choices: [{ delta: { content: '<thi' }, finish_reason: null }] };
              yield { choices: [{ delta: { content: 'nk>secret reasoning</thi' }, finish_reason: null }] };
              yield { choices: [{ delta: { content: 'nk>Visible prose here.' }, finish_reason: 'stop' }] };
            })()
          })
        })
      }
    }
  };

  let streamed = '';
  const result = await client.streamChatCompletion({
    model: 'large',
    messages: [{ role: 'user', content: 'hi' }],
    onChunk: (d) => { streamed += d; }
  });
  assert.equal(streamed, 'Visible prose here.');
  assert.equal(result, 'Visible prose here.');

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => client.chatCompletion({
      model: 'small',
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal
    }),
    (err) => err.name === 'AbortError'
  );
});

test('CrossEncoderReranker clears loadingPromise after transient load failure', async () => {
  const reranker = new CrossEncoderReranker({});
  let attempts = 0;
  reranker._createPipeline = async () => {
    attempts++;
    if (attempts === 1) {
      throw new Error('Simulated download glitch');
    }
    return {
      tokenizer: async (q, d) => ({ queries: q, docs: d }),
      model: async ({ queries }) => ({ logits: { data: queries.map(() => 2.0) } })
    };
  };

  const first = await reranker.rerank({ queryText: 'elena', candidates: [{ text: 'doc 1' }] });
  assert.equal(first.length, 1);
  assert.equal(reranker.loadingPromise, null);
  const second = await reranker.rerank({ queryText: 'elena', candidates: [{ text: 'doc 1' }] });
  assert.equal(second.length, 1);
  assert.equal(attempts, 2);
});

test('chatBible blocks path traversal and skips backup when direct editor is cancelled', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-bibleguard-'));
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'hero.md'), '# Hero\n\nVance.\n', 'utf8');

    const warnings = [];
    let selectCount = 0;
    const mockUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      notify: (lvl, msg) => warnings.push({ lvl, msg }),
      emitMeta: () => {},
      select: async () => (++selectCount === 1 ? 'editor' : 'cancel'),
      editDocument: async () => ({ submitted: false, content: 'ignored' }),
      spinner: () => ({ start() { return this; }, succeed() {}, fail() {}, warn() {} }),
      printPreview: () => {}
    };

    const traversalRes = await handleBibleCreate({ arg: '../../escape.md', cwd, config: {}, ui: mockUi });
    assert.equal(traversalRes, '__back__');
    assert.ok(warnings.some((w) => w.lvl === 'error' && w.msg.includes('Invalid Story Bible')));
    await assert.rejects(() => fs.access(path.join(cwd, 'escape.md')));

    await handleBibleEdit({ arg: 'hero.md', cwd, config: {}, ui: mockUi });
    assert.equal(selectCount, 2);
    // Backup directory must NOT be created when editor was cancelled
    await assert.rejects(() => fs.access(path.join(cwd, '.quillbot', 'backups')));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('server security headers, quick status, folder vector cleanup, and WS reconnect replay', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-srvsec-'));
  const config = {
    projectTitle: 'Security Test',
    groqApiKey: 'gsk_test_9999',
    apiTier: 'paid',
    cooldownSeconds: 0,
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    ollama: { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 4 }
  };
  await ensureProjectDirectories(cwd, config);
  await saveConfig(config, cwd);

  let embedProbeCount = 0;
  let prefixDeleted = null;

  const embedder = {
    updateConfig: () => {},
    checkConnection: async () => {
      embedProbeCount++;
      return { ok: true, dimensions: 4 };
    }
  };
  const vectorStore = {
    db: { ok: true },
    table: { countRows: async () => 1 },
    updateConfig: () => {},
    deleteBySourcePath: async () => {},
    deleteBySourcePrefix: async (prefix) => { prefixDeleted = prefix; }
  };
  const groqClient = {
    quotaManager: new QuotaManager(config, cwd),
    updateConfig: () => {},
    resolveModel: () => 'openai/gpt-oss-20b'
  };
  const conversationMgr = new ConversationManager({ cwd, groqClient, config });
  await conversationMgr.init();

  const ide = createIdeServer({
    cwd,
    config,
    groqClient,
    vectorStore,
    embedder,
    reranker: { updateConfig: () => {}, rerank: async ({ candidates }) => candidates },
    conversationMgr,
    ollamaStatus: { ok: true, dimensions: 4 },
    runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] })
  });

  await new Promise((resolve) => ide.server.listen(0, '127.0.0.1', resolve));
  const addr = ide.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // Foreign Origin must be rejected on /api/*
    const crossOriginRes = await fetch(`${baseUrl}/api/config/api-key`, {
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.equal(crossOriginRes.status, 403);

    // Quick status avoids probing Ollama embed
    const quickRes = await fetch(`${baseUrl}/api/status?quick=1`);
    assert.equal(quickRes.status, 200);
    assert.equal(embedProbeCount, 0);

    // Deleting a folder cleans up prefixed vectors
    await fs.mkdir(path.join(cwd, 'story-bible', 'arc'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'arc', 'note.md'), 'Note', 'utf8');
    const delRes = await fetch(`${baseUrl}/api/file?path=story-bible/arc`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(prefixDeleted, 'story-bible/arc');

    // WS reconnect mid-workflow replays workflow:sync + pending prompt:request
    const ws1 = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    await new Promise((resolve, reject) => {
      ws1.on('open', resolve);
      ws1.on('error', reject);
    });

    const firstPromptPromise = new Promise((resolve) => {
      ws1.on('message', (raw) => {
        const m = JSON.parse(raw.toString('utf8'));
        if (m.event === 'prompt:request') resolve(m);
      });
    });

    ws1.send(JSON.stringify({ event: 'workflow:start', data: { command: '/plan' } }));
    const initialReq = await firstPromptPromise;

    // Simulate page reload opening a second WebSocket while prompt is still awaiting reply
    const ws2 = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
    const replayed = [];
    await new Promise((resolve) => {
      ws2.on('message', (raw) => {
        replayed.push(JSON.parse(raw.toString('utf8')));
        if (replayed.some((e) => e.event === 'workflow:sync') && replayed.some((e) => e.event === 'prompt:request')) {
          resolve();
        }
      });
    });

    const replayedReq = replayed.find((e) => e.event === 'prompt:request');
    assert.equal(replayedReq.data.requestId, initialReq.data.requestId);

    // Cancel workflow cleanly from reconnected socket
    ws2.send(JSON.stringify({ event: 'workflow:cancel', data: {} }));
    await new Promise((r) => setTimeout(r, 100));
    ws1.close();
    ws2.close();
  } finally {
    await ide.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('QuotaManager getModelSnapshot exposes usedTpm and lastRequestTokens after recordHeaders', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-qsnap-'));
  try {
    const qm = new QuotaManager({ apiTier: 'free' }, cwd);
    await qm.recordHeaders(
      'openai/gpt-oss-120b',
      {
        'x-ratelimit-limit-tokens': '8000',
        'x-ratelimit-remaining-tokens': '7420',
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '999'
      },
      { prompt_tokens: 400, completion_tokens: 180, total_tokens: 580 },
      cwd
    );
    const snap = qm.getModelSnapshot('openai/gpt-oss-120b');
    assert.equal(snap.usedTpm, 580);
    assert.equal(snap.remainingTpm, 7420);
    assert.equal(snap.limitTpm, 8000);
    assert.equal(snap.lastRequestTokens, 580);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
