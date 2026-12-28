import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { getDefaultConfig, saveConfig } from '../src/config/configManager.js';
import { ChapterWizardManager } from '../src/server/chapterWizardManager.js';
import {
  getMemoryGraphData,
  saveMemoryLayout,
  saveMemoryBeat,
  saveMemoryStorySection,
  saveMemoryRawFile
} from '../src/server/memoryService.js';
import { createIdeServer } from '../src/server/server.js';

const tmpDirs = [];

async function makeTempDir(prefix = 'qb-v33-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeHttpRequest(server, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {})
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data || '{}') });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe('v33: Wizard cancel/delete safety, regenerate-later-beats, and Visual Memory graph API', () => {
  afterEach(async () => {
    while (tmpDirs.length > 0) {
      await fs.rm(tmpDirs.pop(), { recursive: true, force: true }).catch(() => {});
    }
  });

  it('deletes unsaved draft folder on cancel ONLY when chapter is brand new and checkbox requested', async () => {
    const cwd = await makeTempDir();
    const config = { ...getDefaultConfig(), groqApiKey: 'gsk_mock', apiTier: 'paid', cooldownSeconds: 0 };
    await saveConfig(config, cwd);

    // Pre-existing Chapter 1 with saved files
    const ch1Dir = path.join(cwd, 'project', 'chapter-01');
    await fs.mkdir(ch1Dir, { recursive: true });
    await fs.writeFile(path.join(ch1Dir, 'chapter.md'), 'Existing saved prose.', 'utf8');

    const wiz = new ChapterWizardManager({
      cwd,
      getConfig: () => config,
      groqClient: null,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      broadcast: () => {},
      performSync: async () => ({ hasChanges: false })
    });

    try {
      // Opening existing Chapter 1 sets isNewChapter = false -> MUST NEVER delete even if requested
      const st1 = await wiz.startWizard({ chapterNum: 1, mode: 'new' });
      assert.equal(st1.isNewChapter, false);
      assert.equal(st1.hadSavedFilesOnStart, true);
      const close1 = await wiz.closeWizard({ cancelPending: true, deleteUnsavedDraftFolder: true });
      assert.equal(close1.deletedFolder, false);
      const stillThere = await fs.readFile(path.join(ch1Dir, 'chapter.md'), 'utf8');
      assert.equal(stillThere, 'Existing saved prose.');

      // Opening brand-new Chapter 2 sets isNewChapter = true -> deleting draft folder works when requested
      const st2 = await wiz.startWizard({ chapterNum: 2, mode: 'new' });
      assert.equal(st2.isNewChapter, true);
      const ch2Dir = path.join(cwd, 'project', 'chapter-02');
      await fs.mkdir(ch2Dir, { recursive: true });
      await fs.writeFile(path.join(ch2Dir, 'plan.md'), 'Temp unsaved draft', 'utf8');

      const close2 = await wiz.closeWizard({ cancelPending: true, deleteUnsavedDraftFolder: true });
      assert.equal(close2.deletedFolder, true);
      await assert.rejects(() => fs.access(ch2Dir));
    } finally {
      wiz.dispose();
    }
  });

  it('regenerateLaterBeats re-queues Beat N+1+ with updated preceding draft', async () => {
    const cwd = await makeTempDir();
    const config = {
      ...getDefaultConfig(),
      groqApiKey: 'gsk_mock',
      apiTier: 'paid',
      cooldownSeconds: 0,
      generation: {
        ...getDefaultConfig().generation,
        enableContinuityCritic: false,
        enablePlanCritic: false,
        enableTasteLearning: false
      }
    };
    await saveConfig(config, cwd);

    let writeCallCount = 0;
    const groqClient = {
      quotaManager: { recordGenerationEnd() {}, isPaidTier: () => true, enforceGenerationCooldown: async () => 0 },
      chatCompletion: async ({ workflow, messages }) => {
        const userText = messages[messages.length - 1].content;
        if (workflow === 'PLAN_CHAPTER_HEADER') {
          return '# Chapter 1: Harbor\n\n## Chapter Summary\nHarbor test.\n\n## Chapter Instructions\nKeep tight.';
        }
        if (workflow === 'PLAN_CHAPTER_BEAT') {
          const m = userText.match(/OBJECTIVE FOR BEAT (\d+)/);
          const n = m ? m[1] : '1';
          return `### Beat ${n}: Step ${n}\n- **Characters:** Mara\n- **Setting:** Dock\n- **Beat Outline:**\n1. Step ${n} occurs.`;
        }
        if (workflow === 'WRITE_BEAT' || workflow === 'EDIT_BEAT') {
          writeCallCount += 1;
          const m = userText.match(/ACTIVE BEAT TO WRITE: Beat (\d+)/);
          const n = m ? m[1] : '1';
          return `Draft v${writeCallCount} for Beat ${n}.${userText.includes('red lantern') ? ' (Saw red lantern.)' : ''}`;
        }
        if (workflow === 'CONDENSE_BEAT') return '- **Facts & Milestones:** Condensed.';
        return 'Mock.';
      }
    };

    const wiz = new ChapterWizardManager({
      cwd,
      getConfig: () => config,
      groqClient,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      broadcast: () => {},
      performSync: async () => ({ hasChanges: false })
    });

    try {
      await wiz.startWizard({ chapterNum: 1, mode: 'new' });
      await wiz.submitFoundation({ title: 'Harbor', events: 'Check dock', notes: '' });
      await wiz.submitBeatInput({ beatNum: 1, events: 'Arrives', notes: '' });
      await wiz.submitBeatInput({ beatNum: 2, events: 'Finds clue', notes: '' });
      await wiz.finishChapterPlan({ currentBeatNum: 2, events: 'Finds clue', notes: '' });

      for (let i = 0; i < 60; i++) {
        const st = wiz.getState();
        if (st.foundation.status === 'ready' && st.beats.every((b) => b.planStatus === 'ready')) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      await wiz.approvePlanAndStartWriting();
      for (let i = 0; i < 60; i++) {
        if (wiz.getState().beats.every((b) => b.writeStatus === 'ready')) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      wiz.updateBeatWriteDraft({ beatNum: 1, content: 'Mara hung a red lantern on the pier.' });
      assert.equal(wiz.getState().staleLaterFromBeat, 2);

      await wiz.regenerateLaterBeats({ fromBeatNum: 2 });
      for (let i = 0; i < 60; i++) {
        if (wiz.getState().beats[1].writeStatus === 'ready') break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const finalState = wiz.getState();
      assert.equal(finalState.staleLaterFromBeat, null);
      assert.ok(finalState.beats[1].writeDraft.includes('Saw red lantern'), 'Regenerated Beat 2 must receive edited Beat 1 prose');
    } finally {
      wiz.dispose();
    }
  });

  it('memoryService parses, links characters, persists layout, edits beats/story sections, and saves raw markdown via HTTP', async () => {
    const cwd = await makeTempDir();
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(cwd, '.condensed', 'chapters', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(cwd, 'project', 'chapter-01'), { recursive: true });

    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Mara Chen\n- **Role:** Navigator\n\n## Old Bram\n- **Role:** Boatman\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'project', 'chapter-01', 'plan.md'),
      '# Chapter 1: Quiet Water\n\n## Chapter Summary\nCrossing at dusk.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, '.condensed', 'story-so-far.md'),
      '# Story So Far\n\n## Chapter 1\n- **Facts & Milestones:** Mara crossed the strait with Bram.\n- **End State:** Safe on shore.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'),
      '# Chapter 1 Condensed Continuity\n\n### Beat 1: Departure\n- **Facts & Milestones:** Mara meets Bram at the jetty.\n- **Key Dialogue & Interactions:** Bram warns about fog.\n- **Sensory & Atmospheric Anchors:** Cold river mist.\n',
      'utf8'
    );

    const initial = await getMemoryGraphData(cwd);
    assert.equal(initial.stats.chapterCount, 1);
    assert.equal(initial.stats.beatCount, 1);
    assert.equal(initial.stats.characterCount, 2);
    assert.deepEqual(initial.chapters[0].beats[0].characters.sort(), ['Mara Chen', 'Old Bram']);

    await saveMemoryLayout(cwd, { nodes: { 'story-hub': { x: 120, y: 40 } } });
    await saveMemoryBeat(cwd, {
      chapterNum: 1,
      beatNum: 1,
      title: 'Departure Edited',
      facts: 'Mara pays Bram with two silver coins.',
      dialogue: 'Bram warns about shoals.',
      sensory: 'Damp rope and lanterns.',
      endState: 'Pushed off into fog.'
    });
    await saveMemoryStorySection(cwd, {
      sectionId: 'story-ch-1',
      title: 'Chapter 1',
      facts: 'Mara paid Bram and crossed.',
      endState: 'Reached the north bank.'
    });

    const reloaded = await getMemoryGraphData(cwd);
    assert.deepEqual(reloaded.layout.nodes['story-hub'], { x: 120, y: 40 });
    assert.equal(reloaded.chapters[0].beats[0].title, 'Departure Edited');
    assert.ok(reloaded.chapters[0].beats[0].facts.includes('two silver coins'));
    assert.ok(reloaded.storySoFar.sections[0].facts.includes('paid Bram'));

    await saveMemoryRawFile(cwd, {
      target: 'story-so-far',
      content: '# Story So Far\n\n## Chapter 1\n- **Facts & Milestones:** Raw markdown saved cleanly.\n'
    });
    const afterRaw = await getMemoryGraphData(cwd);
    assert.ok(afterRaw.storySoFar.raw.includes('Raw markdown saved cleanly.'));

    // Also verify REST endpoints through createIdeServer
    const config = { ...getDefaultConfig(), projectTitle: 'Memory API Test', groqApiKey: 'gsk_mock', apiTier: 'paid' };
    await saveConfig(config, cwd);
    const ideServer = createIdeServer({
      cwd,
      config,
      groqClient: null,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: { current: { id: 'm1' }, init: async () => {}, getCurrentSessionState: () => ({ id: 'm1', turns: [] }), listArchivedSessions: async () => [] },
      runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] }),
      webDistPath: null
    });
    await new Promise((resolve) => ideServer.server.listen(0, '127.0.0.1', resolve));
    try {
      const getRes = await makeHttpRequest(ideServer.server, 'GET', '/api/memory');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.json.stats.beatCount, 1);

      const layoutRes = await makeHttpRequest(ideServer.server, 'PUT', '/api/memory/layout', {
        nodes: { 'chapter:1': { x: 300, y: 200 } }
      });
      assert.equal(layoutRes.status, 200);
      assert.deepEqual(layoutRes.json.layout.nodes['chapter:1'], { x: 300, y: 200 });

      const beatRes = await makeHttpRequest(ideServer.server, 'PUT', '/api/memory/beat', {
        chapterNum: 1,
        beatNum: 1,
        title: 'API Edited Beat',
        facts: 'Updated over HTTP.'
      });
      assert.equal(beatRes.status, 200);
      assert.equal(beatRes.json.data.chapters[0].beats[0].title, 'API Edited Beat');
    } finally {
      await ideServer.close();
    }
  });
});
