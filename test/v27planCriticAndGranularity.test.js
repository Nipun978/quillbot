import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runDeterministicPlanChecks, runPlanCritic } from '../src/workflows/plan/critic.js';
import { groupOutlineStepsIntoPairs, runStepByStepBeatDrafting, runSkeletonFirstBeatDrafting } from '../src/workflows/write/steps.js';
import { createIdeServer } from '../src/server/server.js';
import { getDefaultConfig } from '../src/config/configManager.js';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('v27: deterministic Plan Critic flags missing verbatim quote, bad dialogue tag, and unknown character', () => {
  const known = new Set(['maren', 'vance']);
  const badPlan = `### Beat 1: Dock
- **Characters:** Maren, Gorrath
- **Setting:** Pier Four
- **Beat Outline:**
1. "We leave at dusk."
2. Maren waves at Vance.
- **Author's Notes:** Tension.
- **Beat Instructions:** Minimal.`;

  const res = runDeterministicPlanChecks({
    beatPlanMarkdown: badPlan,
    authorOriginalNotes: 'Include verbatim line "Slack water will not hold."',
    authorGuidance: 'Maren meets Vance at the pier.',
    knownCharacterNames: known
  });

  assert.equal(res.passed, false);
  assert.equal(res.checklist.quotesPreserved, false);
  assert.equal(res.checklist.dialogueTagged, false);
  assert.equal(res.checklist.noInventions, false);
  assert.ok(res.issues.some((i) => i.type === 'quote_missing'));
  assert.ok(res.issues.some((i) => i.type === 'dialogue_tag_format'));
  assert.ok(res.issues.some((i) => i.type === 'potential_invention' && i.description.includes('Gorrath')));
});

test('v27: Plan Critic passes clean beat plan and gracefully skips LLM error', async () => {
  const cwd = await makeTempDir('qb-v27-plancritic-');
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '## Maren\nCartographer.\n\n## Vance\nCaptain.\n', 'utf8');
    const cleanPlan = `### Beat 1: Low Tide
- **Characters:** Maren, Vance
- **Setting:** Pier Four
- **Beat Outline:**
1. Maren to Vance (steady): "Slack water won't hold."
2. Non-verbal / silent interaction: Vance nods toward the skiff.
- **Author's Notes:** Quiet tension.
- **Beat Instructions:** Grounded.`;

    const res = await runPlanCritic({
      beatPlanMarkdown: cleanPlan,
      authorOriginalNotes: 'Keep "Slack water won\'t hold." verbatim.',
      authorGuidance: 'Maren warns Vance.',
      cwd,
      groqClient: { jsonCompletion: async () => { throw new Error('429 limit'); } },
      config: { generation: { enablePlanCritic: true } }
    });

    assert.equal(res.skipped, true);
    assert.equal(res.passed, true);
    assert.equal(res.issues.length, 0);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v27: groupOutlineStepsIntoPairs and Step-by-Step + Skeleton-First drafting work cleanly', async () => {
  const steps = [
    { stepNum: 1, text: 'Maren checks rope.' },
    { stepNum: 2, text: 'Vance steps aboard.' },
    { stepNum: 3, text: 'Maren speaks.' },
    { stepNum: 4, text: 'They push off.' }
  ];
  const groups = groupOutlineStepsIntoPairs(steps, 2);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, 'Steps 1-2');
  assert.equal(groups[1].label, 'Steps 3-4');

  const mockGroq = {
    quotaManager: { recordGenerationEnd: () => {}, isPaidTier: () => true },
    streamChatCompletion: async ({ sessionId }) => (sessionId.includes('seg_1') ? 'Segment one prose.' : sessionId.includes('seg_2') ? 'Segment two prose.' : 'Dramatized skeleton prose.'),
    chatCompletion: async () => '- Maren kneels by the rope.\n- Vance steps aboard.'
  };
  const mockUi = {
    isInteractive: true,
    spinner: () => ({ start: () => ({ succeed: () => {}, fail: () => {}, warn: () => {}, stop: () => {} }) }),
    createStreamSink: () => ({ push: () => {}, end: () => {} }),
    reviewDraft: async ({ draftContent }) => ({ action: 'accept', content: draftContent })
  };

  const stepRes = await runStepByStepBeatDrafting({
    beat: { num: 1, title: 'Low Tide', outlineSteps: steps },
    chapterNum: 1,
    relChapterPath: 'project/chapter-01/chapter.md',
    systemPrompt: 'Sys',
    macroContinuityBlock: '',
    sceneProgressionBlock: '',
    storyBibleXml: '',
    relatedTier2Text: '',
    tasteXml: '',
    activeLastSnippet: '',
    downstreamContext: '',
    beatClarifications: '',
    writeTemp: 0.3,
    maxTokens: 2048,
    reasoningEffort: 'medium',
    largeModel: 'l',
    groqClient: mockGroq,
    config: { apiTier: 'paid' },
    activeUi: mockUi
  });
  assert.equal(stepRes.prose, 'Segment one prose.\n\nSegment two prose.');

  const skelRes = await runSkeletonFirstBeatDrafting({
    beat: { num: 1, title: 'Low Tide', beatOutline: '1. Maren kneels.' },
    chapterNum: 1,
    relChapterPath: 'project/chapter-01/chapter.md',
    systemPrompt: 'Sys',
    macroContinuityBlock: '',
    sceneProgressionBlock: '',
    storyBibleXml: '',
    relatedTier2Text: '',
    tasteXml: '',
    activeLastSnippet: '',
    downstreamContext: '',
    beatClarifications: '',
    writeTemp: 0.3,
    maxTokens: 2048,
    reasoningEffort: 'medium',
    largeModel: 'l',
    groqClient: mockGroq,
    config: { apiTier: 'paid' },
    activeUi: mockUi
  });
  assert.equal(skelRes.prose, 'Dramatized skeleton prose.');
  assert.match(skelRes.skeleton, /Maren kneels/);
});

test('v27: POST /api/editor/critic audits both plan.md and chapter.md on demand', async () => {
  const cwd = await makeTempDir('qb-v27-critic-api-');
  try {
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(cwd, 'story-bible', 'characters.md'), '## Maren\nCartographer.\n', 'utf8');
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'plan.md'),
      '# Chapter 1: Tide\n\n## Beats\n\n### Beat 1: Pier\n- **Characters:** Maren\n- **Setting:** Pier\n- **Beat Outline:**\n1. Maren kneels.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
      '<!-- BEAT 1 -->\nMaren knelt beside the iron bollard.\n',
      'utf8'
    );

    const mockGroq = {
      quotaManager: { recordGenerationEnd: () => {}, isPaidTier: () => true, getDashboardData: async () => null },
      jsonCompletion: async () => ({
        passed: true,
        checklist: { planFollowed: true, authorVisionMet: true, instructionsFollowed: true, grammarCorrect: true, quotesPreserved: true, dialogueTagged: true, noInventions: true, speakerAligned: true },
        severity: 'none',
        issues: []
      })
    };

    const ide = createIdeServer({
      cwd,
      config: { ...getDefaultConfig(), groqApiKey: 'gsk_test', apiTier: 'paid' },
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null
    });
    await new Promise((resolve) => ide.server.listen(0, '127.0.0.1', resolve));
    const { port } = ide.server.address();
    try {
      const planRes = await fetch(`http://127.0.0.1:${port}/api/editor/critic`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'project/chapter-01/plan.md', beatNum: 1 })
      });
      assert.equal(planRes.status, 200);
      const planBody = await planRes.json();
      assert.equal(planBody.kind, 'plan');
      assert.equal(planBody.passed, true);

      const chRes = await fetch(`http://127.0.0.1:${port}/api/editor/critic`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'project/chapter-01/chapter.md', beatNum: 1 })
      });
      assert.equal(chRes.status, 200);
      const chBody = await chRes.json();
      assert.equal(chBody.kind, 'prose');
      assert.equal(chBody.passed, true);
    } finally {
      await ide.close();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
