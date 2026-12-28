import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseClarificationQuestions,
  serializeClarificationQuestions,
  parseInitClarificationQuestions,
  serializeInitClarificationQuestions
} from '../src/parsers/planParser.js';
import {
  GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT,
  GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT,
  GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT
} from '../src/llm/prompts.js';
import { WebUiAdapter } from '../src/server/webUiAdapter.js';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';
import { runInitProjectWorkflow } from '../src/workflows/initProject.js';
import { runSingleBeatClarificationsStep } from '../src/workflows/plan/workflow.js';
import { ChapterWizardManager } from '../src/server/chapterWizardManager.js';

describe('v31: Selectable (Recommended) options on clarifying questions', () => {
  const tmpDirs = [];

  afterEach(async () => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop();
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('system prompts instruct 3-4 options with one marked (Recommended)', () => {
    for (const prompt of [
      GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT,
      GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT,
      GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT
    ]) {
      assert.match(prompt, /\(Recommended\)/i);
      assert.match(prompt, /Options/i);
      assert.match(prompt, /3\s*(?:to|–|-)\s*4|3–4/i);
    }
  });

  it('parseClarificationQuestions parses **Options:** blocks, normalizes (Recommended) first, deduplicates, and caps at 4', () => {
    const md = `# Chapter Clarifications
### Beat 1: Low Tide
- **Q1:** How does Maren confront Vance?
  **Options:**
  - Confront him openly on the pier
  - **(Recommended)** Confront him quietly after the harbor bell
  - confront him openly on the pier
  - Send Mara to confront him instead (Recommended)
  - Leave a warning chalk mark on the bollard
  - Wait until dawn and vanish
  **Answer:**

### Beat 2: The Locker
- **Q1:** What does she find inside?
  - Option: A sealed tide ledger
  - Option (Recommended): A forged customs manifest
  **Answer:** Already typed`;

    const parsed = parseClarificationQuestions(md);
    assert.equal(parsed.items.length, 2);

    const q1 = parsed.items[0];
    assert.equal(q1.options.length, 4);
    assert.equal(q1.options[0].recommended, true);
    assert.equal(q1.options[0].label, 'Confront him quietly after the harbor bell');
    assert.equal(q1.options.filter((o) => o.recommended).length, 1);
    assert.ok(!q1.options.some((o) => o.label.includes('**')));
    assert.ok(!q1.options.some((o) => /\(recommended\)/i.test(o.label)));

    const q2 = parsed.items[1];
    assert.equal(q2.options.length, 2);
    assert.equal(q2.options[0].recommended, true);
    assert.equal(q2.options[0].label, 'A forged customs manifest');
    assert.equal(q2.options[1].recommended, false);
    assert.equal(q2.options[1].label, 'A sealed tide ledger');
    assert.equal(q2.answer, 'Already typed');

    // Serializing back to canon markdown must NOT leak option lists
    const serialized = serializeClarificationQuestions([
      { ...q1, answer: q1.options[0].label }
    ]);
    assert.match(serialized, /\*\*Answer:\*\* Confront him quietly after the harbor bell/);
    assert.doesNotMatch(serialized, /\*\*Options:\*\*/);
    assert.doesNotMatch(serialized, /warning chalk mark/i);
  });

  it('parseClarificationQuestions handles legacy markdown without options', () => {
    const md = `### Beat 1: Dockside
- **Q1:** Is it raining?
  **Answer:**`;
    const parsed = parseClarificationQuestions(md);
    assert.equal(parsed.items.length, 1);
    assert.deepEqual(parsed.items[0].options, []);
  });

  it('parseInitClarificationQuestions parses options with (Recommended) hoisted first and serializes cleanly', () => {
    const md = `# Story Clarifications: Salt Harbor

### Question 1: Tide Rule
**Question:** How does the harbor tide behave?
**Options:**
- Normal twice-daily lunar tide
- **(Recommended)** Unpredictable tidal surges linked to the old dam
- Permanently flooded inner basin
**Author Answer:**

### Question 2: Tone
**Question:** How bleak is the ending?
**Author Answer:**`;

    const parsed = parseInitClarificationQuestions(md);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].options.length, 3);
    assert.equal(parsed.items[0].options[0].recommended, true);
    assert.equal(parsed.items[0].options[0].label, 'Unpredictable tidal surges linked to the old dam');
    assert.equal(parsed.items[0].options[1].recommended, false);
    assert.deepEqual(parsed.items[1].options, []);

    const serialized = serializeInitClarificationQuestions([
      { ...parsed.items[0], answer: parsed.items[0].options[0].label }
    ]);
    assert.match(serialized, /\*\*Author Answer:\*\* Unpredictable tidal surges linked to the old dam/);
    assert.doesNotMatch(serialized, /\*\*Options:\*\*/);
  });

  it('WebUiAdapter.promptClarificationStep emits normalized options array', async () => {
    let emitted = null;
    const adapter = new WebUiAdapter({
      sessionId: 'sess-1',
      emit: (event, payload) => {
        if (event === 'prompt:request') {
          emitted = payload;
          queueMicrotask(() => {
            adapter.resolveRequest(payload.requestId, { value: 'Chosen option' });
          });
        }
      }
    });

    const res = await adapter.promptClarificationStep({
      index: 0,
      total: 1,
      scope: 'init',
      badgeLabel: 'Story Question',
      beatTitle: 'Tide Rule',
      qLabel: 'Q1',
      question: 'How does the tide behave?',
      options: [
        { label: '\x1b[32mRecommended path\x1b[0m', recommended: true },
        'Plain string option',
        { label: '   ', recommended: false }
      ]
    });

    assert.equal(res.answer, 'Chosen option');
    assert.deepEqual(emitted.options, [
      { label: 'Recommended path', recommended: true },
      { label: 'Plain string option', recommended: false }
    ]);
  });

  it('initProject, runSingleBeatClarificationsStep, and ChapterWizardManager pass options through', async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-v31-'));
    tmpDirs.push(cwd);

    const config = {
      ...getDefaultConfig(),
      projectTitle: 'Salt Harbor',
      synopsis: 'Saved synopsis.',
      groqApiKey: 'gsk_mock',
      apiTier: 'paid',
      cooldownSeconds: 0
    };
    await saveConfig(config, cwd);

    const initCaptured = [];
    const beatCaptured = [];

    const groqClient = {
      quotaManager: {
        recordGenerationEnd() {},
        isPaidTier: () => true,
        enforceGenerationCooldown: async () => 0
      },
      chatCompletion: async ({ workflow }) => {
        if (workflow === 'INIT_QUESTIONS') {
          return `### Question 1: Tide Rule\n**Question:** Does it flood nightly?\n**Options:**\n- (Recommended) Only during spring tides\n- Every single dusk\n- Only when the sluice breaks\n**Author Answer:**`;
        }
        if (workflow === 'PLAN_BEAT_QUESTIONS') {
          return `### Beat 1: Low Tide\n- **Q1:** Who arrives first?\n  **Options:**\n  - (Recommended) Maren arrives alone\n  - Vance waits on the pier\n  - Mara rushes in late\n  **Answer:**`;
        }
        return '# Doc\nGenerated.';
      }
    };

    const makeMockUi = (captured) => ({
      isCli: false,
      isWeb: true,
      isInteractive: true,
      signal: new AbortController().signal,
      notify: () => {},
      printPreview: () => {},
      spinner: () => ({ start() { return this; }, succeed() { return this; }, warn() { return this; }, fail() { return this; }, stop() {} }),
      promptText: async ({ defaultValue = '' }) => defaultValue || 'Saved synopsis.',
      select: async ({ defaultValue }) => defaultValue || 'proceed',
      promptReferenceMaterials: async () => [],
      promptClarificationStep: async (payload) => {
        captured.push(payload);
        return { answer: payload.options?.[0]?.label || '', skip: false, skipAll: false, openInEditor: false };
      },
      reviewDraft: async ({ draftContent }) => ({ action: 'accept', content: draftContent }),
      editDocument: async ({ content }) => ({ submitted: false, content }),
      emitMeta: () => {}
    });

    await runInitProjectWorkflow({
      cwd,
      groqClient,
      vectorStore: null,
      embedder: null,
      config,
      ui: makeMockUi(initCaptured)
    });

    assert.equal(initCaptured.length, 1);
    assert.equal(initCaptured[0].options.length, 3);
    assert.equal(initCaptured[0].options[0].recommended, true);
    assert.equal(initCaptured[0].options[0].label, 'Only during spring tides');

    const beatRes = await runSingleBeatClarificationsStep({
      chapterNum: 1,
      beatNum: 1,
      beatTitle: 'Low Tide',
      beatGuidance: 'Maren checks the moorings.',
      groqClient,
      config,
      activeUi: makeMockUi(beatCaptured)
    });

    assert.equal(beatCaptured.length, 1);
    assert.equal(beatCaptured[0].options.length, 3);
    assert.equal(beatCaptured[0].options[0].recommended, true);
    assert.equal(beatCaptured[0].options[0].label, 'Maren arrives alone');
    assert.equal(beatRes.answeredItems.length, 1);
    assert.equal(beatRes.answeredItems[0].answer, 'Maren arrives alone');

    // ChapterWizardManager preserves options in state.clarifications.items
    const wizard = new ChapterWizardManager({
      cwd,
      groqClient,
      getConfig: () => config,
      vectorStore: null,
      embedder: null,
      reranker: null,
      emit: () => {}
    });
    wizard.abortController = new AbortController();
    wizard.state = {
      active: true,
      minimized: false,
      chapterNum: 1,
      chapterTitle: 'The Sounding Line',
      phase: 'finishing_plan',
      inputPage: 1,
      foundation: { title: 'The Sounding Line', events: 'Test', notes: '', status: 'ready', draft: '# Chapter 1: The Sounding Line\n' },
      beats: [{
        num: 1,
        title: 'Low Tide',
        events: 'Maren checks the moorings.',
        notes: '',
        planStatus: 'ready',
        planDraft: '### Beat 1: Low Tide\n- **Setting:** Harbor pier\n- **Beat Outline:**\nMaren checks the rope.\n',
        planCritic: null,
        writeStatus: 'idle',
        writeDraft: '',
        writeCritic: null
      }],
      clarifications: { status: 'idle', header: '', items: [] },
      activeWriteBeatNum: 1,
      activeJob: null,
      summaryStatus: 'idle',
      summaryPath: ''
    };
    await wizard._runPlanClarificationsJob();
    assert.equal(wizard.state.phase, 'clarifications');
    assert.equal(wizard.state.clarifications.items.length, 1);
    assert.equal(wizard.state.clarifications.items[0].options.length, 3);
    assert.equal(wizard.state.clarifications.items[0].options[0].recommended, true);
    assert.equal(wizard.state.clarifications.items[0].options[0].label, 'Maren arrives alone');
  });
});
