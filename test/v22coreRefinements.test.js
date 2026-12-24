import http from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  loadConfig,
  validateAndSaveConfigUpdate,
  buildInstructionsContent
} from '../src/config/configManager.js';
import {
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  upsertChapterOriginalNotes,
  upsertBeatOriginalNotes
} from '../src/parsers/planParser.js';
import {
  runPlanChapterWorkflow,
  runEditSingleBeatPlanWorkflow
} from '../src/workflows/planChapter.js';
import { runWriteChapterWorkflow, runContinuityCritic } from '../src/workflows/writeChapter.js';
import { GroqClient } from '../src/llm/groqClient.js';
import {
  computeCompactDiff,
  extractProfileSection,
  extractRecentExactChanges,
  parseExistingLogEntries,
  EMPTY_LOG_PLACEHOLDER,
  learnFromAuthorChange,
  loadAuthorTasteProfile,
  retrieveAuthorTasteContext,
  AUTHOR_TASTE_REL_PATH
} from '../src/config/tasteManager.js';
import { determineSourceMetadata, chunkDocument } from '../src/rag/chunker.js';
import { WRITE_BEAT_SYSTEM_PROMPT, PLAN_CHAPTER_SYSTEM_PROMPT } from '../src/llm/prompts.js';
import { isIntendedFreeTierFile, getTrackedFiles } from '../src/rag/fileSync.js';
import { QuotaManager } from '../src/llm/quotaManager.js';
import { WebUiAdapter } from '../src/server/webUiAdapter.js';
import { createIdeServer } from '../src/server/server.js';
import { getWorkspaceTree } from '../src/server/workspaceService.js';

test('1. Balanced mode lock: validateAndSaveConfigUpdate & WebUiAdapter disallow creativity overrides', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-bal-'));
  try {
    const saved = await validateAndSaveConfigUpdate(tmpDir, {
      groqApiKey: 'gsk_test_1234567890',
      skipProbe: true,
      projectTitle: 'Harbor Fog',
      writingStyle: 'Sparse, tactile third-person limited.',
      autoEnhanceStyle: false,
      defaultPlanningCreativity: 'highly expressive',
      generation: { planningCreativity: 'off' }
    });

    assert.equal(saved.config.defaultPlanningCreativity, 'balanced');
    assert.equal(saved.config.generation.planningCreativity, 'balanced');
    assert.equal(saved.config.generation.temperaturePlan, 0.1);
    assert.equal(saved.config.generation.enableTasteLearning, true);

    const loaded = await loadConfig(tmpDir);
    assert.equal(loaded.generation.planningCreativity, 'balanced');
    assert.equal(loaded.generation.temperaturePlan, 0.1);

    // WebUiAdapter always sets allowCreativityChange: false
    const emitted = [];
    const adapter = new WebUiAdapter({
      sessionId: 's1',
      emit: (evt, data) => emitted.push({ evt, data }),
      config: loaded,
      cwd: tmpDir
    });
    const revPromise = adapter.reviewDraft({
      draftContent: 'Draft text',
      allowCreativityChange: true
    });
    const req = emitted.find((e) => e.evt === 'review:request');
    assert.equal(req.data.allowCreativityChange, false);
    adapter.resolveRequest(req.data.requestId, { action: 'accept', content: 'Draft text' });
    await revPromise;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('2. Author original notes store ONLY pasted instructions (not outline), enforce deterministic beat planning, and never trigger taste learning in /plan', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-notes-'));
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    const instrDoc = buildInstructionsContent({
      projectTitle: 'River Song',
      writingStyle: 'Keep dialogue clipped and unsentimental.',
      enhancedWritingStyle: 'Poetic river imagery.'
    });
    assert.match(instrDoc, /Author Stated Preferences \(Original Instructions — Higher Precedence\)/);
    assert.match(instrDoc, /Author Original Notes > Learned Taste > AI Instructions/);

    // Verify parser + upserter helpers
    const baseHeader = '# Chapter 1: Low Tide\n\n## Chapter Summary\nSummary.\n\n## Chapter Instructions\nAI tone.\n\n## Beats\n';
    const withChNotes = upsertChapterOriginalNotes(baseHeader, 'Keep Debu guarded; do not reveal the letter.');
    const parsedCh = parseChapterPlanHeader(withChNotes);
    assert.equal(parsedCh.authorOriginalNotes, 'Keep Debu guarded; do not reveal the letter.');
    assert.equal(parsedCh.chapterInstructions, 'AI tone.');

    const baseBeat = '### Beat 1: Pier\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu arrives.\n- **Author\'s Notes:** Quiet.\n- **Beat Instructions:** Spare.';
    const withBeatNotes = upsertBeatOriginalNotes(baseBeat, 'Verbatim line: "Not tonight."');
    const parsedBeats = parseBeatsFromPlan(`${withChNotes}\n${withBeatNotes}`);
    assert.equal(parsedBeats.length, 1);
    assert.equal(parsedBeats[0].authorOriginalNotes, 'Verbatim line: "Not tonight."');
    assert.equal(parsedBeats[0].instructions, 'Spare.');

    // Interactive /plan 1: Step 0 gets OUTLINE, Step 1 gets INSTRUCTIONS.
    // Verify Author's Original Notes stores ONLY Step 1 instructions (not Step 0 outline),
    // and verify deterministic zero-hallucination prompt + no LEARN_AUTHOR_TASTE during planning.
    const capturedPrompts = [];
    let tasteCalledInPlan = false;

    const textResponses = [
      'OUTLINE_ONLY_CH_EVENT: Debu walks to the river pier.', // chEvents (outline)
      'INSTR_ONLY_CH: Keep tone spare and tense.', // chNotes (instructions)
      'OUTLINE_ONLY_BEAT_EVENT: Debu ties the rope and looks upstream.', // beat 1 events (outline)
      'INSTR_ONLY_BEAT: Preserve line "Not tonight." verbatim.' // beat 1 notes (instructions)
    ];
    let textIdx = 0;

    const mockUi = {
      isCli: false,
      isInteractive: true,
      signal: null,
      notify() {},
      emitMeta() {},
      printPreview() {},
      spinner() {
        return { start() { return this; }, succeed() { return this; }, warn() { return this; }, fail() { return this; }, stop() { return this; }, text: '' };
      },
      async promptText() {
        return textResponses[textIdx++] ?? '';
      },
      async editDocument({ content }) {
        return { submitted: true, content: textResponses[textIdx++] ?? content ?? '' };
      },
      async reviewDraft({ draftContent }) {
        return { action: 'accept', content: draftContent };
      },
      async select({ choices = [] }) {
        const finishChoice = choices.find((c) => c.value === 'finish');
        return finishChoice ? finishChoice.value : choices[0]?.value;
      },
      async confirm() { return false; },
      createCooldownHandler() { return async () => {}; },
      createStreamSink() { return { push() {}, end() {} }; }
    };

    await runPlanChapterWorkflow({
      chapterArg: 1,
      cwd: tmpDir,
      ui: mockUi,
      groqClient: {
        chatCompletion: async ({ workflow, temperature, messages }) => {
          if (workflow === 'LEARN_AUTHOR_TASTE') {
            tasteCalledInPlan = true;
          }
          if (workflow === 'PLAN_CHAPTER_HEADER') {
            return '# Chapter 1: Low Tide\n\n## Chapter Summary\nDebu ties the boat.\n\n## Chapter Instructions\nSpare.';
          }
          if (workflow === 'PLAN_CHAPTER_BEAT') {
            capturedPrompts.push({ temperature, system: messages[0].content, user: messages[1].content });
            return `### Beat 1: Pier\n- **Characters:** Debu\n- **Setting:** Wet Pier\n- **Beat Outline:**\n1. Debu steps onto the plank.\n2. Debu to Padma (flatly): "Not tonight."\n- **Author's Notes:** Guarded.\n- **Beat Instructions:** Tight.`;
          }
          return '- **Facts & Milestones:** Debu steps onto plank.\n- **Key Dialogue & Interactions:** Debu to Padma: "Not tonight."\n- **Sensory & Atmospheric Anchors:** Wet wood.';
        }
      },
      vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
      embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
      reranker: { rerank: async () => [] },
      config: {
        editor: 'none',
        cooldownSeconds: 0,
        writingStyle: 'Clipped, unvarnished sentences.',
        enhancedWritingStyle: 'Polished prose.',
        models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' }
      }
    });

    assert.equal(tasteCalledInPlan, false, 'Planning must not trigger taste learning');
    assert.equal(capturedPrompts.length, 1);
    assert.equal(capturedPrompts[0].temperature, 0.1);
    assert.match(capturedPrompts[0].system, /AUTHOR'S ORIGINAL INSTRUCTIONS PRECEDENCE/);
    assert.match(capturedPrompts[0].system, /DETERMINISTIC BEAT OUTLINE \(COMPLETE SCENE BLUEPRINT, ZERO HALLUCINATION\)/);
    assert.match(capturedPrompts[0].user, /Events & Dialogues As & How They Occur/i);
    assert.match(capturedPrompts[0].user, /Strict Zero-Invention \/ Zero Hallucination/i);
    assert.match(capturedPrompts[0].user, /<author_original_instructions>/);
    assert.match(capturedPrompts[0].user, /INSTR_ONLY_CH: Keep tone spare and tense\./);
    assert.match(capturedPrompts[0].user, /INSTR_ONLY_BEAT: Preserve line "Not tonight\." verbatim\./);

    const savedPlan = await fs.readFile(path.join(tmpDir, 'project', 'chapter-01', 'plan.md'), 'utf8');
    const savedHeader = parseChapterPlanHeader(savedPlan);
    const savedBeats = parseBeatsFromPlan(savedPlan);
    assert.equal(savedHeader.authorOriginalNotes, 'INSTR_ONLY_CH: Keep tone spare and tense.');
    assert.equal(savedHeader.authorOriginalNotes.includes('OUTLINE_ONLY_CH_EVENT'), false);
    assert.equal(savedBeats[0].authorOriginalNotes, 'INSTR_ONLY_BEAT: Preserve line "Not tonight." verbatim.');
    assert.equal(savedBeats[0].authorOriginalNotes.includes('OUTLINE_ONLY_BEAT_EVENT'), false);
  } finally {
    process.stdin.isTTY = origIsTTY;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('3. Taste learning: noise gate, .quillbot/author-taste.md update, RAG metadata, and prompt injection', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-taste-'));
  try {
    // 3a. Noise gate skips trivial diffs
    const trivial = computeCompactDiff('Debu walked to the river.', 'Debu walked to the river!');
    assert.equal(trivial.changedWords, 0);

    let llmCalls = 0;
    const mockGroq = {
      chatCompletion: async ({ workflow }) => {
        llmCalls++;
        assert.equal(workflow, 'LEARN_AUTHOR_TASTE');
        return JSON.stringify({
          shouldRecord: true,
          intent: 'Keep emotional tension implicit through physical action instead of explicit exposition.',
          tasteLesson: 'Strip explanatory emotional adjectives and anchor dread in concrete physical gestures.',
          updatedProfileMarkdown: `### Creative Intent & Narrative Direction
- Convey dread through physical restraint rather than explaining feelings.

### Prose, Diction & Dialogue Taste
- Prefer short, concrete physical verbs over ornamental modifiers.

### Pacing & Structural Preferences
- End beats on a sharp physical stillness.

### Avoidances & Anti-Patterns
- Avoid explaining a character's internal sadness directly.`
        });
      }
    };

    const skippedRes = await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: mockGroq,
      sourcePath: 'project/chapter-01/chapter.md',
      changeKind: 'ide_save',
      beforeContent: 'Debu walked down to the boat.',
      afterContent: 'Debu walked slowly down to the boat.'
    });
    assert.equal(skippedRes.learned, false);
    assert.equal(skippedRes.reason, 'below_threshold');
    assert.equal(llmCalls, 0);

    // 3b. Substantial edit triggers learning and writes .quillbot/author-taste.md
    const learnedRes = await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: mockGroq,
      sourcePath: 'project/chapter-01/chapter.md',
      changeKind: 'beat_prose_review_edit',
      beforeContent: 'Debu felt an overwhelming wave of bitter sorrow and existential dread as he stared gloomily at the dark, menacing river waters.',
      afterContent: 'Debu knelt by the gunwale, testing the wet hemp with his thumb until the fibers bit his skin. He did not look up.'
    });
    assert.equal(learnedRes.learned, true);
    assert.equal(llmCalls, 1);

    const profile = await loadAuthorTasteProfile(tmpDir);
    assert.match(profile, /Convey dread through physical restraint/);
    assert.match(profile, /Avoid explaining a character's internal sadness directly/);

    // 3c. RAG chunker + fileSync track .quillbot/author-taste.md on both Free & Paid tiers
    assert.deepEqual(determineSourceMetadata(AUTHOR_TASTE_REL_PATH), {
      source_type: 'author-taste',
      authority_tier: 4,
      chapter_num: 0
    });
    assert.equal(isIntendedFreeTierFile(AUTHOR_TASTE_REL_PATH), true);
    const trackedFree = await getTrackedFiles(tmpDir, { apiTier: 'free' });
    assert.ok(trackedFree.includes(AUTHOR_TASTE_REL_PATH));

    // 3d. Workspace tree exposes authorTasteFile under Prose Directives
    const tree = await getWorkspaceTree(tmpDir, { apiTier: 'free' });
    assert.ok(tree.authorTasteFile);
    assert.equal(tree.authorTasteFile.path, '.quillbot/author-taste.md');
    assert.equal(tree.authorTasteFile.authorityTier, 4);

    // 3e. retrieveAuthorTasteContext merges compact profile + RAG chunks
    const tasteCtx = await retrieveAuthorTasteContext({
      queryText: 'Debu river scene',
      cwd: tmpDir,
      vectorStore: {
        hybridSearch: async ({ sourceTypes, authorityTiers }) => {
          assert.deepEqual(sourceTypes, ['author-taste']);
          assert.deepEqual(authorityTiers, [4]);
          return [{ source_type: 'author-taste', authority_tier: 4, source_path: '.quillbot/author-taste.md', text: 'Taste Lesson: Strip melodrama.' }];
        }
      },
      embedder: { embedQuery: async () => [0.1] },
      reranker: { rerank: async ({ candidates }) => candidates },
      config: { apiTier: 'free' }
    });
    assert.match(tasteCtx.xml, /<learned_author_taste>/);
    assert.match(tasteCtx.xml, /Convey dread through physical restraint/);
    assert.match(tasteCtx.xml, /Strip melodrama/);

    // 3f. writeChapter injects <learned_author_taste> and triggers taste learning on review retry feedback
    const ch1Dir = path.join(tmpDir, 'project', 'chapter-01');
    await fs.mkdir(ch1Dir, { recursive: true });
    await fs.writeFile(
      path.join(ch1Dir, 'plan.md'),
      `# Chapter 1: Pier\n\n## Beats\n\n### Beat 1: Mooring\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu ties the skiff.\n- **Author's Notes:** Restrained.\n- **Beat Instructions:** Minimal.\n`,
      'utf8'
    );

    let capturedWriteUserPrompt = '';
    let attempt = 0;
    let writeReviewStep = 0;
    const mockWriteUi = {
      isCli: false,
      isInteractive: true,
      signal: null,
      notify() {},
      emitMeta() {},
      printPreview() {},
      spinner() {
        return { start() { return this; }, succeed() { return this; }, warn() { return this; }, fail() { return this; }, stop() { return this; }, text: '' };
      },
      async promptText() { return ''; },
      async editDocument({ content }) { return { submitted: true, content: content || '' }; },
      async reviewDraft({ draftContent }) {
        writeReviewStep++;
        if (writeReviewStep === 1) {
          return {
            action: 'retry',
            content: draftContent,
            feedback: 'Cut all emotional adjectives.'
          };
        }
        return { action: 'accept', content: draftContent };
      },
      async select({ choices = [] }) { return choices[0]?.value; },
      async confirm() { return false; },
      createCooldownHandler() { return async () => {}; },
      createStreamSink() { return { push() {}, end() {} }; }
    };

    await runWriteChapterWorkflow({
      chapterArg: '1 1',
      cwd: tmpDir,
      ui: mockWriteUi,
      groqClient: {
        streamChatCompletion: async ({ messages }) => {
          attempt++;
          capturedWriteUserPrompt = messages[1].content;
          return attempt === 1
            ? 'Debu felt deeply sorrowful as he tied the boat.'
            : 'Debu knotted the wet hemp twice and stepped back.';
        },
        chatCompletion: async ({ workflow }) => {
          if (workflow === 'LEARN_AUTHOR_TASTE') {
            llmCalls++;
            return JSON.stringify({
              shouldRecord: true,
              intent: 'Eliminate explicit emotional labeling in prose.',
              tasteLesson: 'Never state emotions with adjectives; show physical actions.',
              updatedProfileMarkdown: '### Avoidances & Anti-Patterns\n- Cut emotional adjectives.'
            });
          }
          return '- **Facts & Milestones:** Debu tied the boat.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Wet hemp.';
        }
      },
      vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
      embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
      reranker: { rerank: async () => [] },
      config: {
        editor: 'none',
        cooldownSeconds: 0,
        generation: { enableContinuityCritic: false, enableTasteLearning: true },
        models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' }
      }
    });

    assert.match(capturedWriteUserPrompt, /<learned_author_taste>/);
    assert.ok(llmCalls >= 2, 'Retry feedback in writeChapter should trigger LEARN_AUTHOR_TASTE');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('4. Server PUT /api/file debounced taste learning triggers ONLY on chapter.md edits (never plan.md or story-bible)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-srv-taste-'));
  let srv;
  try {
    await fs.mkdir(path.join(tmpDir, 'project', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'story-bible'), { recursive: true });
    const relChapter = 'project/chapter-01/chapter.md';
    const relPlan = 'project/chapter-01/plan.md';
    const relBible = 'story-bible/characters.md';
    await fs.writeFile(
      path.join(tmpDir, relChapter),
      '<!-- BEAT 1 -->\nDebu stood at the wooden pier watching the mist drift slowly across the quiet river.',
      'utf8'
    );
    await fs.writeFile(path.join(tmpDir, relPlan), '# Chapter 1\n\n## Beats\n', 'utf8');
    await fs.writeFile(path.join(tmpDir, relBible), '# Characters\n\n## Debu\nFerryman.', 'utf8');

    let tasteLearnedCalls = 0;
    const fakeGroq = {
      chatCompletion: async ({ workflow }) => {
        if (workflow === 'LEARN_AUTHOR_TASTE') {
          tasteLearnedCalls++;
          return JSON.stringify({
            shouldRecord: true,
            intent: 'Sharpen sensory concrete nouns and remove passive filler.',
            tasteLesson: 'Prefer brisk active verbs in opening scene sentences.',
            updatedProfileMarkdown: '### Prose, Diction & Dialogue Taste\n- Use brisk active verbs.'
          });
        }
        return '';
      },
      quotaManager: new QuotaManager({ apiTier: 'free' }, tmpDir)
    };

    srv = createIdeServer({
      cwd: tmpDir,
      config: {
        apiTier: 'free',
        models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
        generation: { enableTasteLearning: true }
      },
      groqClient: fakeGroq,
      vectorStore: null,
      embedder: null,
      reranker: null,
      runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0, omittedCount: 0, omittedFiles: [] }),
      tasteDebounceMs: 40
    });

    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Editing story-bible/*.md must NEVER trigger taste learning (even on autosave)
    await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: relBible,
        reason: 'autosave',
        content: '# Characters\n\n## Debu\nVeteran ferryman who knows every current, sandbar, and toll booth along the northern river bend.',
        sync: false
      })
    });
    // Manual save of chapter.md must NOT silently burn LLM tokens (emits taste:suggest instead)
    await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: relChapter,
        reason: 'manual',
        content: '<!-- BEAT 1 -->\nDebu hauled the cedar skiff ashore beside the rusted iron ring through the cold salt fog.',
        sync: false
      })
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(tasteLearnedCalls, 0, 'Manual saves and story-bible edits must not silently burn taste LLM calls');

    // Read chapter.md first (sets baseline)
    const getRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(relChapter)}`);
    assert.equal(getRes.status, 200);

    // Autosave substantial edit to chapter.md (> 8 words changed) -> debounced autonomous taste learning
    const putRes = await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: relChapter,
        reason: 'autosave',
        content: '<!-- BEAT 1 -->\nDebu hauled the cedar skiff ashore, lashed the frayed hemp line twice around the rusted iron ring, and listened intently for approaching oars upstream through the cold salt fog.',
        sync: false
      })
    });
    assert.equal(putRes.status, 200);

    // Wait for debounced learning
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(tasteLearnedCalls, 1);

    // Autosave substantial edit to plan.md (> 8 words changed) -> debounced planning taste learning
    await fetch(`${baseUrl}/api/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: relPlan,
        reason: 'autosave',
        content: '# Chapter 1\n\n## Beats\n\n### Beat 1: New Outline\n1. Debu arrives at dawn carrying a coiled hemp rope and lantern across the slick stone.',
        sync: false
      })
    });
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(tasteLearnedCalls, 2);

    const tasteFile = await fs.readFile(path.join(tmpDir, AUTHOR_TASTE_REL_PATH), 'utf8');
    assert.match(tasteFile, /Use brisk active verbs/);
  } finally {
    if (srv) await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('5. Unified daily quota percentage bar handles 100%, TPD bottleneck, 0% floor, and Paid uncapped', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-quota-'));
  try {
    const qmFree = new QuotaManager({
      apiTier: 'free',
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' }
    }, tmpDir);

    const fresh = await qmFree.getDashboardData(tmpDir);
    assert.equal(fresh.dailyRemainingPct, 100);
    assert.equal(fresh.isUncapped, false);

    // Consume 150,000 / 200,000 TPD on 120b (25% left), RPD at 999 / 1000 (99.9% left)
    await qmFree.recordHeaders('openai/gpt-oss-120b', {
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '8000',
      'x-ratelimit-limit-requests': '1000',
      'x-ratelimit-remaining-requests': '999'
    }, { total_tokens: 150000 }, tmpDir);

    const partial = await qmFree.getDashboardData(tmpDir);
    assert.equal(partial.dailyRemainingPct, 25);
    assert.equal(partial.bottleneckMetric, 'TPD');
    assert.equal(partial.bottleneckModel, 'openai/gpt-oss-120b');

    // Exhaust remaining TPD -> clamps at 0%
    await qmFree.recordHeaders('openai/gpt-oss-120b', {}, { total_tokens: 80000 }, tmpDir);
    const exhausted = await qmFree.getDashboardData(tmpDir);
    assert.equal(exhausted.dailyRemainingPct, 0);

    // Paid tier is always 100% and isUncapped: true
    const qmPaid = new QuotaManager({
      apiTier: 'paid',
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' }
    }, tmpDir);
    const paidDash = await qmPaid.getDashboardData(tmpDir);
    assert.equal(paidDash.dailyRemainingPct, 100);
    assert.equal(paidDash.isUncapped, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('6. Exact categorized author changes: last-3 cap, retry-feedback exclusion, RAG chunk scoping, legacy migration & style instructions', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-exact-taste-'));
  try {
    // 6a. Legacy flat author-taste.md parses seamlessly under writing scope and remains excluded from planning scope
    const legacyPath = path.join(tmpDir, AUTHOR_TASTE_REL_PATH);
    await fs.mkdir(path.dirname(legacyPath), { recursive: true });
    await fs.writeFile(
      legacyPath,
      `# Author Taste & Creative Intent Profile

## Learned Taste Profile
### Prose, Diction & Dialogue Taste
- Keep dialogue clipped and unvarnished.

## Edit Lessons Log
### [2026-12-01] project/chapter-01/chapter.md
- **Trying to Achieve:** Cut purple prose.
- **Taste Lesson:** Prefer physical gestures over adjectives.
`,
      'utf8'
    );
    const legacyWriting = await retrieveAuthorTasteContext({ cwd: tmpDir, scope: 'writing' });
    const legacyPlanning = await retrieveAuthorTasteContext({ cwd: tmpDir, scope: 'planning' });
    assert.match(legacyWriting.profileText, /Keep dialogue clipped/);
    assert.equal(legacyPlanning.profileText, '');

    // Remove legacy file to test fresh dual-scope creation & last-3 exact changes
    await fs.rm(legacyPath, { force: true });

    let callCount = 0;
    const mockGroq = {
      chatCompletion: async ({ messages }) => {
        callCount++;
        const userMsg = messages[1].content;
        if (/Taste Scope: planning/i.test(userMsg)) {
          return JSON.stringify({
            shouldRecord: true,
            intent: 'Keep beat plans strictly chronological with zero ornamental speculation.',
            tasteLesson: 'Plan beats as tight numbered physical steps and crisp dialogue tags.',
            exactChanges: [
              { category: 'Structure', before: 'Fake quoted plan', after: 'Should be stripped because no diff' }
            ],
            updatedProfileMarkdown: '#### Scene Structure & Beat Granularity\n- Number every step chronologically with strict dialogue tags.'
          });
        }
        return JSON.stringify({
          shouldRecord: true,
          intent: `Edit pass #${callCount} tightening voice and imagery.`,
          tasteLesson: `Lesson #${callCount}: keep dialogue sharp and imagery grounded.`,
          exactChanges: [
            {
              category: 'Dialogue',
              before: `"I do not want to leave yet, please wait," Mira said softly pass #${callCount}.`,
              after: `"Wait." Mira stayed by the door #${callCount}.`
            },
            {
              category: 'Imagery',
              before: `The weeping velvet sky bled sorrow across pass #${callCount}.`,
              after: `Rain ticked against the tin awning #${callCount}.`
            }
          ],
          updatedProfileMarkdown: `#### Prose, Diction & Dialogue Taste\n- Use clipped dialogue and grounded sensory verbs (rev ${callCount}).`
        });
      }
    };

    // Record 4 diff-backed writing edits -> only the latest 3 should appear in recentChanges
    for (let i = 1; i <= 4; i++) {
      const res = await learnFromAuthorChange({
        cwd: tmpDir,
        groqClient: mockGroq,
        sourcePath: `project/chapter-0${i}/chapter.md`,
        changeKind: 'ide_save',
        scope: 'writing',
        beforeContent: `Before line ${i} with enough differing words to exceed threshold cleanly in test run ${i}.`,
        afterContent: `After sharper concrete prose replacement ${i} with crisp active action and clean dialogue ${i}.`
      });
      assert.equal(res.learned, true);
      assert.equal(res.exactChanges.length, 2);
      assert.equal(res.exactChanges[0].category, 'Dialogue');
      assert.equal(res.exactChanges[1].category, 'Imagery');
    }

    // Record a writing retry-feedback-only event (no diff) -> must NOT enter last-3 exact changes list
    const retryWriteRes = await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: mockGroq,
      sourcePath: 'project/chapter-04/chapter.md',
      changeKind: 'beat_prose_retry_feedback',
      scope: 'writing',
      feedbackText: 'Make dialogue interruptions more abrupt and cut exposition.'
    });
    assert.equal(retryWriteRes.learned, true);
    assert.equal(retryWriteRes.exactChanges.length, 0);

    // Record a planning retry-feedback event -> stored strictly under ## Planning Taste, zero exactChanges
    const retryPlanRes = await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: mockGroq,
      sourcePath: 'project/chapter-02/plan.md',
      changeKind: 'plan_beat_retry_feedback',
      scope: 'planning',
      feedbackText: 'Break arrival and argument into explicit numbered steps.'
    });
    assert.equal(retryPlanRes.learned, true);
    assert.equal(retryPlanRes.scope, 'planning');
    assert.equal(retryPlanRes.exactChanges.length, 0);

    const savedTasteDoc = await fs.readFile(legacyPath, 'utf8');
    assert.match(savedTasteDoc, /^## Writing Taste$/m);
    assert.match(savedTasteDoc, /^## Planning Taste$/m);

    // Verify chunkDocument scopes RAG chunks accurately
    const tasteChunks = chunkDocument({ relativePath: AUTHOR_TASTE_REL_PATH, content: savedTasteDoc });
    const writingRagChunks = tasteChunks.filter((c) => c.section_title.startsWith('Writing Taste >'));
    const planningRagChunks = tasteChunks.filter((c) => c.section_title.startsWith('Planning Taste >'));
    assert.ok(writingRagChunks.length > 0);
    assert.ok(planningRagChunks.length > 0);

    // Verify writing retrieval gets last 3 diff-backed edits (passes #4, #3, #2 — NOT #1 and NOT retry-feedback-only),
    // deduplicates matching RAG chunk, excludes Planning Taste chunks, and passes WRITING TASTE ONLY
    const writingCtx = await retrieveAuthorTasteContext({
      queryText: 'Mira door rain',
      cwd: tmpDir,
      vectorStore: {
        hybridSearch: async () => [
          ...planningRagChunks,
          // Duplicate of Lesson #4 (should be deduplicated because it's already in recentChanges)
          {
            source_type: 'author-taste',
            authority_tier: 4,
            source_path: AUTHOR_TASTE_REL_PATH,
            section_title: 'Writing Taste > [2026-12-11] project/chapter-04/chapter.md',
            text: 'Taste Lesson: Lesson #4: keep dialogue sharp and imagery grounded.'
          },
          // Older Lesson #1 not in last 3 -> kept as RAG lesson
          {
            source_type: 'author-taste',
            authority_tier: 4,
            source_path: AUTHOR_TASTE_REL_PATH,
            section_title: 'Writing Taste > [2026-12-11] project/chapter-01/chapter.md',
            text: 'Taste Lesson: Lesson #1: keep dialogue sharp and imagery grounded.'
          }
        ]
      },
      embedder: { embedQuery: async () => [0.1] },
      reranker: { rerank: async ({ candidates }) => candidates },
      config: { apiTier: 'free' },
      scope: 'writing'
    });

    assert.equal(writingCtx.recentChanges.length, 3);
    assert.match(writingCtx.xml, /SCOPE: WRITING TASTE ONLY/);
    assert.match(writingCtx.xml, /Last 3 Exact Author Changes/);
    assert.match(writingCtx.xml, /\[Dialogue\] Before: .*#4\. -> After: .*#4\./);
    assert.match(writingCtx.xml, /\[Imagery\] Before: .*#2\. -> After: .*#2\./);
    assert.doesNotMatch(writingCtx.xml, /#1\./); // Older #1 not in last-3 Exact Changes
    assert.doesNotMatch(writingCtx.xml, /Plan beats as tight numbered physical steps/); // Planning taste never leaks to writing
    assert.match(writingCtx.xml, /Lesson #1: keep dialogue sharp/); // Older non-duplicate RAG chunk preserved
    assert.equal(
      writingCtx.tasteChunks.some((c) => /Lesson #4:/.test(c.text)),
      false,
      'RAG chunks duplicate of last-3 recent changes should be deduplicated'
    );

    // Verify planning retrieval gets ONLY Planning Taste and excludes Writing Taste & prose exactChanges
    const planningCtx = await retrieveAuthorTasteContext({
      queryText: 'Beat numbering steps',
      cwd: tmpDir,
      vectorStore: {
        hybridSearch: async () => tasteChunks
      },
      embedder: { embedQuery: async () => [0.1] },
      reranker: { rerank: async ({ candidates }) => candidates },
      config: { apiTier: 'free' },
      scope: 'planning'
    });

    assert.match(planningCtx.xml, /SCOPE: PLANNING TASTE ONLY/);
    assert.match(planningCtx.xml, /Number every step chronologically/);
    assert.doesNotMatch(planningCtx.xml, /Last \d+ Exact Author Changes/);
    assert.doesNotMatch(planningCtx.xml, /Rain ticked against the tin awning/);

    // Verify system prompts enforce mirroring <learned_author_taste> cleanly
    assert.match(WRITE_BEAT_SYSTEM_PROMPT, /actively mirror the author's demonstrated voice, dialogue cadence, imagery restraint/i);
    assert.match(PLAN_CHAPTER_SYSTEM_PROMPT, /scoped strictly to Planning Taste/i);
    assert.equal(extractProfileSection(savedTasteDoc, 'planning').includes('Number every step'), true);
    assert.equal(extractRecentExactChanges(savedTasteDoc, 'writing', 3).length, 3);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('7. Planning review retry feedback triggers LEARN_AUTHOR_TASTE in planning scope without sending writing taste', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-plan-retry-taste-'));
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await fs.mkdir(path.join(tmpDir, '.quillbot'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, AUTHOR_TASTE_REL_PATH),
      `# Author Taste & Creative Intent Profile

## Writing Taste
### Learned Taste Profile
#### Prose, Diction & Dialogue Taste
- WRITING_ONLY_SENTINEL: Clipped prose cadence.

### Edit Lessons Log
#### [2026-12-10] project/chapter-01/chapter.md
- **Trying to Achieve:** Writing tightening.
- **Taste Lesson:** WRITING_ONLY_LESSON.
- **Exact Changes:**
  - **[Prose]** "WRITING_ONLY_BEFORE" -> "WRITING_ONLY_AFTER"

## Planning Taste
### Learned Taste Profile
#### Scene Structure & Beat Granularity
- PLANNING_ONLY_SENTINEL: Numbered beats with explicit physical blocking.

### Edit Lessons Log
`,
      'utf8'
    );

    const ch1Dir = path.join(tmpDir, 'project', 'chapter-01');
    await fs.mkdir(ch1Dir, { recursive: true });
    const planFile = path.join(ch1Dir, 'plan.md');
    const existingPlanContent = `# Chapter 1: Pier\n\n## Chapter Summary\nArrival.\n\n## Chapter Instructions\nSpare.\n\n## Beats\n\n### Beat 1: Mooring\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu arrives.\n- **Author's Notes:** Restrained.\n- **Beat Instructions:** Minimal.\n`;
    await fs.writeFile(planFile, existingPlanContent, 'utf8');
    const existingBeats = parseBeatsFromPlan(existingPlanContent);

    let capturedPlanUserPrompt = '';
    let planningTasteLearned = false;
    let attempt = 0;

    let reviewStep = 0;
    const mockPlanUi = {
      isCli: false,
      isInteractive: true,
      signal: null,
      notify() {},
      emitMeta() {},
      printPreview() {},
      spinner() {
        return { start() { return this; }, succeed() { return this; }, warn() { return this; }, fail() { return this; }, stop() { return this; }, text: '' };
      },
      async promptText() { return ''; },
      async editDocument({ content }) { return { submitted: true, content: content || '' }; },
      async reviewDraft({ draftContent }) {
        reviewStep++;
        if (reviewStep === 1) {
          return {
            action: 'retry',
            content: draftContent,
            feedback: 'Make each beat step explicitly state posture and physical position.'
          };
        }
        return { action: 'accept', content: draftContent };
      },
      async select({ choices = [] }) { return choices[0]?.value; },
      async confirm() { return false; },
      createCooldownHandler() { return async () => {}; },
      createStreamSink() { return { push() {}, end() {} }; }
    };

    await runEditSingleBeatPlanWorkflow({
      chapterNum: 1,
      targetBeatNum: 1,
      planFile,
      chapterDir: ch1Dir,
      existingPlan: existingPlanContent,
      existingBeats,
      userGuidance: 'Debu ties the boat carefully.',
      cwd: tmpDir,
      ui: mockPlanUi,
      groqClient: {
        chatCompletion: async ({ workflow, messages }) => {
          if (workflow === 'LEARN_AUTHOR_TASTE') {
            assert.match(messages[1].content, /Taste Scope: planning/);
            planningTasteLearned = true;
            return JSON.stringify({
              shouldRecord: true,
              intent: 'Include explicit physical posture in each beat step.',
              tasteLesson: 'Anchor every beat outline step with character posture and spatial stance.',
              exactChanges: [],
              updatedProfileMarkdown: '#### Scene Structure & Beat Granularity\n- PLANNING_ONLY_SENTINEL: Numbered beats with explicit physical blocking and posture.'
            });
          }
          if (workflow === 'PLAN_BEAT') {
            attempt++;
            capturedPlanUserPrompt = messages[1].content;
            return `### Beat 1: Mooring\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu kneels and knots the hemp rope.\n- **Author's Notes:** Grounded.\n- **Beat Instructions:** Tight.`;
          }
          return '- **Facts & Milestones:** Debu kneels and ties boat.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Wet pier.';
        }
      },
      vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
      embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
      reranker: { rerank: async () => [] },
      config: {
        editor: 'none',
        cooldownSeconds: 0,
        generation: { enableTasteLearning: true },
        models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' }
      }
    });

    assert.equal(attempt >= 2, true);
    assert.equal(planningTasteLearned, true, 'Retry feedback in /plan-beat should trigger planning taste learning');
    assert.match(capturedPlanUserPrompt, /PLANNING_ONLY_SENTINEL/);
    assert.doesNotMatch(capturedPlanUserPrompt, /WRITING_ONLY_SENTINEL/);
    assert.doesNotMatch(capturedPlanUserPrompt, /WRITING_ONLY_BEFORE/);
    const updatedDoc = await fs.readFile(path.join(tmpDir, AUTHOR_TASTE_REL_PATH), 'utf8');
    assert.match(updatedDoc, /WRITING_ONLY_BEFORE/);
    assert.match(updatedDoc, /Anchor every beat outline step with character posture/);
  } finally {
    process.stdin.isTTY = origIsTTY;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('8. GroqClient.jsonCompletion & runContinuityCritic recover from 400 json_validate_failed (empty failed_generation or fenced JSON)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-json-rec-'));
  let server;
  try {
    const requests = [];
    let scenario = 'empty_failed_gen';

    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);

      if (scenario === 'empty_failed_gen') {
        if (body.response_format) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: "Failed to validate JSON. Please adjust your prompt. See 'failed_generation' for more details.",
                type: 'invalid_request_error',
                code: 'json_validate_failed',
                failed_generation: ''
              }
            })
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-rec-1',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: '<think>Checked outline steps.</think>\n```json\n{"checklist":{"planFollowed":true,"authorVisionMet":true,"instructionsFollowed":true,"grammarCorrect":true},"passed":true,"severity":"none","issues":[]}\n```'
                },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 }
          })
        );
        return;
      }

      if (scenario === 'fenced_failed_gen') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              message: 'Failed to validate JSON.',
              type: 'invalid_request_error',
              code: 'json_validate_failed',
              failed_generation: '```json\n{"checklist":{"planFollowed":true,"authorVisionMet":true,"instructionsFollowed":true,"grammarCorrect":true},"passed":true,"severity":"none","issues":[]}\n```'
            }
          })
        );
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const client = new GroqClient(
      {
        groqApiKey: 'test-key',
        groqBaseUrl: `http://127.0.0.1:${port}`,
        retryBaseDelayMs: 10,
        apiTier: 'free',
        models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' }
      },
      tmpDir
    );

    // Scenario A: 400 json_validate_failed with empty failed_generation -> fallback without response_format + 4096 max_tokens recovers cleanly
    const criticRes = await runContinuityCritic({
      beatProse: 'Debu knotted the hemp rope.',
      beat: { num: 1, title: 'Mooring', beatOutline: '1. Debu knots the hemp rope.' },
      groqClient: client
    });
    assert.equal(Boolean(criticRes.skipped), false);
    assert.equal(criticRes.passed, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].response_format, { type: 'json_object' });
    assert.equal(requests[0].max_tokens, 4096);
    assert.equal(requests[1].response_format, undefined);
    assert.ok(requests[1].max_tokens >= 4096);

    // Scenario B: 400 json_validate_failed with fenced JSON in failed_generation -> salvaged directly in 1 attempt
    scenario = 'fenced_failed_gen';
    const countBefore = requests.length;
    const salvaged = await client.jsonCompletion({
      model: 'small',
      messages: [{ role: 'user', content: 'Audit beat.' }],
      workflow: 'CONTINUITY_CRITIC'
    });
    assert.equal(salvaged.passed, true);
    assert.equal(requests.length - countBefore, 1);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('9. Legacy plan.md routing to Planning Taste, empty-log placeholder, plan review-gate edit capture & live UI sync wiring', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-plan-sync-'));
  try {
    // 9a. Legacy flat file containing both chapter.md and plan.md entries routes plan.md into ## Planning Taste
    const tasteFile = path.join(tmpDir, AUTHOR_TASTE_REL_PATH);
    await fs.mkdir(path.dirname(tasteFile), { recursive: true });
    await fs.writeFile(
      tasteFile,
      `# Author Taste & Creative Intent Profile

## Writing Taste
### Learned Taste Profile
#### Prose, Diction & Dialogue Taste
- Keep prose tight.

### Edit Lessons Log
#### [2026-12-11] project/chapter-02/chapter.md
- **Trying to Achieve:** Tighten river opening prose.
- **Taste Lesson:** Lead with concrete physical movement.

#### [2026-12-10] project/chapter-01/plan.md
- **Trying to Achieve:** Break scene into smaller beats with non-verbal cues.
- **Taste Lesson:** Sequence interactions beat by beat with explicit gestures.

## Planning Taste
### Learned Taste Profile
#### Scene Structure & Beat Granularity
- (Learns how granularly and chronologically the author structures chapter plans and beats.)

### Edit Lessons Log
`,
      'utf8'
    );

    const parsedRaw = await fs.readFile(tasteFile, 'utf8');
    const writingEntries = parseExistingLogEntries(parsedRaw, 'writing');
    const planningEntries = parseExistingLogEntries(parsedRaw, 'planning');
    assert.equal(writingEntries.length, 1);
    assert.match(writingEntries[0], /project\/chapter-02\/chapter\.md/);
    assert.equal(planningEntries.length, 1);
    assert.match(planningEntries[0], /project\/chapter-01\/plan\.md/);

    // Triggering a writing edit physically migrates the misplaced plan.md entry cleanly into ## Planning Taste
    await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: {
        chatCompletion: async () =>
          JSON.stringify({
            shouldRecord: true,
            intent: 'Sharpen dialogue exchanges.',
            tasteLesson: 'Trim dialogue attribution adverbs.',
            exactChanges: [{ category: 'Dialogue', before: '"Wait," she said softly.', after: '"Wait."' }],
            updatedProfileMarkdown: '#### Prose, Diction & Dialogue Taste\n- Keep prose tight and omit dialogue adverbs.'
          })
      },
      sourcePath: 'project/chapter-02/chapter.md',
      changeKind: 'ide_save',
      scope: 'writing',
      beforeContent: 'Before line with enough words changed so noise gate lets the prose edit learn cleanly here.',
      afterContent: 'After line completely rewritten with sharp physical action and clipped spoken dialogue exchange.'
    });

    const migratedDoc = await fs.readFile(tasteFile, 'utf8');
    const [writingHalf, planningHalf] = migratedDoc.split(/^## Planning Taste$/m);
    assert.doesNotMatch(writingHalf, /project\/chapter-01\/plan\.md/);
    assert.match(planningHalf, /project\/chapter-01\/plan\.md/);
    assert.doesNotMatch(migratedDoc, new RegExp(EMPTY_LOG_PLACEHOLDER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // 9b. Fresh empty scope renders EMPTY_LOG_PLACEHOLDER cleanly beneath ### Edit Lessons Log
    const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v22-fresh-log-'));
    try {
      const freshRes = await learnFromAuthorChange({
        cwd: freshDir,
        groqClient: {
          chatCompletion: async () =>
            JSON.stringify({
              shouldRecord: true,
              intent: 'Sharpen opening.',
              tasteLesson: 'Open directly in motion.',
              exactChanges: [],
              updatedProfileMarkdown: '#### Prose, Diction & Dialogue Taste\n- Open in motion.'
            })
        },
        sourcePath: 'project/chapter-01/chapter.md',
        changeKind: 'ide_save',
        scope: 'writing',
        beforeContent: 'Old verbose explanatory paragraph slowly describing pale gray morning fog drifting gently above distant silent hills.',
        afterContent: 'Fresh concise concrete action opening immediately as Debu hauls wet cedar planks across slick harbor basalt stones.'
      });
      assert.equal(freshRes.learned, true);
      const freshDoc = await fs.readFile(path.join(freshDir, AUTHOR_TASTE_REL_PATH), 'utf8');
      assert.ok(freshDoc.endsWith(`### Edit Lessons Log\n${EMPTY_LOG_PLACEHOLDER}\n`));
    } finally {
      await fs.rm(freshDir, { recursive: true, force: true });
    }

    // 9c. Editing an AI beat plan inside /plan-beat Review gate before Accept captures Planning Taste
    const ch1Dir = path.join(tmpDir, 'project', 'chapter-01');
    await fs.mkdir(ch1Dir, { recursive: true });
    const planFile = path.join(ch1Dir, 'plan.md');
    const existingPlanContent = `# Chapter 1: Pier\n\n## Chapter Summary\nArrival.\n\n## Chapter Instructions\nSpare.\n\n## Beats\n\n### Beat 1: Mooring\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu arrives.\n- **Author's Notes:** Restrained.\n- **Beat Instructions:** Minimal.\n`;
    await fs.writeFile(planFile, existingPlanContent, 'utf8');
    const existingBeats = parseBeatsFromPlan(existingPlanContent);

    const emittedMeta = [];
    const customUi = {
      isCli: false,
      isWeb: true,
      isInteractive: true,
      notify: () => {},
      printPreview: () => {},
      emitMeta: (type, payload) => emittedMeta.push({ type, payload }),
      spinner: () => ({
        start: () => ({ succeed: () => {}, fail: () => {}, warn: () => {}, stop: () => {}, set text(_) {} }),
        succeed: () => {},
        fail: () => {},
        warn: () => {},
        stop: () => {}
      }),
      reviewDraft: async () => ({
        action: 'accept',
        content: `### Beat 1: Mooring\n- **Characters:** Debu, Padma\n- **Setting:** Wet stone pier\n- **Beat Outline:**\n1. Debu hauls the cedar skiff ashore and coils the soaked hemp line.\n2. Padma steps out from behind the rusted iron bollard without greeting him.\n3. Debu to Padma (flatly): "You are early."\n- **Author's Notes:** Sparse tension, silent entrance first.\n- **Author's Original Notes:** Keep entrance silent.\n- **Beat Instructions:** Short sentences.`
      })
    };

    let planReviewTasteLearned = false;
    await runEditSingleBeatPlanWorkflow({
      chapterNum: 1,
      targetBeatNum: 1,
      planFile,
      chapterDir: ch1Dir,
      existingPlan: existingPlanContent,
      existingBeats,
      userGuidance: 'Debu meets Padma at the pier.',
      cwd: tmpDir,
      ui: customUi,
      groqClient: {
        chatCompletion: async ({ workflow, messages }) => {
          if (workflow === 'LEARN_AUTHOR_TASTE') {
            assert.match(messages[1].content, /Taste Scope: planning/);
            assert.match(messages[1].content, /plan_beat_review_edit/);
            planReviewTasteLearned = true;
            return JSON.stringify({
              shouldRecord: true,
              intent: 'Specify silent character entrance and exact dialogue timing in beat steps.',
              tasteLesson: 'Plan quiet entrances before the first spoken line.',
              exactChanges: [
                {
                  category: 'Structure',
                  before: '1. Debu ties the boat.',
                  after: '2. Padma steps out from behind the rusted iron bollard without greeting him.'
                }
              ],
              updatedProfileMarkdown: '#### Scene Structure & Beat Granularity\n- Plan quiet entrances explicitly before spoken lines.'
            });
          }
          if (workflow === 'PLAN_BEAT') {
            return `### Beat 1: Mooring\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu ties the boat.\n- **Author's Notes:** Restrained.\n- **Beat Instructions:** Tight.`;
          }
          return '- **Facts & Milestones:** Debu meets Padma.\n- **Key Dialogue & Interactions:** Debu: "You are early."\n- **Sensory & Atmospheric Anchors:** Wet pier.';
        }
      },
      vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
      embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
      reranker: { rerank: async () => [] },
      config: {
        editor: 'none',
        cooldownSeconds: 0,
        generation: { enableTasteLearning: true },
        models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' }
      }
    });

    assert.equal(planReviewTasteLearned, true, 'Editing AI plan inside review modal should record Planning Taste');
    assert.ok(
      emittedMeta.some((m) => m.type === 'files_changed' && m.payload?.paths?.includes(AUTHOR_TASTE_REL_PATH)),
      'Workflow should emit files_changed for .quillbot/author-taste.md'
    );
    const updatedAfterPlanEdit = await fs.readFile(tasteFile, 'utf8');
    assert.match(updatedAfterPlanEdit, /Plan quiet entrances explicitly before spoken lines/);
    assert.match(updatedAfterPlanEdit, /plan_beat_review_edit/);

    // 9d. Verify watcher & UI App live sync hooks exist
    const indexSrc = await fs.readFile(path.resolve('src/server/index.js'), 'utf8');
    const appSrc = await fs.readFile(path.resolve('web/src/App.tsx'), 'utf8');
    assert.match(indexSrc, /author-taste\.md/);
    assert.match(appSrc, /type === 'files_changed'/);
    assert.match(appSrc, /event === 'taste:updated'/);
    assert.match(appSrc, /syncOpenTabsWithDisk\(\[normalized\]\)/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
