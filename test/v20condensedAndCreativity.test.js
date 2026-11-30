import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  getCondensedDir,
  getChapterSoFarPath,
  saveCondensedBeatPlan,
  saveCondensedBeatProse,
  getCondensedChapterEntries,
  updateStorySoFar,
  loadPlanningContinuityContext,
  loadWritingContinuityContext,
  extractFactsOnlyFromCondensed
} from '../src/config/condensedManager.js';
import {
  CONDENSE_BEAT_PLAN_SYSTEM_PROMPT,
  CONDENSE_BEAT_PROSE_SYSTEM_PROMPT,
  UPDATE_STORY_SO_FAR_SYSTEM_PROMPT,
  PLAN_CHAPTER_SYSTEM_PROMPT,
  PLAN_SINGLE_BEAT_SYSTEM_PROMPT,
  buildPlanningCreativityDirective
} from '../src/llm/prompts.js';
import {
  runPlanChapterWorkflow,
  upsertChapterCreativityComment,
  upsertBeatCreativityComment,
  parseCreativityFlagFromArg
} from '../src/workflows/planChapter.js';
import {
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  runWriteChapterWorkflow
} from '../src/workflows/writeChapter.js';
import { determineSourceMetadata } from '../src/rag/chunker.js';
import { isIntendedFreeTierFile } from '../src/rag/fileSync.js';

test('1. Single chapter-so-far.md lifecycle: plan creates beat, prose overwrites beat, no duplicate beat label on disk, legacy fallback works', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v20-chsofar-'));
  try {
    const fakeGroq = {
      chatCompletion: async ({ workflow, maxTokens }) => {
        assert.equal(maxTokens, 512);
        if (workflow === 'CONDENSE_BEAT') {
          return `Beat 1 (The Dock):\n- **Facts & Milestones:** Debu unmoors his skiff and refuses Jameel's offer.\n- **Key Dialogue & Interactions:** Debu to Jameel: "Not today."\n- **Sensory & Atmospheric Anchors:** Cold dawn mist, slick river planks.`;
        }
        if (workflow === 'CONDENSE_BEAT_PROSE') {
          return `- **Facts & Milestones:** Debu shoved off alone; Jameel shouted a warning from the pier.\n- **Key Dialogue & Interactions:** Debu to Jameel: "Not today." (flat)\n- **Sensory & Atmospheric Anchors:** Freezing mist, groaning oak hull.`;
        }
        return '';
      }
    };

    // 1. Save Beat 1 & Beat 2 plans
    await saveCondensedBeatPlan({
      chapterNum: 2,
      beatNum: 1,
      beatTitle: 'The Dock',
      planText: '### Beat 1: The Dock\n1. Debu unmoors.',
      groqClient: fakeGroq,
      cwd: tmpDir
    });
    await saveCondensedBeatPlan({
      chapterNum: 2,
      beatNum: 2,
      beatTitle: 'Midstream',
      planText: '### Beat 2: Midstream\n1. Fog closes in.',
      groqClient: {
        chatCompletion: async () => `- **Facts & Milestones:** Debu enters the midstream fog bank.\n- **Key Dialogue & Interactions:** Silent rowing.\n- **Sensory & Atmospheric Anchors:** Gray river mist.`
      },
      cwd: tmpDir
    });

    const chDir = path.join(getCondensedDir(tmpDir), 'chapters', 'chapter-02');
    const filesAfterPlan = await fs.readdir(chDir);
    assert.deepEqual(filesAfterPlan, ['chapter-so-far.md']);

    const chSoFarBeforeProse = await fs.readFile(getChapterSoFarPath(2, tmpDir), 'utf8');
    assert.ok(chSoFarBeforeProse.includes('### Beat 1: The Dock'));
    assert.ok(!chSoFarBeforeProse.includes('Beat 1 (The Dock):'), 'Duplicate inline Beat label must be stripped on disk');

    // 2. Save Beat 1 prose -> overwrites Beat 1 without disturbing Beat 2
    await saveCondensedBeatProse({
      chapterNum: 2,
      beatNum: 1,
      beatTitle: 'The Dock',
      proseText: 'Debu shoved off alone while Jameel shouted.',
      groqClient: fakeGroq,
      cwd: tmpDir
    });

    const entries = await getCondensedChapterEntries(2, tmpDir);
    assert.equal(entries.length, 2);
    assert.ok(entries[0].text.includes('Jameel shouted a warning'));
    assert.ok(!entries[0].text.includes("refuses Jameel's offer"));
    assert.ok(entries[1].text.includes('midstream fog bank'));

    // 3. Legacy fallback for chapter without chapter-so-far.md
    const legacyDir = path.join(getCondensedDir(tmpDir), 'chapters', 'chapter-09');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, 'plan.md'), '# Legacy\n\n### Beat 1: Old Plan\n- **Facts & Milestones:** Planned event.\n\n### Beat 2: Second\n- **Facts & Milestones:** Second planned.\n', 'utf8');
    await fs.writeFile(path.join(legacyDir, 'prose.md'), '# Legacy\n\n### Beat 1: Old Prose\n- **Facts & Milestones:** Realized event.\n', 'utf8');

    const legacyEntries = await getCondensedChapterEntries(9, tmpDir);
    assert.equal(legacyEntries.length, 2);
    assert.ok(legacyEntries[0].text.includes('Realized event'));
    assert.ok(legacyEntries[1].text.includes('Second planned'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('2. Prompt word budgets & story-so-far clean formatting', async () => {
  assert.match(CONDENSE_BEAT_PLAN_SYSTEM_PROMPT, /55-65 words total/i);
  assert.match(CONDENSE_BEAT_PLAN_SYSTEM_PROMPT, /30-35 words max/);
  assert.match(CONDENSE_BEAT_PROSE_SYSTEM_PROMPT, /55-65 words total/i);
  assert.match(UPDATE_STORY_SO_FAR_SYSTEM_PROMPT, /60-80 words total/i);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v20-ssf-'));
  try {
    const out = await updateStorySoFar({
      chapterNum: 1,
      chapterTitle: 'Dawn Tide',
      summaryText: 'Debu crosses the flooded river.',
      groqClient: {
        chatCompletion: async ({ maxTokens }) => {
          assert.equal(maxTokens, 512);
          return `## Chapter 1: Dawn Tide\n- **Facts & Milestones:** Debu ferried Amba across the swollen river.\n- **Key Dialogue & Interactions:** Debu vowed to return at dusk.\n- **Sensory & Atmospheric Anchors:** Cold fog and lantern glare.\n- **End State:** Amba sheltered at Padmaghat; Debu rowing back.`;
        }
      },
      cwd: tmpDir
    });
    assert.ok(out.includes('## Chapter 1: Dawn Tide\n- **Facts & Milestones:**'));
    assert.ok(!out.includes('- **Chapter 1 (Dawn Tide):** - **Facts'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('3. Smart context injection: Beat K+1 Facts-only foresight, story-so-far in /plan, and condensed Critic context', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v20-ctx-'));
  try {
    // Setup 2 past chapters: Ch 1 in story-so-far.md + full summary.md, Ch 2 in summary.md
    await fs.mkdir(path.join(tmpDir, 'project', 'chapter-01'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'project', 'chapter-02'), { recursive: true });
    await fs.mkdir(path.join(tmpDir, 'project', 'chapter-03'), { recursive: true });
    await fs.mkdir(getCondensedDir(tmpDir), { recursive: true });

    await fs.writeFile(
      path.join(tmpDir, 'project', 'chapter-01', 'summary.md'),
      'SECRET_FULL_CH1_SUMMARY_ONLY_TOKEN_BLOAT_MARKER.',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmpDir, 'project', 'chapter-02', 'summary.md'),
      'CH2_FULL_IMMEDIATE_SUMMARY_MARKER.',
      'utf8'
    );
    await fs.writeFile(
      path.join(getCondensedDir(tmpDir), 'story-so-far.md'),
      '# Story So Far\n\n## Chapter 1: Awakening\n- **Facts & Milestones:** CH1_CONDENSED_STORY_SO_FAR_MARKER.\n- **End State:** At harbor.\n',
      'utf8'
    );

    // Save Chapter 3 condensed beats into chapter-so-far.md
    await saveCondensedBeatPlan({
      chapterNum: 3,
      beatNum: 1,
      beatTitle: 'Harbor Gate',
      planText: 'Beat 1',
      groqClient: {
        chatCompletion: async () => `- **Facts & Milestones:** Debu bribes the harbor sentry.\n- **Key Dialogue & Interactions:** Debu to Sentry: "Take the silver."\n- **Sensory & Atmospheric Anchors:** Oil lamps.`
      },
      cwd: tmpDir
    });
    await saveCondensedBeatPlan({
      chapterNum: 3,
      beatNum: 3,
      beatTitle: 'The Lighthouse',
      planText: 'Beat 3',
      groqClient: {
        chatCompletion: async () => `- **Facts & Milestones:** Debu climbs the spiral stone stair to meet Padma.\n- **Key Dialogue & Interactions:** Padma to Debu: "SECRET_BEAT3_DIALOGUE"\n- **Sensory & Atmospheric Anchors:** SECRET_BEAT3_SENSORY_FLICKER.`
      },
      cwd: tmpDir
    });

    // A. extractFactsOnlyFromCondensed & loadWritingContinuityContext omit Beat K+1 Dialogue & Sensory
    const writeCtx = await loadWritingContinuityContext({
      chapterNum: 3,
      activeBeatNum: 2,
      beatsList: [{ num: 1, title: 'Harbor Gate' }, { num: 2, title: 'Pier' }, { num: 3, title: 'The Lighthouse' }],
      cwd: tmpDir
    });
    assert.ok(writeCtx.nextBeatCondensedPlan.includes('Debu climbs the spiral stone stair'));
    assert.equal(writeCtx.nextBeatCondensedPlan.includes('SECRET_BEAT3_DIALOGUE'), false);
    assert.equal(writeCtx.nextBeatCondensedPlan.includes('SECRET_BEAT3_SENSORY_FLICKER'), false);

    // B. Single-beat edit in Chapter 3 uses story-so-far.md (Ch 1) + Ch 2 summary.md (NOT Ch 1 full summary.md)
    const ch3Plan = `# Chapter 3: Storm\n<!-- planning-creativity: balanced -->\n\n## Chapter Summary\nStorm hits harbor.\n\n## Chapter Instructions\nTaut.\n\n## Beats\n\n### Beat 1: Harbor Gate\n<!-- beat-creativity: low -->\n- **Characters:** Debu\n- **Setting:** Gate\n- **Beat Outline:**\n1. Bribe.\n\n### Beat 2: Pier\n<!-- beat-creativity: balanced -->\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. SECRET_FULL_CH3_BEAT2_UNRELATED_DETAILS.\n\n### Beat 3: The Lighthouse\n- **Characters:** Debu, Padma\n- **Setting:** Lighthouse\n- **Beat Outline:**\n1. Climb stairs.\n`;
    await fs.writeFile(path.join(tmpDir, 'project', 'chapter-03', 'plan.md'), ch3Plan, 'utf8');

    let capturedBeatEditPrompt = '';
    const acceptTimer = setInterval(() => {
      process.stdin.emit('keypress', 'a', { sequence: 'a', name: 'a' });
    }, 35);
    try {
      await runPlanChapterWorkflow({
        chapterArg: '3 2 Adjust pier arrival',
        cwd: tmpDir,
        groqClient: {
          chatCompletion: async ({ workflow, messages }) => {
            if (workflow === 'PLAN_BEAT') {
              capturedBeatEditPrompt = messages[1].content;
              return `### Beat 2: Pier\n- **Characters:** Debu\n- **Setting:** Wet stone pier\n- **Beat Outline:**\n1. Debu steps onto the pier.\n- **Author's Notes:** Tense.\n- **Beat Instructions:** Brisk.`;
            }
            return '- **Facts & Milestones:** Debu steps onto the pier.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Wet stone.';
          }
        },
        vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
        embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
        reranker: { rerank: async () => [] },
        config: { editor: 'none', models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' } }
      });
    } finally {
      clearInterval(acceptTimer);
    }

    assert.ok(capturedBeatEditPrompt.includes('CH1_CONDENSED_STORY_SO_FAR_MARKER'));
    assert.ok(capturedBeatEditPrompt.includes('CH2_FULL_IMMEDIATE_SUMMARY_MARKER'));
    assert.equal(capturedBeatEditPrompt.includes('SECRET_FULL_CH1_SUMMARY_ONLY_TOKEN_BLOAT_MARKER'), false);
    assert.ok(capturedBeatEditPrompt.includes('Debu climbs the spiral stone stair'));
    assert.equal(capturedBeatEditPrompt.includes('SECRET_BEAT3_DIALOGUE'), false);

    // C. Continuity Critic receives condensed surrounding beats instead of full plan.md
    let capturedCriticPrompt = '';
    const writeTimer = setInterval(() => {
      process.stdin.emit('keypress', 'a', { sequence: 'a', name: 'a' });
    }, 35);
    try {
      await runWriteChapterWorkflow({
        chapterArg: '3 1',
        cwd: tmpDir,
        groqClient: {
          streamChatCompletion: async () => 'Debu paid the harbor sentry and walked onto the planks.',
          jsonCompletion: async ({ workflow, messages }) => {
            if (workflow === 'CONTINUITY_CRITIC') {
              capturedCriticPrompt = messages[1].content;
              return {
                checklist: { planFollowed: true, authorVisionMet: true, instructionsFollowed: true, grammarCorrect: true },
                passed: true,
                severity: 'none',
                issues: []
              };
            }
            return {};
          },
          chatCompletion: async () => '- **Facts & Milestones:** Debu paid the sentry.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Oil lamps.'
        },
        vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
        embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
        reranker: { rerank: async () => [] },
        config: { editor: 'none', enableContinuityCritic: true, cooldownSeconds: 0, models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' } }
      });
    } finally {
      clearInterval(writeTimer);
    }

    assert.ok(capturedCriticPrompt.includes('Surrounding Beats (Condensed Continuity)'));
    assert.equal(capturedCriticPrompt.includes('SECRET_FULL_CH3_BEAT2_UNRELATED_DETAILS'), false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('4. Multi-axis planning creativity prompts, header scope, base prompt deference, and metadata helpers', () => {
  const off = buildPlanningCreativityDirective('off', 'beat');
  assert.match(off, /Zero embellishment or atmospheric padding/i);
  assert.match(off, /never invent lines/i);

  const expressive = buildPlanningCreativityDirective('expressive', 'beat');
  assert.match(expressive, /Proactively introduce nuanced interpersonal friction/i);
  assert.match(expressive, /propose sharp, character-authentic dialogue/i);

  const highly = buildPlanningCreativityDirective('highly expressive', 'beat');
  assert.match(highly, /Exercise bold creative initiative/i);

  const header = buildPlanningCreativityDirective('off', 'header');
  assert.match(header, /CHAPTER FOUNDATION CREATIVITY DIRECTIVE/i);
  assert.doesNotMatch(header, /Beat Outline/);

  assert.match(PLAN_CHAPTER_SYSTEM_PROMPT, /Strictly obey <planning_creativity_directive>/);
  assert.match(PLAN_SINGLE_BEAT_SYSTEM_PROMPT, /Strictly obey <planning_creativity_directive>/);

  // Metadata helpers & parsers
  const chWithMeta = upsertChapterCreativityComment('# Chapter 4: The Flood\n\n## Chapter Summary\nRising tide.', 'expressive');
  const beatWithMeta = upsertBeatCreativityComment('### Beat 1: Sandbagging\n- **Characters:** Debu\n- **Setting:** Embankment\n- **Beat Outline:**\n1. Stack sacks.', 'off');
  const fullPlan = `${chWithMeta}\n\n## Beats\n\n${beatWithMeta}\n`;

  const parsedHeader = parseChapterPlanHeader(fullPlan);
  assert.equal(parsedHeader.title, 'The Flood');
  assert.equal(parsedHeader.planningCreativity, 'expressive');
  assert.ok(!parsedHeader.chapterSummary.includes('planning-creativity'));

  const parsedBeats = parseBeatsFromPlan(fullPlan);
  assert.equal(parsedBeats.length, 1);
  assert.equal(parsedBeats[0].planningCreativity, 'off');
  assert.equal(parsedBeats[0].characters, 'Debu');
  assert.ok(!parsedBeats[0].beatOutline.includes('beat-creativity'));

  const flagParsed = parseCreativityFlagFromArg('2 --creativity "highly expressive" Focus on the storm');
  assert.equal(flagParsed.creativityArg, 'highly expressive');
  assert.equal(flagParsed.cleanArg, '2 Focus on the storm');
});

test('5. Interactive TTY chapter + per-beat creativity selection, [C]reativity review hotkey, and Esc step-back', async () => {
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v20-tty-creat-'));
  try {
    const calls = [];
    const fakeGroq = {
      chatCompletion: async ({ workflow, temperature, messages }) => {
        calls.push({ workflow, temperature, userContent: messages[1]?.content || '' });
        if (workflow === 'PLAN_CHAPTER_HEADER') {
          return '# Chapter 1: Flooded Pier\n\n## Chapter Summary\nDebu inspects the rising river.\n\n## Chapter Instructions\nRestrained tension.';
        }
        if (workflow === 'PLAN_CHAPTER_BEAT') {
          const isBeat2 = messages[1].content.includes('OBJECTIVE FOR BEAT 2');
          return isBeat2
            ? '### Beat 2: Broken Oar\n- **Characters:** Debu\n- **Setting:** River\n- **Beat Outline:**\n1. The oar snaps.\n- **Author\'s Notes:** Shock.\n- **Beat Instructions:** Sharp.'
            : '### Beat 1: Wet Planks\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu checks the rope.\n- **Author\'s Notes:** Quiet.\n- **Beat Instructions:** Spare.';
        }
        if (workflow === 'PLAN_BEAT') {
          return '### Beat 1: Wet Planks\n- **Characters:** Debu\n- **Setting:** Pier\n- **Beat Outline:**\n1. Debu pulls the taut hemp rope.\n- **Author\'s Notes:** Quiet.\n- **Beat Instructions:** Spare.';
        }
        return '- **Facts & Milestones:** Debu checks rope.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Wet wood.';
      }
    };

    // Scripted TTY walkthrough for /plan 1:
    // 1. Chapter events (''), Enter -> Chapter notes (''), Enter
    // 2. Chapter creativity navSelect -> '4' (expressive, 0.7), Enter
    // 3. Header review -> 'a' (accept)
    // 4. Beat 1 events (''), Enter -> Beat 1 notes (''), Enter -> Beat 1 creativity '3' (off, 0.1), Enter
    // 5. Beat 1 review -> 'a' (accept) -> Post-beat menu Enter (Plan Beat 2)
    // 6. Beat 2 events (''), Enter -> Beat 2 notes (''), Enter -> Beat 2 creativity '5' (highly expressive, 0.9), Enter
    // 7. Beat 2 review -> 'c' (change_creativity!) -> '2' (low, 0.3), Enter -> Beat 2 review -> 'a' (accept)
    // 8. Post-beat menu -> '3' (Finish Chapter) -> Enter
    const keySteps = [
      '\r', // chEvents
      '\r', // chNotes
      { seq: '4', enter: true }, // chapter creativity: expressive (item 4)
      'a', // accept header
      '\r', // beat 1 events
      '\r', // beat 1 notes
      { seq: '3', enter: true }, // beat 1 creativity: off (item 3)
      'a', // accept beat 1
      '\r', // post-beat menu: Plan Beat 2
      '\r', // beat 2 events
      '\r', // beat 2 notes
      { seq: '5', enter: true }, // beat 2 creativity: highly expressive (item 5)
      'c', // [C]reativity hotkey on Beat 2 review
      { seq: '2', enter: true }, // switch Beat 2 creativity to low (item 2)
      'a', // accept regenerated Beat 2
      { seq: '3', enter: true } // finish chapter plan
    ];

    let idx = 0;
    const timer = setInterval(() => {
      if (idx >= keySteps.length) return;
      const step = keySteps[idx++];
      if (typeof step === 'string') {
        if (step === '\r') {
          process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
        } else {
          process.stdin.emit('keypress', step, { sequence: step, name: step });
        }
      } else {
        process.stdin.emit('keypress', step.seq, { sequence: step.seq, name: step.seq });
        if (step.enter) {
          setTimeout(() => process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' }), 20);
        }
      }
    }, 95);

    try {
      await runPlanChapterWorkflow({
        chapterArg: 1,
        cwd: tmpDir,
        groqClient: fakeGroq,
        vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
        embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
        reranker: { rerank: async () => [] },
        config: { editor: 'none', cooldownSeconds: 0, generation: { planningCreativity: 'balanced' }, models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' } }
      });
    } finally {
      clearInterval(timer);
    }

    const headerCall = calls.find((c) => c.workflow === 'PLAN_CHAPTER_HEADER');
    assert.equal(headerCall.temperature, 0.7);
    assert.match(headerCall.userContent, /Level: EXPRESSIVE/);

    const beatCalls = calls.filter((c) => c.workflow === 'PLAN_CHAPTER_BEAT');
    assert.equal(beatCalls.length, 3, 'Beat 1 (off) + Beat 2 initial (highly expressive) + Beat 2 regenerated via [C] (low)');
    assert.equal(beatCalls[0].temperature, 0.1);
    assert.match(beatCalls[0].userContent, /Level: OFF/);
    assert.equal(beatCalls[1].temperature, 0.9);
    assert.match(beatCalls[1].userContent, /Level: HIGHLY EXPRESSIVE/);
    assert.equal(beatCalls[2].temperature, 0.3);
    assert.match(beatCalls[2].userContent, /Level: LOW/);

    const savedPlan = await fs.readFile(path.join(tmpDir, 'project', 'chapter-01', 'plan.md'), 'utf8');
    const savedHeader = parseChapterPlanHeader(savedPlan);
    const savedBeats = parseBeatsFromPlan(savedPlan);
    assert.equal(savedHeader.planningCreativity, 'expressive');
    assert.equal(savedBeats[0].planningCreativity, 'off');
    assert.equal(savedBeats[1].planningCreativity, 'low');
  } finally {
    process.stdin.isTTY = origIsTTY;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('6. RAG metadata & free-tier allowlist support .condensed/chapters/chapter-XX/chapter-so-far.md', () => {
  assert.deepEqual(determineSourceMetadata('.condensed/chapters/chapter-04/chapter-so-far.md'), {
    source_type: 'condensed-chapter-so-far',
    authority_tier: 2,
    chapter_num: 4
  });
  assert.equal(isIntendedFreeTierFile('.condensed/chapters/chapter-04/chapter-so-far.md'), true);
});

test('7. Single-beat edit & add in TTY inherit saved creativity and Esc steps back from Beat Creativity to Beat Notes', async () => {
  const origIsTTY = process.stdin.isTTY;
  process.stdin.isTTY = true;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v20-inherit-'));
  try {
    const ch1Dir = path.join(tmpDir, 'project', 'chapter-01');
    await fs.mkdir(ch1Dir, { recursive: true });
    const planContent = `# Chapter 1: Flooded Pier
<!-- planning-creativity: expressive -->

## Chapter Summary
Debu inspects the pier.

## Chapter Instructions
Taut.

## Beats

### Beat 1: Wet Planks
<!-- beat-creativity: off -->
- **Characters:** Debu
- **Setting:** Pier
- **Beat Outline:**
1. Debu checks the rope.
- **Author's Notes:** Quiet.
- **Beat Instructions:** Spare.

### Beat 2: Broken Oar
<!-- beat-creativity: low -->
- **Characters:** Debu
- **Setting:** River
- **Beat Outline:**
1. The oar snaps.
- **Author's Notes:** Shock.
- **Beat Instructions:** Sharp.
`;
    await fs.writeFile(path.join(ch1Dir, 'plan.md'), planContent, 'utf8');

    const seenTemps = [];
    const fakeGroq = {
      chatCompletion: async ({ workflow, temperature }) => {
        if (workflow === 'PLAN_BEAT') {
          seenTemps.push(temperature);
          return `### Beat 2: Broken Oar
- **Characters:** Debu
- **Setting:** River
- **Beat Outline:**
1. The ashwood oar splinters in the swirl.
- **Author's Notes:** Shock.
- **Beat Instructions:** Sharp.`;
        }
        return '- **Facts & Milestones:** Oar snaps.\n- **Key Dialogue & Interactions:** Silent.\n- **Sensory & Atmospheric Anchors:** Splinters.';
      }
    };

    // Edit Beat 2:
    // 1. Choose '1. Generate with additional prompt' (Enter)
    // 2. Beat events -> Enter
    // 3. Beat notes -> Enter
    // 4. Beat creativity (default: low) -> press Esc (step back to Beat notes!)
    // 5. Beat notes -> Enter
    // 6. Beat creativity (default: low) -> Enter (accept inherited 'low' -> temp 0.3)
    // 7. Review -> 'a' (accept)
    const editSteps = [
      '\r', // edit mode 1
      '\r', // events
      '\r', // notes
      '\x1b', // Esc from beat creativity -> back to notes
      '\r', // notes again
      '\r', // beat creativity -> accept inherited default ('low' -> 0.3)
      'a' // accept review
    ];

    let idx = 0;
    const timer = setInterval(() => {
      if (idx >= editSteps.length) return;
      const step = editSteps[idx++];
      if (step === '\r') {
        process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      } else if (step === '\x1b') {
        process.stdin.emit('keypress', '\x1b', { sequence: '\x1b', name: 'escape' });
      } else {
        process.stdin.emit('keypress', step, { sequence: step, name: step });
      }
    }, 95);

    try {
      await runPlanChapterWorkflow({
        chapterArg: '1 2',
        cwd: tmpDir,
        groqClient: fakeGroq,
        vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
        embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
        reranker: { rerank: async () => [] },
        config: { editor: 'none', cooldownSeconds: 0, generation: { planningCreativity: 'balanced' }, models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' } }
      });
    } finally {
      clearInterval(timer);
    }

    assert.deepEqual(seenTemps, [0.3], 'Editing Beat 2 must inherit Beat 2 saved creativity (low -> 0.3)');

    // Now test /plan 1 add inheriting Chapter 1's saved planningCreativity ('expressive' -> 0.7)
    const addSteps = [
      '\r', // events
      '\r', // notes
      '\r', // beat creativity -> accept inherited chapter default ('expressive' -> 0.7)
      'a' // accept review
    ];
    let addIdx = 0;
    const addTimer = setInterval(() => {
      if (addIdx >= addSteps.length) return;
      const step = addSteps[addIdx++];
      if (step === '\r') {
        process.stdin.emit('keypress', '\r', { sequence: '\r', name: 'return' });
      } else {
        process.stdin.emit('keypress', step, { sequence: step, name: step });
      }
    }, 95);

    try {
      await runPlanChapterWorkflow({
        chapterArg: '1 add',
        cwd: tmpDir,
        groqClient: fakeGroq,
        vectorStore: { hybridSearch: async () => [], deleteBySourcePath: async () => {}, addChunks: async () => {}, rebuildFtsIndex: async () => {} },
        embedder: { embedQuery: async () => [0.1], embedTexts: async () => [[0.1]] },
        reranker: { rerank: async () => [] },
        config: { editor: 'none', cooldownSeconds: 0, generation: { planningCreativity: 'balanced' }, models: { large: 'openai/gpt-oss-120b', small: 'openai/gpt-oss-20b' } }
      });
    } finally {
      clearInterval(addTimer);
    }

    assert.deepEqual(seenTemps, [0.3, 0.7], '/plan 1 add must inherit Chapter 1 saved creativity (expressive -> 0.7)');
  } finally {
    process.stdin.isTTY = origIsTTY;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
