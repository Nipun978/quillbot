import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  getDefaultConfig,
  loadConfig,
  validateAndSaveConfigUpdate,
  saveConfig
} from '../src/config/configManager.js';
import {
  createLibraryProject,
  consumePendingInitSynopsis
} from '../src/desktop/libraryManager.js';
import {
  parseInitClarificationQuestions,
  serializeInitClarificationQuestions
} from '../src/parsers/planParser.js';
import {
  parseBibleEntries,
  upsertBibleEntryByHeading,
  deleteBibleEntryByHeading
} from '../src/parsers/bibleParser.js';
import { runInitProjectWorkflow } from '../src/workflows/initProject.js';
import { createIdeServer } from '../src/server/server.js';
import { ChapterWizardManager } from '../src/server/chapterWizardManager.js';

async function makeTempDir(prefix = 'qb-v29-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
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

describe('v29: Synopsis persistence, /init clarifications, Chapter Wizard & Story Bible entities', () => {
  let tmpDirs = [];

  beforeEach(() => {
    tmpDirs = [];
  });

  afterEach(async () => {
    for (const d of tmpDirs) {
      await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('1 & 2: persists synopsis in config.json even when autoLaunchInit is false and survives config updates', async () => {
    const libDir = await makeTempDir('qb-lib-');
    tmpDirs.push(libDir);

    const createdNoAuto = await createLibraryProject({
      libraryDir: libDir,
      title: 'Salt Harbor',
      writingStyle: 'Close third-person past',
      synopsis: 'Maren hunts her brother ledger across flooded shoals.',
      autoLaunchInit: false
    });
    const cfgNoAuto = await loadConfig(createdNoAuto.projectDir);
    assert.equal(cfgNoAuto.synopsis, 'Maren hunts her brother ledger across flooded shoals.');
    assert.equal(await consumePendingInitSynopsis(libDir, createdNoAuto.projectDir), '');

    // Updating unrelated settings must preserve synopsis
    const updated = await validateAndSaveConfigUpdate(createdNoAuto.projectDir, {
      groqApiKey: 'gsk_test_key_123456',
      skipProbe: true,
      projectTitle: 'Salt Harbor Revised'
    });
    assert.equal(updated.config.synopsis, 'Maren hunts her brother ledger across flooded shoals.');
    assert.equal(updated.maskedConfig.synopsis, 'Maren hunts her brother ledger across flooded shoals.');

    // Creating with autoLaunchInit: true sets BOTH config.synopsis and one-shot pendingInitSynopsis
    const createdAuto = await createLibraryProject({
      libraryDir: libDir,
      title: 'Beacon Glass',
      synopsis: 'A lighthouse keeper discovers forged tide tables.',
      autoLaunchInit: true
    });
    const cfgAuto = await loadConfig(createdAuto.projectDir);
    assert.equal(cfgAuto.synopsis, 'A lighthouse keeper discovers forged tide tables.');
    assert.equal(
      await consumePendingInitSynopsis(libDir, createdAuto.projectDir),
      'A lighthouse keeper discovers forged tide tables.'
    );
    assert.equal(await consumePendingInitSynopsis(libDir, createdAuto.projectDir), '');
  });

  it('2 & 3: /init prefills saved synopsis and runs clarifying questions via promptClarificationStep', async () => {
    const cwd = await makeTempDir('qb-init-');
    tmpDirs.push(cwd);

    const config = {
      ...getDefaultConfig(),
      projectTitle: 'Salt Harbor',
      writingStyle: 'Sparse maritime realism',
      synopsis: 'Saved synopsis text.',
      groqApiKey: 'gsk_mock',
      apiTier: 'paid',
      cooldownSeconds: 0
    };
    await saveConfig(config, cwd);

    let capturedPromptDefault = null;
    const capturedQuestions = [];
    const llmPrompts = [];

    const groqClient = {
      quotaManager: {
        recordGenerationEnd() {},
        isPaidTier: () => true,
        enforceGenerationCooldown: async () => 0
      },
      chatCompletion: async ({ workflow, messages }) => {
        llmPrompts.push({ workflow, content: messages[messages.length - 1].content });
        if (workflow === 'INIT_QUESTIONS') {
          return `# Story Clarifications: Salt Harbor\n\n### Question 1: Tide Rule\n**Question:** Does the harbor flood every night?\n**Author Answer:** \n\n### Question 2: Ledger Contents\n**Question:** Why is the ledger dangerous?\n**Author Answer:** `;
        }
        return `# Mock Doc\n\nGenerated content for ${workflow}.`;
      }
    };

    const mockUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      signal: new AbortController().signal,
      notify: () => {},
      printPreview: () => {},
      emitMeta: () => {},
      spinner: () => ({ start() { return this; }, succeed() {}, fail() {}, warn() {}, stop() {} }),
      promptText: async (opts) => {
        capturedPromptDefault = opts.defaultValue;
        return `${opts.defaultValue} Edited slightly.`;
      },
      promptClarificationStep: async (step) => {
        capturedQuestions.push(step);
        return step.index === 0 ? { answer: 'Only on spring tides.' } : { skip: true };
      },
      promptReferenceMaterials: async () => [],
      reviewDraft: async ({ draftContent }) => ({ action: 'accept', content: draftContent }),
      editDocument: async () => {
        throw new Error('Should NOT open center editor when promptClarificationStep is available');
      }
    };

    await runInitProjectWorkflow({
      cwd,
      groqClient,
      vectorStore: null,
      embedder: null,
      config,
      ui: mockUi
    });

    assert.equal(capturedPromptDefault, 'Saved synopsis text.');
    const reloaded = await loadConfig(cwd);
    assert.equal(reloaded.synopsis, 'Saved synopsis text. Edited slightly.');

    assert.equal(capturedQuestions.length, 2);
    assert.equal(capturedQuestions[0].scope, 'init');
    assert.equal(capturedQuestions[0].badgeLabel, 'Story Question');
    assert.equal(capturedQuestions[0].question, 'Does the harbor flood every night?');

    const overviewCall = llmPrompts.find((p) => p.workflow === 'INIT_OVERVIEW');
    assert.ok(overviewCall.content.includes('Only on spring tides.'));
    assert.ok(overviewCall.content.includes('Saved synopsis text. Edited slightly.'));
  });

  it('3: parseInitClarificationQuestions and serializeInitClarificationQuestions round-trip accurately', () => {
    const raw = `# Story Clarifications: Demo\n\n### Question 1: Origin\n**Question:** Where does the blade come from?\n**Author Answer:**\n\n### Question 2: Cost\n**Question:** What does using it cost?\n**Author Answer:** Memory loss.`;
    const parsed = parseInitClarificationQuestions(raw);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.items[0].title, 'Origin');
    assert.equal(parsed.items[0].answer, '');
    assert.equal(parsed.items[1].answer, 'Memory loss.');

    parsed.items[0].answer = 'Forged under the glacier.';
    const serialized = serializeInitClarificationQuestions(parsed.items, parsed.header);
    const reparsed = parseInitClarificationQuestions(serialized);
    assert.equal(reparsed.items[0].answer, 'Forged under the glacier.');
    assert.equal(reparsed.items[1].answer, 'Memory loss.');
  });

  it('5: bibleParser parses, updates/renames in place, and deletes single entries cleanly', () => {
    const initial = `# Characters\n\n## Maren Solis\n- **Role:** Cartographer\n\n## Captain Vance\n- **Role:** Skipper\n`;
    const entries = parseBibleEntries(initial);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, 'Maren Solis');
    assert.equal(entries[1].name, 'Captain Vance');

    // Rename Maren Solis in place without duplicating
    const renamed = upsertBibleEntryByHeading(initial, {
      originalName: 'Maren Solis',
      entryBlock: '## Maren Solis-Vane\n- **Role:** Chief Cartographer',
      defaultDocTitle: 'Characters'
    });
    const afterRename = parseBibleEntries(renamed);
    assert.equal(afterRename.length, 2);
    assert.equal(afterRename[0].name, 'Maren Solis-Vane');
    assert.equal(afterRename[1].name, 'Captain Vance');

    // Delete Captain Vance leaves Maren intact
    const delRes = deleteBibleEntryByHeading(renamed, 'Captain Vance');
    assert.equal(delRes.deleted, true);
    const afterDel = parseBibleEntries(delRes.content);
    assert.equal(afterDel.length, 1);
    assert.equal(afterDel[0].name, 'Maren Solis-Vane');
  });

  it('5: REST /api/bible/entity CRUD & /api/tree expose structured Characters & Locations', async () => {
    const cwd = await makeTempDir('qb-srv-');
    tmpDirs.push(cwd);
    await fs.mkdir(path.join(cwd, 'story-bible'), { recursive: true });
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'characters.md'),
      '# Characters\n\n## Maren Solis\n- **Role:** Cartographer\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(cwd, 'story-bible', 'locations.md'),
      '# Locations\n\n## Lowhaven Quay\n- **Layout:** Basalt pier\n',
      'utf8'
    );

    const config = {
      ...getDefaultConfig(),
      projectTitle: 'API Test',
      groqApiKey: 'gsk_mock',
      apiTier: 'paid',
      cooldownSeconds: 0
    };
    await saveConfig(config, cwd);

    const groqClient = {
      quotaManager: { recordGenerationEnd() {}, isPaidTier: () => true, getDashboardData: async () => ({ tier: 'paid', isPaid: true, models: [] }) },
      chatCompletion: async () => '## Warden Pell\n- **Role & Alignment:** Excise officer\n- **Physical Description:** Not specified by author'
    };

    const ideServer = createIdeServer({
      cwd,
      config,
      groqClient,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: { current: { id: 'c1' }, init: async () => {}, getCurrentSessionState: () => ({ id: 'c1', turns: [] }), listArchivedSessions: async () => [] },
      runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] }),
      webDistPath: null
    });

    await new Promise((resolve) => ideServer.server.listen(0, '127.0.0.1', resolve));
    try {
      const treeRes = await makeHttpRequest(ideServer.server, 'GET', '/api/tree');
      assert.equal(treeRes.status, 200);
      assert.equal(treeRes.json.characters.entries.length, 1);
      assert.equal(treeRes.json.characters.entries[0].name, 'Maren Solis');
      assert.equal(treeRes.json.locations.entries[0].name, 'Lowhaven Quay');

      const genRes = await makeHttpRequest(ideServer.server, 'POST', '/api/bible/entity/generate', {
        kind: 'characters',
        name: 'Warden Pell',
        description: 'Harbour excise officer'
      });
      assert.equal(genRes.status, 200);
      assert.ok(genRes.json.draft.includes('## Warden Pell'));

      const saveRes = await makeHttpRequest(ideServer.server, 'PUT', '/api/bible/entity', {
        kind: 'characters',
        originalName: '',
        content: genRes.json.draft
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.json.name, 'Warden Pell');

      const readRes = await makeHttpRequest(ideServer.server, 'GET', '/api/bible/entity?kind=characters&name=Warden%20Pell');
      assert.equal(readRes.status, 200);
      assert.ok(readRes.json.content.includes('Excise officer'));

      const delRes = await makeHttpRequest(ideServer.server, 'DELETE', '/api/bible/entity?kind=characters&name=Warden%20Pell');
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.deletedName, 'Warden Pell');

      const finalRaw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
      assert.ok(finalRaw.includes('Maren Solis'));
      assert.ok(!finalRaw.includes('Warden Pell'));
    } finally {
      await ideServer.close();
    }
  });

  it('4: ChapterWizardManager enters progressive plan_review, runs questions after approval, queues all beats async, flags stale later beats, and accepts all to summarize', async () => {
    const cwd = await makeTempDir('qb-wiz-');
    tmpDirs.push(cwd);

    const config = {
      ...getDefaultConfig(),
      projectTitle: 'Wizard Test Novel',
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

    const calls = [];
    const groqClient = {
      quotaManager: {
        recordGenerationEnd() {},
        isPaidTier: () => true,
        enforceGenerationCooldown: async () => 0
      },
      chatCompletion: async ({ workflow, messages }) => {
        const userText = messages[messages.length - 1].content;
        calls.push({ workflow, userText });
        if (workflow === 'PLAN_CHAPTER_HEADER') {
          return `# Chapter 1: Low Tide\n\n## Chapter Summary\nMaren and Vance launch at dawn.\n\n## Chapter Instructions\nTactile maritime tension.`;
        }
        if (workflow === 'PLAN_CHAPTER_BEAT') {
          await new Promise((r) => setTimeout(r, 25));
          const m = userText.match(/OBJECTIVE FOR BEAT (\d+)/);
          const n = m ? m[1] : '1';
          return `### Beat ${n}: Scene ${n}\n- **Characters:** Maren, Vance\n- **Setting:** Quay\n- **Beat Outline:**\n1. Beat ${n} action happens.\n- **Author's Notes:** Keep taut.\n- **Beat Instructions:** Clipped rhythm.`;
        }
        if (workflow === 'PLAN_BEAT_QUESTIONS') {
          return `# Chapter Plan Clarifications: Low Tide\n\n### Beat 1: Scene 1\n- **Q1:** Does Maren keep the lantern unlit?\n  **Answer:** `;
        }
        if (workflow === 'WRITE_BEAT' || workflow === 'EDIT_BEAT') {
          await new Promise((r) => setTimeout(r, 30));
          const m = userText.match(/ACTIVE BEAT TO WRITE:\s*Beat (\d+)/) || userText.match(/Beat (\d+)/);
          const n = m ? m[1] : '1';
          return `Prose draft for beat ${n} with cold salt spray along the basalt pilings.`;
        }
        if (workflow === 'CONDENSE_BEAT' || workflow === 'CONDENSE_BEAT_PROSE') {
          return `- **Facts & Milestones:** Condensed milestone.\n- **Key Dialogue & Interactions:** Brief exchange.\n- **Sensory & Atmospheric Anchors:** Cold brine.`;
        }
        if (workflow === 'CHAPTER_SUMMARY') {
          return `Canonical summary of Chapter 1: Maren and Vance launch at dawn.`;
        }
        if (workflow === 'UPDATE_STORY_SO_FAR') {
          return `- **Facts & Milestones:** Launched at dawn.\n- **End State:** At sea.`;
        }
        return 'Mock output.';
      }
    };

    const events = [];
    const wiz = new ChapterWizardManager({
      cwd,
      getConfig: () => config,
      groqClient,
      vectorStore: null,
      embedder: null,
      reranker: null,
      conversationMgr: null,
      broadcast: (evt, data) => events.push({ evt, data }),
      performSync: async () => ({ hasChanges: false })
    });

    try {
      await wiz.startWizard({ chapterNum: 1, mode: 'new' });
      await wiz.submitFoundation({ title: 'Low Tide', events: 'Launch at dawn', notes: 'No shouting' });
      await wiz.submitBeatInput({ beatNum: 1, events: 'Maren checks the rope', notes: 'Keep quiet' });
      await wiz.submitBeatInput({ beatNum: 2, events: 'Vance boards with satchel', notes: '' });
      const finished = await wiz.finishChapterPlan({ currentBeatNum: 3, events: 'They cast off', notes: '' });

      // Progressive Plan Review: immediately enters plan_review without blocking!
      assert.equal(finished.phase, 'plan_review');
      assert.equal(finished.beats.length, 3);
      assert.equal(finished.isNewChapter, true);

      // Wait for background plan jobs to finish
      for (let i = 0; i < 60; i++) {
        const st = wiz.getState();
        const busyPlan =
          st.foundation.status === 'queued' ||
          st.foundation.status === 'generating' ||
          st.beats.some((b) => b.planStatus === 'queued' || b.planStatus === 'generating');
        if (!busyPlan) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // Edit Beat 1 plan before approving for questions
      wiz.updateBeatPlanDraft({
        beatNum: 1,
        content: wiz.getState().beats[0].planDraft.replace('Beat 1 action happens.', 'Maren checks the brass compass carefully.')
      });

      let qState = await wiz.approvePlanForQuestions();
      assert.equal(qState.phase, 'clarifications');
      await wiz._waitForQueueIdle();
      qState = wiz.getState();
      assert.equal(qState.clarifications.items.length, 1);
      const qCall = calls.find((c) => c.workflow === 'PLAN_BEAT_QUESTIONS');
      assert.ok(qCall && qCall.userText.includes('brass compass'), 'Questions must incorporate author plan edits');

      const planCallsBeforeWrite = calls.filter((c) => c.workflow === 'PLAN_CHAPTER_BEAT' || c.workflow === 'PLAN_CHAPTER_HEADER').length;
      const writingState = await wiz.submitClarifications({
        items: [{ id: qState.clarifications.items[0].id, answer: 'Yes, lantern stays hooded.' }]
      });
      assert.equal(writingState.phase, 'writing');
      const planCallsAfterWrite = calls.filter((c) => c.workflow === 'PLAN_CHAPTER_BEAT' || c.workflow === 'PLAN_CHAPTER_HEADER').length;
      assert.equal(planCallsAfterWrite, planCallsBeforeWrite, 'Submitting clarifications must NOT regenerate the plan');

      const savedPlan = await fs.readFile(path.join(cwd, 'project', 'chapter-01', 'plan.md'), 'utf8');
      assert.ok(savedPlan.includes('Yes, lantern stays hooded.'));

      // Wait for ALL 3 beats to auto-generate sequentially in the backend (no per-beat Accept!)
      for (let i = 0; i < 80; i++) {
        const st = wiz.getState();
        if (st.beats.every((b) => b.writeStatus === 'ready')) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      const midState = wiz.getState();
      assert.equal(midState.beats[0].writeStatus, 'ready');
      assert.equal(midState.beats[1].writeStatus, 'ready');
      assert.equal(midState.beats[2].writeStatus, 'ready', 'All beats should auto-generate asynchronously in Write Beats');

      // Verify .condensed/ does NOT have Beat 1 prose yet before Accept All
      const preCondensed = await fs.readFile(path.join(cwd, '.condensed', 'chapters', 'chapter-01', 'chapter-so-far.md'), 'utf8');
      assert.ok(!preCondensed.includes('Prose draft for beat 1'));

      // Editing Beat 1 should flag later beats (2+) stale and expose staleLaterFromBeat
      const edited = wiz.updateBeatWriteDraft({
        beatNum: 1,
        content: 'Edited prose for beat 1 where Maren drops the brass compass.'
      });
      assert.equal(edited.staleLaterFromBeat, 2);
      assert.equal(edited.beats[1].staleContinuity, true);
      assert.equal(edited.beats[2].staleContinuity, true);

      // Accept All & Finish Chapter persists all beats + generates summary + updates story-so-far
      const completed = await wiz.acceptAllAndFinishChapter({
        drafts: {
          1: 'Edited prose for beat 1 where Maren drops the brass compass.',
          2: edited.beats[1].writeDraft,
          3: edited.beats[2].writeDraft
        }
      });
      assert.equal(completed.phase, 'completed');
      assert.equal(completed.summaryStatus, 'ready');

      const chapterMd = await fs.readFile(path.join(cwd, 'project', 'chapter-01', 'chapter.md'), 'utf8');
      assert.ok(chapterMd.includes('drops the brass compass'));
      assert.ok(chapterMd.includes('Prose draft for beat 2'));
      assert.ok(chapterMd.includes('Prose draft for beat 3'));
      const summaryMd = await fs.readFile(path.join(cwd, 'project', 'chapter-01', 'summary.md'), 'utf8');
      assert.ok(summaryMd.includes('Canonical summary of Chapter 1'));
      const storySoFar = await fs.readFile(path.join(cwd, '.condensed', 'story-so-far.md'), 'utf8');
      assert.ok(storySoFar.includes('Launched at dawn'));
    } finally {
      wiz.dispose();
    }
  });
});
