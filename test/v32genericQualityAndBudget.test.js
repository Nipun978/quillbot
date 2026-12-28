import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { updateBeatInPlan, parseBeatsFromPlan } from '../src/parsers/planParser.js';
import { determineSourceMetadata } from '../src/rag/chunker.js';
import { GroqClient } from '../src/llm/groqClient.js';
import { getModelLimits } from '../src/llm/quotaManager.js';
import { fitContextToBudget } from '../src/llm/promptBudget.js';
import {
  PROSE_VOICE_TIERS,
  resolveProseVoice,
  resolveProseTemperature,
  getExecutionProfile
} from '../src/config/configManager.js';
import {
  buildWriteBeatSystemPrompt,
  buildContinuityCriticSystemPrompt,
  buildProseVoiceDirective,
  BIBLE_QUERY_IMPROVISE_SYSTEM_PROMPT,
  GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT,
  GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT
} from '../src/llm/prompts.js';
import { runDeterministicPlanChecks, runPlanCritic } from '../src/workflows/plan/critic.js';
import { normalizeForChecks, findVerbatimDuplicateSpan, runContinuityCritic } from '../src/workflows/write/critic.js';
import { repairCorruptedCharacterNames, looksMidSentenceTruncated } from '../src/config/condensedManager.js';
import { extractEditSignals, runButterflyCheck } from '../src/workflows/butterflyEngine.js';
import { retrieveAuthorTasteContext } from '../src/config/tasteManager.js';

test('v32: updateBeatInPlan isolates ## Author Clarifications and preserves sequential beats', () => {
  const initialPlan = `# Chapter 1: Low Tide

## Chapter Summary
Mara arrives at Blackrock Light before dusk.

## Beats

### Beat 1: The Ferry Landing
- **Characters:** Mara, Owen
- **Setting:** North pier, overcast evening
- **Beat Outline:**
1. Mara steps off the ferry and checks the brass key.
- **Author's Notes:** Keep quiet.
- **Beat Instructions:** Calm pacing.

## Author Clarifications & Beat Directives

### Beat 1: The Ferry Landing
- **Q1:** What does Mara carry?
  **Answer:** A weathered satchel.
`;

  const beat2 = `### Beat 2: The Locked Hatch
- **Characters:** Mara, Tomas
- **Setting:** Lighthouse stairwell
- **Beat Outline:**
1. Mara tries the brass key on the iron hatch.
- **Author's Notes:** Build quiet tension.
- **Beat Instructions:** Short pauses.`;

  const beat3 = `### Beat 3: The Lamp Room
- **Characters:** Mara
- **Setting:** Lantern gallery
- **Beat Outline:**
1. Mara lights the wick and scans the bay.
- **Author's Notes:** End on stillness.
- **Beat Instructions:** Restrained tone.`;

  const afterB2 = updateBeatInPlan(initialPlan, 2, beat2);
  const parsed2 = parseBeatsFromPlan(afterB2);
  assert.deepEqual(parsed2.map((b) => b.num), [1, 2]);
  assert.match(afterB2, /## Author Clarifications & Beat Directives/);
  assert.match(afterB2, /A weathered satchel\./);

  const afterB3 = updateBeatInPlan(afterB2, 3, beat3);
  const parsed3 = parseBeatsFromPlan(afterB3);
  assert.deepEqual(parsed3.map((b) => b.num), [1, 2, 3]);
  assert.ok(afterB3.indexOf('### Beat 3: The Lamp Room') < afterB3.indexOf('## Author Clarifications'));
});

test('v32: determineSourceMetadata separates chapter-plan from chapter prose', () => {
  assert.equal(determineSourceMetadata('project/chapter-01/plan.md').source_type, 'chapter-plan');
  assert.equal(determineSourceMetadata('project/chapter-01/plan.txt').source_type, 'chapter-plan');
  assert.equal(determineSourceMetadata('project/chapter-01/chapter.md').source_type, 'chapter');
  assert.equal(determineSourceMetadata('project/chapter-01/summary.md').source_type, 'chapter-summary');
});

test('v32: GroqClient fails fast on HTTP 413 with rate_limit_exceeded code and clamps OTPM', async () => {
  const client = new GroqClient({
    groqApiKey: 'test-key',
    apiTier: 'free',
    models: { small: 'openai/gpt-oss-20b', large: 'qwen/qwen3.8-27b' }
  });

  assert.equal(getModelLimits('qwen/qwen3.8-27b', 'free').otpm, 1000);
  assert.equal(client._clampMaxTokensForModel('qwen/qwen3.8-27b', 4096), 950);

  let attempts = 0;
  client.client = {
    chat: {
      completions: {
        create: async () => {
          attempts++;
          const err = new Error('413 {"error":{"message":"Request too large for model ... Limit 8000, Requested 8366","code":"rate_limit_exceeded"}}');
          err.status = 413;
          throw err;
        }
      }
    }
  };

  await assert.rejects(
    () => client.chatCompletion({
      model: 'large',
      messages: [{ role: 'user', content: 'hi' }],
      workflow: 'WRITE_BEAT'
    }),
    /Request Too Large/i
  );
  assert.equal(attempts, 1, 'HTTP 413 must never be retried');
});

test('v32: fitContextToBudget preserves Paid tier and trims Free tier below 8k TPM with healthy maxTokens', () => {
  const longText = 'A coastal ledger records every tide and lantern wick carefully. '.repeat(260);
  const fullSys = 'SYSTEM FULL ' + 'rule '.repeat(900);
  const compactSys = 'SYSTEM COMPACT ' + 'rule '.repeat(200);

  const paid = fitContextToBudget({
    isPaid: true,
    apiTier: 'paid',
    modelId: 'openai/gpt-oss-120b',
    systemPrompt: fullSys,
    compactSystemPrompt: compactSys,
    desiredMaxTokens: 4096,
    sections: {
      storyBibleXml: `<story_bible_lore>${longText}</story_bible_lore>`,
      relatedTier2Xml: `<related_manuscript_excerpts>${longText}</related_manuscript_excerpts>`
    }
  });
  assert.equal(paid.systemPrompt, fullSys);
  assert.equal(paid.maxTokens, 4096);
  assert.equal(paid.trimmedLabels.length, 0);

  const free = fitContextToBudget({
    isPaid: false,
    apiTier: 'free',
    modelId: 'openai/gpt-oss-120b',
    systemPrompt: fullSys,
    compactSystemPrompt: compactSys,
    desiredMaxTokens: 4096,
    minOutputReserve: 2048,
    sections: {
      storyBibleXml: `<story_bible_lore>${longText}</story_bible_lore>`,
      relatedTier2Xml: `<related_manuscript_excerpts>${longText}</related_manuscript_excerpts>`,
      tasteXml: '<learned_author_taste>### Synthesized Profile\nKeep calm.\n### Relevant Past Writing Edit Lessons (RAG):\n' + 'old '.repeat(400) + '\n</learned_author_taste>'
    }
  });
  assert.equal(free.systemPrompt, compactSys);
  assert.ok(free.trimmedLabels.includes('drop_related_tier2_excerpts'));
  assert.ok(free.maxTokens >= 2048, `Expected maxTokens >= 2048, got ${free.maxTokens}`);
  assert.ok(free.estimatedInputTokens + free.maxTokens <= 7520, `Exceeded budget: ${free.estimatedInputTokens + free.maxTokens}`);
});

test('v32: 3-level Prose Voice system exposes distinct temperatures and prompts', () => {
  assert.equal(resolveProseVoice(), 'natural');
  assert.equal(resolveProseTemperature('literal'), 0.3);
  assert.equal(resolveProseTemperature('natural'), 0.55);
  assert.equal(resolveProseTemperature('literary'), 0.7);
  assert.equal(PROSE_VOICE_TIERS.natural.temperature, 0.55);

  const lit = buildWriteBeatSystemPrompt({ proseVoice: 'literal' });
  const nat = buildWriteBeatSystemPrompt({ proseVoice: 'natural' });
  const lyr = buildWriteBeatSystemPrompt({ proseVoice: 'literary' });
  assert.notEqual(lit, nat);
  assert.notEqual(nat, lyr);
  assert.match(buildProseVoiceDirective('literal'), /LITERAL/i);
  assert.match(buildProseVoiceDirective('natural'), /NATURAL/i);
  assert.match(buildProseVoiceDirective('literary'), /LITERARY/i);

  const pLit = getExecutionProfile('WRITE_BEAT', { generation: { defaultProseVoice: 'literal' } });
  const pLyr = getExecutionProfile('WRITE_BEAT', { generation: { defaultProseVoice: 'literary' } });
  assert.equal(pLit.temperatureWrite, 0.3);
  assert.equal(pLyr.temperatureWrite, 0.7);

  // Generic story-independent prompts check
  assert.doesNotMatch(nat, /\b(Debu|Padma|Amba|Jameel)\b/);
  assert.match(buildContinuityCriticSystemPrompt({ proseVoice: 'natural' }), /DESIRABLE craft/i);
  assert.match(BIBLE_QUERY_IMPROVISE_SYSTEM_PROMPT, /at most 20 words/i);
  assert.match(GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT, /Leave unspecified \/ keep as written/i);
  assert.match(GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT, /STRICT CANON-SAFE/i);
});

test('v32: Plan Critic allows lowercase author-supplied names and drops self-identical speaker fixes', async () => {
  const det = runDeterministicPlanChecks({
    beatPlanMarkdown: `### Beat 1: North Pier
- **Characters:** Mara, Owen
- **Setting:** Pier
- **Beat Outline:**
1. Mara meets Owen by the ferry rope.
- **Author's Notes:** Keep plain.
- **Beat Instructions:** Calm.`,
    authorOriginalNotes: '',
    authorGuidance: 'mara meets owen by the ferry rope',
    knownCharacterNames: new Set(['mara'])
  });
  assert.equal(det.passed, true);
  assert.equal(det.issues.length, 0);

  const res = await runPlanCritic({
    beatPlanMarkdown: `### Beat 1: Pier
- **Characters:** Mara, Owen
- **Setting:** Pier
- **Beat Outline:**
1. Mara to Owen (lightly): "You stumble."
- **Author's Notes:** Quiet.
- **Beat Instructions:** Steady.`,
    authorGuidance: 'mara meets owen',
    config: { generation: { enablePlanCritic: true } },
    groqClient: {
      jsonCompletion: async () => ({
        checklist: { quotesPreserved: true, dialogueTagged: true, noInventions: true, speakerAligned: false },
        passed: false,
        issues: [{
          type: 'speaker_mismatch',
          category: 'speaker_aligned',
          description: 'Mara is speaking but attributed to Owen',
          quote: 'Mara to Owen (lightly): "You stumble."',
          fixSuggestion: 'Change speaker: Mara to Owen (lightly): "You stumble."'
        }]
      })
    }
  });
  assert.equal(res.issues.length, 0, 'Self-identical speaker fix hallucination should be filtered out');
});

test('v32: Continuity Critic catches Unicode hyphen leaks, 30+ word duplicates, and never returns passed=false with empty issues', async () => {
  assert.equal(normalizeForChecks('matter\u2011of\u2011fact'), 'matter-of-fact');

  const repeatedPara = 'The fog clung low against the stone quay as the ferry bell struck twice in the grey morning air and the rope creaked quietly against the weathered iron bollard near the wooden steps of the harbor.';
  assert.ok(findVerbatimDuplicateSpan(repeatedPara, `${repeatedPara} Mara stepped ashore.`, 30));

  const criticRes = await runContinuityCritic({
    beatProse: `${repeatedPara} "Just water," Owen replied matter\u2011of\u2011fact.`,
    beat: { num: 2, title: 'The Quay', beatOutline: '1. Owen answers.' },
    lastProseSnippet: repeatedPara,
    proseVoice: 'natural',
    groqClient: {
      jsonCompletion: async () => ({
        checklist: { planFollowed: true, authorVisionMet: false, instructionsFollowed: true, grammarCorrect: true },
        passed: false,
        severity: 'minor',
        issues: []
      })
    }
  });
  assert.equal(criticRes.passed, false);
  assert.ok(criticRes.issues.some((i) => i.type === 'grammar_spelling'));
  assert.ok(criticRes.issues.some((i) => i.type === 'scene_stalling'));

  // Even without deterministic triggers, failed checklist must synthesize an issue
  const emptyFail = await runContinuityCritic({
    beatProse: 'Mara walked up the hill and unlocked the tower door.',
    beat: { num: 1, title: 'Arrival', beatOutline: '1. Mara unlocks the door.' },
    proseVoice: 'natural',
    groqClient: {
      jsonCompletion: async () => ({
        checklist: { planFollowed: false, authorVisionMet: true, instructionsFollowed: true, grammarCorrect: true },
        passed: false,
        severity: 'minor',
        issues: []
      })
    }
  });
  assert.equal(emptyFail.passed, false);
  assert.ok(emptyFail.issues.length >= 1, 'Must never return passed=false with issues=[]');
});

test('v32: repairCorruptedCharacterNames and looksMidSentenceTruncated work cleanly', () => {
  const repaired = repairCorruptedCharacterNames(
    'Mara waited while Owen spoke. Soon Mara\u202fa turned away, and Mara\u202f— left the dock.',
    ['Mara', 'Owen', 'Tomas']
  );
  assert.equal(repaired.repairedCount, 2);
  assert.equal(repaired.text, 'Mara waited while Owen spoke. Soon Mara turned away, and Mara left the dock.');

  assert.equal(looksMidSentenceTruncated('The crowd gathered quietly around the lantern. The bell'), true);
  assert.equal(looksMidSentenceTruncated('The crowd gathered quietly around the lantern.'), false);
  assert.equal(looksMidSentenceTruncated('"We should go," Mara said.'), false);
});

test('v32: retrieveAuthorTasteContext ignores empty placeholder chunks', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-v32-taste-'));
  try {
    await fs.mkdir(path.join(tmp, '.quillbot'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, '.quillbot', 'author-taste.md'),
      '# Author Taste\n\n## Writing Taste\n### Learned Taste Profile\n- (Learns tone.)\n\n### Edit Lessons Log\n- (No edit lessons recorded yet.)\n',
      'utf8'
    );
    const res = await retrieveAuthorTasteContext({
      cwd: tmp,
      queryText: 'quiet harbor scene',
      vectorStore: {
        hybridSearch: async () => ([{
          source_type: 'author-taste',
          section_title: 'Writing Taste > Edit Lessons Log',
          text: '### Edit Lessons Log\n- (No edit lessons recorded yet.)'
        }])
      },
      embedder: { embedQuery: async () => [0.1, 0.2] },
      reranker: { rerank: async ({ candidates }) => candidates },
      scope: 'writing'
    });
    assert.equal(res.tasteChunks.length, 0);
    assert.equal(res.xml, '');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v32: butterflyEngine extracts structured edit signals and loads direct Bible fallback', async () => {
  const signals = extractEditSignals(
    'Owen rented a skiff and caught six herring.',
    'Owen owned a skiff and caught twelve herring. She told him she was Mara, a courier from Northport.'
  );
  assert.ok(signals.addedNumbers.includes('twelve'));
  assert.ok(signals.addedStates.includes('owned'));
  assert.ok(signals.addedNames.includes('Northport'));
  assert.ok(signals.addedReveals.length >= 1);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-v32-bf-'));
  try {
    await fs.mkdir(path.join(tmp, 'story-bible'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'story-bible', 'characters.md'), '## Mara\nMara keeps her identity secret until the storm.\n', 'utf8');
    await fs.writeFile(path.join(tmp, 'project', 'chapter-01', 'chapter.md'), '<!-- BEAT 1 -->\nOwen rented a boat.\n\n<!-- BEAT 2 -->\nMara reveals her name.\n', 'utf8');

    let capturedPrompt = '';
    const bf = await runButterflyCheck({
      cwd: tmp,
      editedChapter: 1,
      editedBeat: 1,
      beforeContent: 'Owen rented a boat.',
      afterContent: 'Owen owned a boat. She told him she was Mara.',
      groqClient: {
        resolveModel: () => 'openai/gpt-oss-20b',
        jsonCompletion: async ({ messages }) => {
          capturedPrompt = messages[1].content;
          return { issues: [] };
        }
      }
    });
    assert.equal(bf.wavesScanned, 1);
    assert.match(capturedPrompt, /<structured_edit_signals>/);
    assert.match(capturedPrompt, /RELEVANT STORY BIBLE CANON/);
    assert.match(capturedPrompt, /Mara keeps her identity secret/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
