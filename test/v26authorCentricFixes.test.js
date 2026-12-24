import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ConversationManager } from '../src/workflows/conversationMgr.js';
import { handleBibleCreate, handleBibleEdit } from '../src/workflows/chatBible.js';
import { classifyAgentIntent, runAutonomousAgent } from '../src/workflows/autonomousAgent.js';
import { runPlanChapterWorkflow } from '../src/workflows/planChapter.js';
import { retrieveBeatRagContext, formatRelatedTier2Excerpts } from '../src/workflows/write/context.js';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('v26: ConversationManager.recordWorkflowEvent persists rolling workflowLog & synthetic turn', async () => {
  const cwd = await makeTempDir('qb-v26-conv-');
  try {
    const mgr = new ConversationManager({ cwd, groqClient: null, config: { generation: { slidingChatWindowTurns: 8 } } });
    await mgr.init();
    await mgr.recordWorkflowEvent({ workflow: 'plan_beat', summary: 'Planned Ch 1 Beat 2: Harbor meeting', chapterNum: 1, beatNum: 2, filePath: 'project/chapter-01/plan.md' });
    await mgr.recordWorkflowEvent({ workflow: 'write_beat', summary: 'Committed Ch 1 Beat 1', chapterNum: 1, beatNum: 1 });

    const events = mgr.getRecentWorkflowEvents(5);
    assert.equal(events.length, 2);
    assert.match(events[0].summary, /Planned Ch 1 Beat 2/);
    assert.equal(mgr.getRecentTurns(4).length, 2);
    assert.match(mgr.getRecentTurns(4)[1].content, /^\[Workflow\] Committed Ch 1 Beat 1$/);
    const state = mgr.getCurrentSessionState();
    assert.equal(state.workflowLog.length, 2);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v26: handleBibleCreate and handleBibleEdit lock temperature to 0.1', async () => {
  const cwd = await makeTempDir('qb-v26-bible-temp-');
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    const capturedTemps = [];
    const mockGroq = {
      quotaManager: { recordGenerationEnd: () => {}, isPaidTier: () => true, getModelSnapshot: () => null },
      chatCompletion: async (opts) => {
        capturedTemps.push({ workflow: opts.workflow, temp: opts.temperature });
        return '## Warden Pell\nA stern harbour customs officer.';
      }
    };
    const mockUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      signal: undefined,
      spinner: () => ({ start: () => ({ succeed: () => {}, fail: () => {}, warn: () => {}, stop: () => {} }) }),
      notify: () => {},
      printPreview: () => {},
      emitMeta: () => {},
      promptText: async () => 'Add Warden Pell, customs officer.',
      reviewDraft: async ({ draftContent }) => ({ action: 'accept', content: draftContent })
    };

    await handleBibleCreate({
      arg: 'officers.md',
      initialDescription: 'Add Warden Pell.',
      cwd,
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      config: { projectTitle: 'Salt', apiTier: 'paid', models: { large: 'x', small: 'y' } },
      ui: mockUi
    });

    await handleBibleEdit({
      arg: 'officers.md',
      initialInstructions: 'Note his brass whistle.',
      editModeOverride: 'ai',
      entryOnly: true,
      cwd,
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      config: { projectTitle: 'Salt', apiTier: 'paid', models: { large: 'x', small: 'y' } },
      ui: mockUi
    });

    assert.equal(capturedTemps.length, 2);
    assert.equal(capturedTemps[0].temp, 0.1);
    assert.equal(capturedTemps[1].temp, 0.1);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v26: classifyAgentIntent includes recent turns and workflow events', async () => {
  let capturedUserPrompt = '';
  const mockGroq = {
    jsonCompletion: async (opts) => {
      capturedUserPrompt = opts.messages[1].content;
      return { intent: 'plan_chapter', chapterNum: 1, beatNum: 2, beatMode: 'single', confidence: 0.92, summary: 'Edit Ch 1 Beat 2' };
    }
  };

  const res = await classifyAgentIntent({
    message: 'Make it quieter',
    projectSummary: { activeChapter: 1, activeBeat: 2, nextNewChapterNum: 2, bibleFiles: ['characters.md'], chapters: [] },
    groqClient: mockGroq,
    recentTurns: [{ role: 'user', content: 'Plan beat 2' }],
    recentWorkflowEvents: [{ summary: 'Planned Ch 1 Beat 2: Dock argument' }]
  });

  assert.equal(res.intent, 'plan_chapter');
  assert.equal(res.confidence, 0.92);
  assert.match(capturedUserPrompt, /Planned Ch 1 Beat 2: Dock argument/);
  assert.match(capturedUserPrompt, /Plan beat 2/);
});

test('v26: runAutonomousAgent triggers disambiguation on low confidence and Pre-Flight on mutating intents', async () => {
  const cwd = await makeTempDir('qb-v26-agent-');
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '## Maren\nCartographer.\n', 'utf8');

    let disambigAsked = false;
    let preflightCalled = false;
    const mockGroq = {
      quotaManager: { recordGenerationEnd: () => {}, isPaidTier: () => true },
      jsonCompletion: async () => ({
        intent: 'bible_edit',
        bibleFile: 'characters.md',
        confidence: 0.45,
        summary: 'Update Maren'
      }),
      streamChatCompletion: async ({ onChunk }) => {
        onChunk?.('Maren is the harbour cartographer.');
        return 'Maren is the harbour cartographer.';
      },
      chatCompletion: async () => 'Maren'
    };

    const mockUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      signal: undefined,
      spinner: () => ({ start: () => ({ succeed: () => {}, fail: () => {}, warn: () => {}, stop: () => {} }) }),
      notify: () => {},
      emitMeta: () => {},
      emitAgentPlan: () => {},
      createStreamSink: () => ({ push: () => {}, end: () => {} }),
      select: async ({ message }) => {
        disambigAsked = /not fully certain/i.test(message);
        return 'bible_edit';
      },
      confirmPreFlight: async () => {
        preflightCalled = true;
        return { decision: 'cancel' };
      }
    };

    const out = await runAutonomousAgent({
      message: 'Maybe update Maren?',
      cwd,
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      config: { apiTier: 'paid', models: { small: 's', large: 'l' } },
      ui: mockUi
    });

    assert.equal(disambigAsked, true);
    assert.equal(preflightCalled, true);
    assert.equal(out.cancelled, true);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v26: runPlanChapterWorkflow respects explicit finish/cancel and never forces autoStartWrite', async () => {
  const cwd = await makeTempDir('qb-v26-plan-stop-');
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '## Maren\nCartographer.\n', 'utf8');

    const mockGroq = {
      quotaManager: { recordGenerationEnd: () => {}, isPaidTier: () => true, getModelSnapshot: () => null },
      chatCompletion: async ({ workflow }) => {
        if (workflow === 'PLAN_CHAPTER_HEADER') {
          return '# Chapter 1: Pier Four\n\n## Chapter Summary\nMaren checks the line.\n\n## Chapter Instructions\nKeep it grounded.';
        }
        if (workflow === 'PLAN_BEAT_QUESTIONS') {
          return '';
        }
        return '### Beat 1: Low Tide\n- **Characters:** Maren\n- **Setting:** Pier Four\n- **Beat Outline:**\n1. Maren checks the bowline.\n- **Author\'s Notes:** Quiet tension.\n- **Beat Instructions:** Minimalist.';
      },
      jsonCompletion: async () => ({ passed: true, checklist: { quotesPreserved: true, dialogueTagged: true, noInventions: true, speakerAligned: true }, severity: 'none', issues: [] })
    };

    const mockUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      signal: undefined,
      spinner: () => ({ start: () => ({ succeed: () => {}, fail: () => {}, warn: () => {}, stop: () => {} }) }),
      notify: () => {},
      printPreview: () => {},
      emitMeta: () => {},
      promptText: async () => 'Maren checks the bowline.',
      reviewDraft: async ({ draftContent }) => ({ action: 'accept', content: draftContent }),
      select: async ({ choices }) => (choices.some((c) => c.value === 'finish') ? 'finish' : choices[0]?.value)
    };

    const res = await runPlanChapterWorkflow({
      chapterArg: '1',
      cwd,
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      config: { projectTitle: 'Salt', apiTier: 'paid', generation: { enablePlanCritic: false }, models: { small: 's', large: 'l' } },
      ui: mockUi,
      autoStartWrite: true,
      deferWriteToCaller: true
    });

    assert.equal(res.completed, true);
    assert.equal(res.shouldStartWriting, false);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v26: retrieveBeatRagContext supports retry re-query merging new canon chunks', async () => {
  const calls = [];
  const embedder = { embedQuery: async (q) => { calls.push(q); return [0.1, 0.2]; } };
  const vectorStore = {
    hybridSearch: async ({ queryText, authorityTiers }) => {
      if (authorityTiers.includes(1)) {
        return queryText.includes('Pell')
          ? [{ id: 't1-pell', authority_tier: 1, source_path: 'story-bible/characters.md', section_title: 'Pell', text: 'Warden Pell oath.' }]
          : [{ id: 't1-maren', authority_tier: 1, source_path: 'story-bible/characters.md', section_title: 'Maren', text: 'Maren.' }];
      }
      return [{ id: 't2-ch1', authority_tier: 2, source_path: 'project/chapter-01/chapter.md', section_title: 'Ch 1', text: 'Cold pier rope.' }];
    }
  };
  const reranker = { rerank: async ({ candidates, topK }) => candidates.slice(0, topK) };

  const initial = await retrieveBeatRagContext({ baseQueryTerms: 'Maren pier', embedder, vectorStore, reranker, isPaid: true });
  assert.equal(initial.tier1[0].id, 't1-maren');
  assert.equal(initial.tier2[0].id, 't2-ch1');

  const retried = await retrieveBeatRagContext({
    baseQueryTerms: 'Maren pier',
    extraFeedbackTerms: 'Bring in Warden Pell oath',
    existingTier1: initial.tier1,
    existingTier2: initial.tier2,
    embedder,
    vectorStore,
    reranker,
    isPaid: true
  });

  assert.equal(calls.length, 2);
  assert.ok(retried.tier1.some((c) => c.id === 't1-pell'));
  assert.ok(retried.tier1.some((c) => c.id === 't1-maren'));
  assert.match(formatRelatedTier2Excerpts(retried.tier2, ''), /Cold pier rope/);
});
