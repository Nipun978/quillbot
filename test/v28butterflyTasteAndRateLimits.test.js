import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebSocket } from 'ws';
import { buildButterflyWaves, runButterflyCheck, saveButterflyReport } from '../src/workflows/butterflyEngine.js';
import { learnFromAuthorChange, updateTasteEntry, undoLastTasteLesson, AUTHOR_TASTE_REL_PATH } from '../src/config/tasteManager.js';
import { createIdeServer } from '../src/server/server.js';
import { getDefaultConfig } from '../src/config/configManager.js';

async function makeTempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('v28: buildButterflyWaves orders outward waves and skips zero-overlap distant chapters', () => {
  const entries = [
    { chapterNum: 1, beats: [{ num: 1, text: 'Maren keeps brass compass.' }], raw: 'Maren keeps brass compass.' },
    { chapterNum: 2, beats: [{ num: 1, text: 'Dock departure.' }, { num: 2, text: 'Brass compass dropped.' }], raw: 'Dock departure. Brass compass dropped.' },
    { chapterNum: 3, beats: [{ num: 1, text: 'Storm hits ship.' }], raw: 'Storm hits ship.' },
    { chapterNum: 4, beats: [{ num: 1, text: 'Tax ledger audited at palace.' }], raw: 'Tax ledger audited at palace.' },
    { chapterNum: 5, beats: [{ num: 1, text: 'Maren checks the brass compass.' }], raw: 'Maren checks the brass compass.' }
  ];

  const { waves, skippedChapters } = buildButterflyWaves({
    editedChapter: 2,
    editedBeat: 2,
    chapterEntries: entries,
    editTokens: new Set(['brass', 'compass', 'dropped'])
  });

  assert.deepEqual(skippedChapters, [4]);
  assert.equal(waves.length, 3);
  assert.match(waves[0].name, /Wave 1/);
  assert.equal(waves[0].items.length, 1);
  assert.equal(waves[0].items[0].beatNum, 1);
  assert.match(waves[1].name, /Wave 2/);
  assert.deepEqual(waves[1].items.map((i) => i.chapterNum), [1, 3]);
  assert.match(waves[2].name, /Wave 3/);
  assert.deepEqual(waves[2].items.map((i) => i.chapterNum), [5]);
});

test('v28: runButterflyCheck detects ripple issues and saveButterflyReport writes markdown', async () => {
  const cwd = await makeTempDir('qb-v28-butterfly-');
  try {
    await fs.mkdir(path.join(cwd, '.condensed', 'chapters', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.condensed', 'chapters', 'chapter-02'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'),
      '# Chapter 1\n\n### Beat 1: Quay\n- **Facts & Milestones:** Maren holds the brass compass.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, '.condensed', 'chapters', 'chapter-02', 'chapter-so-far.md'),
      '# Chapter 2\n\n### Beat 1: Reef\n- **Facts & Milestones:** Maren opens the brass compass to steer.\n',
      'utf8'
    );

    const mockGroq = {
      resolveModel: () => 'openai/gpt-oss-20b',
      quotaManager: null,
      jsonCompletion: async () => ({
        issues: [{
          chapterNum: 2,
          beatNum: 1,
          direction: 'downstream',
          fileType: 'chapter',
          severity: 'major',
          conflict: 'Maren opens the brass compass even though it sank in Ch 1 Beat 1.',
          evidence: 'Maren opens the brass compass',
          suggestedFix: 'Remove compass steering or recover it.',
          fixPrompt: 'Replace compass steering with star navigation.'
        }]
      })
    };

    const result = await runButterflyCheck({
      cwd,
      editedChapter: 1,
      editedBeat: 1,
      fileType: 'chapter',
      beforeContent: 'Maren holds the brass compass.',
      afterContent: 'The brass compass slips overboard and sinks.',
      groqClient: mockGroq,
      config: { apiTier: 'paid', models: { small: 'openai/gpt-oss-20b' } }
    });

    assert.equal(result.issues.length, 1);
    assert.equal(result.issues[0].severity, 'major');
    const saved = await saveButterflyReport(cwd, result);
    assert.match(saved.relativePath, /^\.quillbot\/reports\/butterfly-ch01-b1-/);
    const onDisk = await fs.readFile(path.join(cwd, saved.relativePath), 'utf8');
    assert.match(onDisk, /Maren opens the brass compass/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v28: Taste Learning supports updateTasteEntry and undoLastTasteLesson round-trip', async () => {
  const cwd = await makeTempDir('qb-v28-taste-undo-');
  try {
    const mockGroq = {
      chatCompletion: async () => JSON.stringify({
        shouldRecord: true,
        intent: 'Tighten dialogue tags.',
        tasteLesson: 'Use physical action beats instead of adverbial speech tags.',
        exactChanges: [{ category: 'Dialogue', before: 'said nervously', after: 'gripped the iron cleat' }],
        updatedProfileMarkdown: '#### Prose, Diction & Dialogue Taste\n- Use action beats over adverbs.'
      })
    };

    const learned = await learnFromAuthorChange({
      cwd,
      groqClient: mockGroq,
      config: { generation: { enableTasteLearning: true } },
      sourcePath: 'project/chapter-01/chapter.md',
      changeKind: 'manual_save',
      scope: 'writing',
      beforeContent: 'Maren stood still on the cold dock while saying hello very nervously.',
      afterContent: 'Maren gripped the iron cleat along the cold dock edge without speaking a word.'
    });

    assert.equal(learned.learned, true);
    assert.ok(learned.lessonId);

    const edited = await updateTasteEntry({
      cwd,
      lessonId: learned.lessonId,
      scope: 'writing',
      intent: 'Prefer quiet gesture.',
      tasteLesson: 'Always replace adverbs with grounded handwork.'
    });
    assert.equal(edited.updated, true);

    const afterEdit = await fs.readFile(path.join(cwd, AUTHOR_TASTE_REL_PATH), 'utf8');
    assert.match(afterEdit, /Always replace adverbs with grounded handwork/);

    const undone = await undoLastTasteLesson({ cwd, lessonId: learned.lessonId });
    assert.equal(undone.undone, true);
    const afterUndo = await fs.readFile(path.join(cwd, AUTHOR_TASTE_REL_PATH), 'utf8');
    assert.doesNotMatch(afterUndo, /Always replace adverbs with grounded handwork/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('v28: POST /api/editor/assist streams NDJSON waiting/result events and PUT /api/file emits taste:suggest on manual save', async () => {
  const cwd = await makeTempDir('qb-v28-server-ndjson-');
  try {
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'chapter.md'),
      '<!-- BEAT 1 -->\nCold wind moved across the harbor stones before sunrise.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'plan.md'),
      '# Chapter 1: Tide\n\n## Beats\n\n### Beat 1: Quay\n- **Characters:** Maren\n- **Setting:** Quay\n- **Beat Outline:**\n1. Maren waits.\n',
      'utf8'
    );

    const mockGroq = {
      resolveModel: () => 'openai/gpt-oss-120b',
      quotaManager: {
        isPaidTier: () => false,
        recordGenerationEnd: () => {},
        enforceSmartRateLimit: async ({ onWait }) => {
          await onWait(1, 1, null);
          return 1;
        },
        getDashboardData: async () => null
      },
      chatCompletion: async () => 'Salt spray beaded along the wooden rail as she watched.'
    };

    const ide = createIdeServer({
      cwd,
      config: { ...getDefaultConfig(), groqApiKey: 'gsk_test', tierSimulation: 'free', apiTier: 'free', cooldownSeconds: 1 },
      groqClient: mockGroq,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      tasteDebounceMs: 20
    });

    const events = [];
    await new Promise((resolve) => ide.server.listen(0, '127.0.0.1', resolve));
    const { port } = ide.server.address();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => {
      try { events.push(JSON.parse(raw.toString('utf8'))); } catch {}
    });
    try {
      // 1. NDJSON streaming on /api/editor/assist
      const assistRes = await fetch(`http://127.0.0.1:${port}/api/editor/assist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({
          mode: 'quick_write',
          path: 'project/chapter-01/chapter.md',
          selectionStart: 70,
          selectionEnd: 70,
          instruction: 'Add one quiet line.',
          stream: true
        })
      });
      assert.equal(assistRes.status, 200);
      const raw = await assistRes.text();
      const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(lines.some((l) => l.type === 'waiting' && l.remaining === 1));
      assert.ok(lines.some((l) => l.type === 'result' && l.data?.proposal?.includes('Salt spray')));

      // 2. Manual save triggers taste:suggest over WebSocket for significant edit on plan.md
      const saveRes = await fetch(`http://127.0.0.1:${port}/api/file`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: 'project/chapter-01/plan.md',
          reason: 'manual',
          sync: false,
          content: '# Chapter 1: Tide\n\n## Beats\n\n### Beat 1: Quay\n- **Characters:** Maren\n- **Setting:** Quay\n- **Beat Outline:**\n1. Maren waits beneath the dripping basalt arch clutching her brass sounding lead.\n2. Vance crosses the wet planks carrying a lantern.\n'
        })
      });
      assert.equal(saveRes.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const suggestEvt = events.find((e) => e.event === 'taste:suggest');
      assert.ok(suggestEvt, 'Expected taste:suggest event on manual save of plan.md');
      assert.equal(suggestEvt.data.scope, 'planning');
      assert.ok(suggestEvt.data.changedWords >= 8);

      // 3. PATCH /api/chapter/rename updates plan.md heading safely
      const renRes = await fetch(`http://127.0.0.1:${port}/api/chapter/rename`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chapterNum: 1, title: 'Low Tide at Pier Four' })
      });
      assert.equal(renRes.status, 200);
      const renBody = await renRes.json();
      assert.equal(renBody.title, 'Low Tide at Pier Four');
      const updatedPlan = await fs.readFile(path.join(cwd, 'project', 'chapter-01', 'plan.md'), 'utf8');
      assert.match(updatedPlan, /^# Chapter 1: Low Tide at Pier Four/m);
    } finally {
      ws.close();
      await ide.close();
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
