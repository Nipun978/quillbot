import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { runInlineProseAssist, isChapterFilePath } from '../src/workflows/inlineAssist.js';
import { mergeBibleEntryIntoFile, handleBibleEdit } from '../src/workflows/chatBible.js';
import { runAutonomousAgent } from '../src/workflows/autonomousAgent.js';
import { createIdeServer } from '../src/server/server.js';
import { ensureProjectDirectories, saveConfig } from '../src/config/configManager.js';
import { QuotaManager } from '../src/llm/quotaManager.js';
import { ESCAPE_BACK } from '../src/ui/navPrompt.js';

function createMockUi(promptAnswers = [], reviewActions = []) {
  const prompts = [];
  const reviews = [];
  const plans = [];
  let pIdx = 0;
  let rIdx = 0;
  return {
    prompts,
    reviews,
    plans,
    isCli: false,
    isInteractive: true,
    signal: null,
    notify() {},
    emitMeta(evt, data) {
      if (evt === 'agent_plan') plans.push(data);
    },
    emitAgentPlan(data) {
      plans.push(data);
    },
    printPreview() {},
    spinner() {
      return { start() { return this; }, succeed() { return this; }, warn() { return this; }, fail() { return this; }, stop() { return this; }, text: '' };
    },
    async promptText(opts) {
      prompts.push(opts);
      if (pIdx < promptAnswers.length) return promptAnswers[pIdx++];
      return opts.defaultValue ?? '';
    },
    async reviewDraft(opts) {
      reviews.push(opts);
      if (rIdx < reviewActions.length) {
        const act = reviewActions[rIdx++];
        return { action: act.action, content: act.content ?? opts.draftContent, feedback: act.feedback };
      }
      return { action: 'accept', content: opts.draftContent };
    },
    async select({ choices = [] }) { return choices[0]?.value; },
    async confirm() { return false; },
    createCooldownHandler() { return async () => {}; },
    createStreamSink() { return { push() {}, end() {} }; }
  };
}

test('isChapterFilePath accepts only project/chapter-XX/chapter.(md|txt)', () => {
  assert.equal(isChapterFilePath('project/chapter-01/chapter.md'), true);
  assert.equal(isChapterFilePath('project/chapter-12/chapter.txt'), true);
  assert.equal(isChapterFilePath('project/chapter-01/plan.md'), false);
  assert.equal(isChapterFilePath('story-bible/characters.md'), false);
  assert.equal(isChapterFilePath('../project/chapter-01/chapter.md'), false);
});

test('runInlineProseAssist handles quick_write, rewrite, expand, Keep Working rounds, and rejects invalid paths', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-inline-assist-'));
  try {
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.quillbot'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'plan.md'),
      '# Chapter 1: Low Water\n\n## Beats\n\n### Beat 1: Lantern Shed\n- **Characters:** Mira, Harin\n- **Setting:** Pier Four\n- **Beat Outline:**\n1. Mira enters the tin shed.\n- **Author\'s Notes:** Quiet tension.\n',
      'utf8'
    );
    const chapterContent = '# Chapter 1: Low Water\n\n<!-- BEAT 1 -->\nMira stepped inside the tin shed and shut the latch quietly.\n\nHarin kept his eyes on the lantern flame.\n';
    await fs.writeFile(path.join(cwd, 'project', 'chapter-01', 'chapter.md'), chapterContent, 'utf8');

    const captured = [];
    const mockGroq = {
      async chatCompletion(req) {
        captured.push(req);
        if (req.workflow === 'INLINE_QUICK_WRITE') {
          return '```markdown\nRain ticked softly against the rusted tin‑roof while neither of them spoke.\n```';
        }
        if (req.workflow === 'INLINE_REWRITE') {
          return req.messages[1].content.includes('CURRENT WORKING DRAFT')
            ? 'Harin stared at the low flame, refusing to blink.'
            : 'Harin fixed his gaze on the lantern flame.';
        }
        return 'Harin kept his eyes locked on the wavering wick, soot darkening his knuckles as the kerosene hummed.';
      }
    };
    const mockEmbedder = { async embedQuery() { return [0.1, 0.2]; } };
    const mockVectorStore = {
      async hybridSearch() {
        return [{
          source_path: 'story-bible/characters.md',
          authority_tier: 1,
          text: 'Mira Sen is the port weighmaster.'
        }];
      }
    };
    const mockReranker = { async rerank({ candidates }) { return candidates; } };
    const config = {
      apiTier: 'free',
      writingStyle: 'Spare, tactile literary fiction.',
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
      generation: { temperatureWrite: 0.3 }
    };

    // Quick write at end of beat 1
    const qw = await runInlineProseAssist({
      mode: 'quick_write',
      chapterPath: 'project/chapter-01/chapter.md',
      fullContent: chapterContent,
      selectionStart: chapterContent.length,
      selectionEnd: chapterContent.length,
      instruction: 'Add one quiet rain line.',
      cwd,
      groqClient: mockGroq,
      vectorStore: mockVectorStore,
      embedder: mockEmbedder,
      reranker: mockReranker,
      config
    });
    assert.equal(qw.proposal, 'Rain ticked softly against the rusted tin-roof while neither of them spoke.');
    assert.deepEqual(qw.citedFiles, ['story-bible/characters.md']);
    assert.equal(qw.beatNum, 1);
    assert.equal(captured[0].model, 'large');
    assert.equal(captured[0].temperature, 0.3);
    assert.equal(captured[0].reasoningEffort, 'medium');
    assert.match(captured[0].messages[0].content, /active_beat_plan/);

    // Rewrite + Keep Working round 2
    const selText = 'Harin kept his eyes on the lantern flame.';
    const selStart = chapterContent.indexOf(selText);
    const rw1 = await runInlineProseAssist({
      mode: 'rewrite',
      chapterPath: 'project/chapter-01/chapter.md',
      fullContent: chapterContent,
      selectionStart: selStart,
      selectionEnd: selStart + selText.length,
      selectedText: selText,
      instruction: 'Tighter prose.',
      cwd,
      groqClient: mockGroq,
      vectorStore: mockVectorStore,
      embedder: mockEmbedder,
      reranker: mockReranker,
      config
    });
    assert.equal(rw1.proposal, 'Harin fixed his gaze on the lantern flame.');

    const rw2 = await runInlineProseAssist({
      mode: 'rewrite',
      chapterPath: 'project/chapter-01/chapter.md',
      fullContent: chapterContent,
      selectionStart: selStart,
      selectionEnd: selStart + selText.length,
      selectedText: selText,
      instruction: 'Add refusal to blink.',
      currentDraft: rw1.proposal,
      round: 2,
      cwd,
      groqClient: mockGroq,
      vectorStore: mockVectorStore,
      embedder: mockEmbedder,
      reranker: mockReranker,
      config
    });
    assert.equal(rw2.proposal, 'Harin stared at the low flame, refusing to blink.');
    assert.equal(rw2.round, 2);

    // Expand
    const ex = await runInlineProseAssist({
      mode: 'expand',
      chapterPath: 'project/chapter-01/chapter.md',
      fullContent: chapterContent,
      selectionStart: selStart,
      selectionEnd: selStart + selText.length,
      selectedText: selText,
      instruction: 'Add kerosene detail.',
      cwd,
      groqClient: mockGroq,
      vectorStore: mockVectorStore,
      embedder: mockEmbedder,
      reranker: mockReranker,
      config
    });
    assert.match(ex.proposal, /kerosene hummed/);

    // Non-chapter.md rejected
    await assert.rejects(
      () => runInlineProseAssist({
        mode: 'quick_write',
        chapterPath: 'story-bible/characters.md',
        instruction: 'nope',
        cwd,
        groqClient: mockGroq
      }),
      /only available inside/i
    );
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('POST /api/editor/assist enforces chapter.md scope and returns proposal', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-assist-api-'));
  const config = {
    projectTitle: 'Assist Test',
    writingStyle: 'Spare',
    groqApiKey: 'gsk_dummy',
    apiTier: 'free',
    cooldownSeconds: 0,
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    ollama: { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 4 },
    generation: { temperatureWrite: 0.3, defaultReasoningEffort: 'medium' }
  };
  await ensureProjectDirectories(cwd, config);
  await saveConfig(config, cwd);
  await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'project', 'chapter-01', 'chapter.md'), '<!-- BEAT 1 -->\nFog drifted.', 'utf8');

  const srv = createIdeServer({
    cwd,
    config,
    groqClient: {
      quotaManager: new QuotaManager(config, cwd),
      async chatCompletion() { return 'Salt clung to the timber rails.'; }
    },
    vectorStore: null,
    embedder: null,
    reranker: null,
    runSync: async () => ({ hasChanges: false })
  });

  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    const okRes = await fetch(`${baseUrl}/api/editor/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'quick_write',
        path: 'project/chapter-01/chapter.md',
        content: '<!-- BEAT 1 -->\nFog drifted.',
        selectionStart: 28,
        selectionEnd: 28,
        instruction: 'Add salt fog line.'
      })
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.proposal, 'Salt clung to the timber rails.');

    const badRes = await fetch(`${baseUrl}/api/editor/assist`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'quick_write',
        path: '.env',
        instruction: 'Leak secrets'
      })
    });
    assert.equal(badRes.status, 403);
  } finally {
    await srv.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('mergeBibleEntryIntoFile appends new entries and replaces matching headings without touching siblings', () => {
  const existing = `# Characters\n\n## Mira Sen\nPort weighmaster.\n\n## Harin Das\nLantern repairman.\n`;

  const appended = mergeBibleEntryIntoFile(existing, '## Dev Sen\nMira\'s younger brother.');
  assert.match(appended, /## Mira Sen\nPort weighmaster\./);
  assert.match(appended, /## Harin Das\nLantern repairman\./);
  assert.match(appended, /## Dev Sen\nMira's younger brother\./);

  const replaced = mergeBibleEntryIntoFile(existing, '## Harin Das\nRetired tugboat pilot and lantern repairman.');
  assert.match(replaced, /## Mira Sen\nPort weighmaster\./);
  assert.match(replaced, /## Harin Das\nRetired tugboat pilot and lantern repairman\./);
  assert.equal((replaced.match(/## Harin Das/g) || []).length, 1);
});

test('autonomous bible_edit is input-first, generates entry-only draft, shows only entry in review, and merges safely', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-auto-entry-'));
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Mira Sen\nPort weighmaster.\n',
      'utf8'
    );

    const ui = createMockUi(
      ['Add Kaveri Bose, a wary harbor clerk who keeps duplicate weighbridge ledgers.'],
      [{ action: 'accept' }]
    );

    let capturedWorkflow = '';
    const res = await runAutonomousAgent({
      message: 'I want to add a new character',
      cwd,
      ui,
      intentOverride: {
        intent: 'bible_edit',
        bibleFile: 'characters.md',
        bibleInstruction: 'Add a new character',
        summary: 'Add new character to Story Bible'
      },
      groqClient: {
        async chatCompletion({ workflow }) {
          capturedWorkflow = workflow;
          return '## Kaveri Bose\nWary harbor clerk who secretly preserves duplicate weighbridge ledgers.';
        }
      },
      vectorStore: null,
      embedder: null,
      reranker: null,
      config: { projectTitle: 'Salt & Lantern', models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' } }
    });

    assert.equal(res.completed, true);
    assert.equal(capturedWorkflow, 'CREATE_BIBLE_ENTRY');
    // Prompted author FIRST with editable pre-filled input
    assert.equal(ui.prompts.length, 1);
    assert.equal(ui.prompts[0].prefill, 'editable');
    assert.equal(ui.prompts[0].defaultValue, 'Add a new character');
    // Review card received ONLY the new entry block (no full-file previousContent)
    assert.equal(ui.reviews.length, 1);
    assert.equal(ui.reviews[0].previousContent, undefined);
    assert.doesNotMatch(ui.reviews[0].draftContent, /Mira Sen/);
    assert.match(ui.reviews[0].draftContent, /## Kaveri Bose/);

    // Merged safely into characters.md without losing Mira Sen
    const saved = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    assert.match(saved, /## Mira Sen\nPort weighmaster\./);
    assert.match(saved, /## Kaveri Bose/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('autonomous export_manuscript prompts for editable scope confirmation and respects cancel', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-auto-export-'));
  try {
    const ui = createMockUi([ESCAPE_BACK]);
    const res = await runAutonomousAgent({
      message: 'Export my novel',
      cwd,
      ui,
      intentOverride: {
        intent: 'export_manuscript',
        exportArg: '1-2 txt',
        summary: 'Export chapters 1-2 as text'
      },
      groqClient: {},
      config: { projectTitle: 'Salt & Lantern' }
    });
    assert.equal(res.completed, false);
    assert.equal(res.cancelled, true);
    assert.equal(ui.prompts.length, 1);
    assert.equal(ui.prompts[0].defaultValue, '1-2 txt');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
