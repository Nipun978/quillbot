import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { ensureProjectDirectories, saveConfig } from '../src/config/configManager.js';
import { ConversationManager } from '../src/workflows/conversationMgr.js';
import { QuotaManager } from '../src/llm/quotaManager.js';
import { createIdeServer } from '../src/server/server.js';

function createMockClients(cwd, config) {
  const groqClient = {
    activeSignal: null,
    onRetryWait: null,
    onQuotaUpdate: null,
    quotaManager: new QuotaManager(config, cwd),
    updateConfig: () => {},
    resolveModel: (m) => (m === 'small' ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b'),
    async chatCompletion({ workflow = '', messages = [] }) {
      const wf = String(workflow || '').toLowerCase();
      const userPrompt = String(messages.at(-1)?.content || '').toLowerCase();
      if (wf.includes('improvise') || userPrompt.includes('search query')) {
        return 'Elena Vance harbor ambush';
      }
      if (wf.includes('clarif') || wf.includes('questions') || userPrompt.includes('clarification')) {
        return 'NONE';
      }
      if (wf.includes('condens') || wf.includes('summary')) {
        return 'Elena investigates the foggy pier at midnight and uncovers a coded ledger.';
      }
      if (wf.includes('header') || wf.includes('foundation')) {
        return [
          '# Chapter 2: Harbor Ledger',
          '',
          '## Chapter Summary',
          'Elena searches the Pier Nine cannery and secures the coded manifest.',
          '',
          '## Chapter Instructions',
          'Maintain tense close third-person noir pacing.'
        ].join('\n');
      }
      if (wf.includes('plan') || userPrompt.includes('beat')) {
        return [
          '### Beat 1: Fog at Pier Nine',
          '- **Characters:** Elena Vance, Dockmaster',
          '- **Setting:** Pier Nine warehouse, midnight',
          '- **Plot:** Elena inspects the locked crate and spots a bloodstained shipping manifest.',
          '- **Emotional Arc:** Rising dread as footsteps echo outside.'
        ].join('\n');
      }
      return 'Elena stepped onto the slick planks of Pier Nine, lantern raised against the harbor fog.';
    },
    async streamChatCompletion({ workflow = '', messages = [], onChunk = () => {} }) {
      const promptText = messages.map((m) => m.content || '').join('\n').toLowerCase();
      let text;
      if (workflow.includes('plan') || promptText.includes('beat 1') || promptText.includes('plot beat')) {
        text = [
          '### Beat 1: Fog at Pier Nine',
          '- **Characters:** Elena Vance',
          '- **Setting:** Pier Nine',
          '- **Summary:** Elena inspects the locked crate in heavy fog and uncovers the ledger.',
          '- **Tone:** Tense noir'
        ].join('\n');
      } else if (workflow.includes('write') || workflow.includes('prose') || promptText.includes('write the prose')) {
        text = 'Elena knelt beside the weathered timber crate, scraping frost from its brass latch as the foghorn groaned across Pier Nine.';
      } else {
        text = 'Elena Vance is the lead detective investigating the Pier Nine smuggling ring (story-bible/characters.md).';
      }
      onChunk(text.slice(0, 20));
      onChunk(text.slice(20));
      return text;
    },
    async jsonCompletion({ workflow = '' }) {
      if (workflow.toLowerCase().includes('critic')) {
        return {
          passed: true,
          planFollowed: true,
          authorVisionMet: true,
          instructionsFollowed: true,
          grammarCorrect: true,
          severity: 'none',
          issues: []
        };
      }
      return {
        passed: true,
        needsClarification: false,
        questions: [],
        styleGuide: 'Crisp close-third noir prose.',
        summary: 'Elena searches Pier Nine and discovers the ledger.'
      };
    }
  };

  const embedder = {
    updateConfig: () => {},
    async checkConnection() {
      return { ok: true, dimensions: 4 };
    },
    async embed() {
      return [0.1, 0.2, 0.3, 0.4];
    },
    async embedQuery() {
      return [0.1, 0.2, 0.3, 0.4];
    },
    async embedBatch(texts) {
      return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
    }
  };

  const vectorStore = {
    db: { mock: true },
    table: {
      countRows: async () => 3
    },
    async init() {},
    async deleteBySourcePath() {},
    async upsertChunks() {},
    async search() {
      return [
        {
          id: 'chunk-1',
          sourcePath: 'story-bible/characters.md',
          authorityTier: 1,
          chunkType: 'lore',
          text: 'Elena Vance is the lead detective assigned to Pier Nine.',
          _distance: 0.1
        }
      ];
    },
    async keywordSearch() {
      return [
        {
          id: 'chunk-1',
          sourcePath: 'story-bible/characters.md',
          authorityTier: 1,
          chunkType: 'lore',
          text: 'Elena Vance is the lead detective assigned to Pier Nine.',
          bm25Score: 1.5
        }
      ];
    }
  };

  const reranker = {
    async rerank(_query, candidates) {
      return candidates;
    }
  };

  return { groqClient, embedder, vectorStore, reranker };
}

test('Express REST API & WebSocket interactive workflows run end-to-end on 127.0.0.1:0', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-server-test-'));
  const config = {
    projectTitle: 'Harbor Noir',
    writingStyle: 'Close third-person noir',
    enhancedWritingStyle: 'Crisp noir sentences.',
    groqApiKey: 'gsk_supersecretkey9999',
    apiTier: 'paid',
    cooldownSeconds: 0,
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    ollama: { baseUrl: 'http://localhost:11434', embeddingModel: 'qwen3-embedding:0.6b', embeddingDimensions: 4 },
    generation: {
      defaultReasoningEffort: 'medium',
      defaultPlanningCreativity: 'balanced',
      planningCreativity: 'balanced',
      temperaturePlan: 0.1,
      temperatureWrite: 0.3,
      temperatureSummaries: 0.1,
      enableContinuityCritic: true
    }
  };

  await ensureProjectDirectories(cwd, config);
  await saveConfig(config, cwd);
  await fs.writeFile(
    path.join(cwd, 'story-bible', 'characters.md'),
    '# Characters\n\n- **Elena Vance**: Lead detective.\n',
    'utf8'
  );
  await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
  await fs.writeFile(
    path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
    '# Chapter 1: Pier Nine\n\n<!-- BEAT 1 -->\nElena stepped into the mist.\n',
    'utf8'
  );

  const { groqClient, embedder, vectorStore, reranker } = createMockClients(cwd, config);
  const conversationMgr = new ConversationManager({ cwd, groqClient, config });
  await conversationMgr.init();

  const ide = createIdeServer({
    cwd,
    config,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    ollamaStatus: { ok: true, dimensions: 4 },
    runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] })
  });

  await new Promise((resolve) => ide.server.listen(0, '127.0.0.1', resolve));
  const addr = ide.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  const wsEvents = [];

  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  ws.on('message', (raw) => {
    try {
      wsEvents.push(JSON.parse(raw.toString('utf8')));
    } catch {}
  });

  try {
    // 0. Static built frontend serves index.html cleanly
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.match(rootHtml, /<!doctype html>/i);
    assert.match(rootHtml, /<div id="root"><\/div>/i);

    // 1. Bootstrap returns masked config (never plaintext key)
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.initialized, true);
    assert.equal(boot.hasStoryBible, true);
    assert.equal('groqApiKey' in boot.config, false);
    assert.equal(boot.config.hasGroqApiKey, true);

    const keyRes = await fetch(`${baseUrl}/api/config/api-key`);
    assert.equal(keyRes.status, 200);
    const keyJson = await keyRes.json();
    assert.equal(keyJson.groqApiKey, 'gsk_supersecretkey9999');

    // 2. Workspace CRUD + Traversal Protection + Backup + Folder Delete
    const postRes = await fetch(`${baseUrl}/api/file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'story-bible/locations.md', type: 'file', content: '# Locations\n\nPier Nine\n' })
    });
    assert.equal(postRes.status, 201);

    const putRes = await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'story-bible/locations.md', content: '# Locations\n\nPier Nine & Harbor\n', sync: false })
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.ok(putData.backupPath && putData.backupPath.startsWith('.quillbot/backups/'));

    // Folder creation & deletion with backup
    await fetch(`${baseUrl}/api/file`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'story-bible/temp-folder/draft.md', type: 'file', content: 'Temp draft' })
    });
    const delDirRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('story-bible/temp-folder')}`, {
      method: 'DELETE'
    });
    assert.equal(delDirRes.status, 200);
    const delDirJson = await delDirRes.json();
    assert.equal(delDirJson.deletedPath, 'story-bible/temp-folder');
    assert.ok(delDirJson.backupPath && delDirJson.backupPath.startsWith('.quillbot/backups/'));

    const travRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('../secret.txt')}`);
    assert.equal(travRes.status, 403);

    const protectedWrite = await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '.quillbot/config.json', content: '{}' })
    });
    assert.equal(protectedWrite.status, 403);

    // 3. Export endpoint
    const exportRes = await fetch(`${baseUrl}/api/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ arg: 'all' })
    });
    assert.equal(exportRes.status, 200);
    const exportBody = await exportRes.json();
    assert.equal(exportBody.chaptersExported, 1);
    assert.match(exportBody.content, /Elena stepped into the mist/);

    // 4. Sessions API (/new, /archive, /load)
    ws.send(JSON.stringify({ event: 'chat:send', data: { text: '/bible Who is Elena?' } }));
    const bibleEnded = await waitForEvent(wsEvents, (m) => m.event === 'workflow:ended');
    assert.ok(bibleEnded);
    assert.ok(wsEvents.some((m) => m.event === 'stream:delta' || m.event === 'stream:end'));

    const archiveRes = await fetch(`${baseUrl}/api/sessions/archive`, { method: 'POST' });
    assert.equal(archiveRes.status, 200);
    const archivedData = await archiveRes.json();
    assert.equal(archivedData.archivedOk, true);
    assert.ok(archivedData.archived.length >= 1);

    const loadRes = await fetch(`${baseUrl}/api/sessions/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: archivedData.archived[0].filename })
    });
    assert.equal(loadRes.status, 200);
    const loadedData = await loadRes.json();
    assert.ok(loadedData.current.turns.length >= 2);

    // 5. Interactive /plan 2 workflow driven completely over WebSocket
    const startIdx = wsEvents.length;
    ws.send(JSON.stringify({ event: 'workflow:start', data: { command: '/plan', arg: '2' } }));
    await driveInteractiveWorkflow(ws, wsEvents, startIdx, ({ event, data }) => {
      if (event === 'document:editRequest') {
        return { submitted: true, content: data.content || 'Proceed as described.' };
      }
      if (event === 'review:request') {
        return { action: 'accept', content: data.draftContent };
      }
      if (event === 'prompt:request' && data.kind === 'select') {
        if (String(data.message || '').toLowerCase().includes('creativity')) {
          return { value: data.defaultValue || 'balanced' };
        }
        const finishChoice = (data.choices || []).find((c) => c.value === 'finish');
        if (finishChoice) return { value: 'finish' };
        const planNext = (data.choices || []).find((c) => String(c.value).includes('plan') || String(c.value).includes('next'));
        return { value: (planNext || data.choices?.[0])?.value };
      }
      if (event === 'prompt:request' && data.kind === 'text') {
        return { value: 'Elena confronts the informant inside the cannery.' };
      }
      return {};
    });

    let planText;
    try {
      planText = await fs.readFile(path.join(cwd, 'project', 'chapter-02', 'plan.md'), 'utf8');
    } catch (err) {
      throw new Error(`${err.message}\nWS trace: ${JSON.stringify(wsEvents.slice(startIdx), null, 2)}`);
    }
    assert.match(planText, /Beat 1/);

    // 6. Interactive /write 2 workflow driven completely over WebSocket
    const writeStartIdx = wsEvents.length;
    ws.send(JSON.stringify({ event: 'workflow:start', data: { command: '/write', arg: '2' } }));
    await driveInteractiveWorkflow(ws, wsEvents, writeStartIdx, ({ event, data }) => {
      if (event === 'document:editRequest') {
        return { submitted: true, content: data.content || '' };
      }
      if (event === 'review:request') {
        return { action: 'accept', content: data.draftContent };
      }
      if (event === 'prompt:request' && data.kind === 'select') {
        const stopOrFinish = (data.choices || []).find((c) => c.value === 'finish' || c.value === 'stop');
        const nextBeat = (data.choices || []).find((c) => c.value === 'next' || c.value === 'write_next');
        return { value: (nextBeat || stopOrFinish || data.choices?.[0])?.value };
      }
      if (event === 'prompt:request' && data.kind === 'text') {
        return { value: 'Proceed cleanly.' };
      }
      return {};
    });

    const ch2Text = await fs.readFile(path.join(cwd, 'project', 'chapter-02', 'chapter.md'), 'utf8');
    assert.match(ch2Text, /BEAT 1/);

    // 6b. Starting a new conversation terminates any suspended active workflow cleanly
    const abortStartIdx = wsEvents.length;
    ws.send(JSON.stringify({ event: 'workflow:start', data: { command: '/write', arg: '2' } }));
    await waitForEvent(
      wsEvents,
      (m) => m.event === 'prompt:request' || m.event === 'review:request' || m.event === 'document:editRequest',
      8000,
      abortStartIdx
    );

    const newSessWhileActiveRes = await fetch(`${baseUrl}/api/sessions/new`, { method: 'POST' });
    assert.equal(newSessWhileActiveRes.status, 200);

    const hiStartIdx = wsEvents.length;
    ws.send(JSON.stringify({ event: 'chat:send', data: { text: 'hi' } }));
    const hiEnded = await waitForEvent(wsEvents, (m) => m.event === 'workflow:ended', 8000, hiStartIdx);
    assert.ok(hiEnded);
    const conflictErr = wsEvents.slice(hiStartIdx).find((m) => m.event === 'workflow:error');
    assert.equal(conflictErr, undefined);

    // 7. Unknown /api/* route returns structured JSON 404
    const missingApi = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missingApi.status, 404);
    const missingJson = await missingApi.json();
    assert.match(missingJson.error, /API route not found/);
  } finally {
    ws.close();
    await ide.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

async function waitForEvent(events, predicate, timeoutMs = 8000, fromIndex = 0) {
  const deadline = Date.now() + timeoutMs;
  let cursor = fromIndex;
  while (Date.now() < deadline) {
    while (cursor < events.length) {
      const evt = events[cursor++];
      if (predicate(evt)) return evt;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for WebSocket event');
}

async function driveInteractiveWorkflow(ws, events, startIndex, decideResponse, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let cursor = startIndex;
  while (Date.now() < deadline) {
    while (cursor < events.length) {
      const msg = events[cursor++];
      if (msg.event === 'workflow:ended') {
        return msg;
      }
      if (msg.event === 'workflow:error') {
        throw new Error(`Workflow errored: ${msg.data?.error}`);
      }
      if (
        msg.event === 'prompt:request' ||
        msg.event === 'review:request' ||
        msg.event === 'document:editRequest'
      ) {
        const payload = decideResponse(msg);
        ws.send(
          JSON.stringify({
            event: 'prompt:respond',
            data: { requestId: msg.data.requestId, payload }
          })
        );
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for interactive workflow to finish');
}
