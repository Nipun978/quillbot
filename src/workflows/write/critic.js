import fs from 'node:fs/promises';
import path from 'node:path';
import { CONTINUITY_CRITIC_SYSTEM_PROMPT } from '../../llm/prompts.js';
import { loadInstructions } from '../../config/configManager.js';
import {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  parseBeatClarifications,
  parseChapterBeats
} from '../../parsers/planParser.js';
import { loadCondensedBeats, loadStoryContextForChapter } from '../../config/condensedManager.js';
import { getProseBeforeBeat, retrieveBeatRagContext } from './context.js';

/**
 * Runs an automated Continuity Critic audit on drafted beat prose
 * using the small model via groqClient.jsonCompletion + deterministic leak checks.
 */
export async function runContinuityCritic({
  beatProse,
  beat,
  tier1Chunks = [],
  tier2Chunks = [],
  pastChapterSummaries = '',
  lastProseSnippet = '',
  planContent = '',
  surroundingCondensedBeats = [],
  chapterSummary = '',
  beatClarifications = '',
  chapterInstructions = '',
  globalInstructions = '',
  groqClient,
  sessionId = 'continuity_critic',
  signal = null
}) {
  const formatChunks = (chunks) => {
    if (!chunks || chunks.length === 0) return '(None available)';
    return chunks
      .map((c) => `[Source: ${c.source_path || 'Canon'} - Section: ${c.section_title || 'General'}]\n${c.text || ''}`)
      .join('\n\n---\n\n');
  };

  const surroundingContextBlock = surroundingCondensedBeats.length > 0
    ? `Surrounding Beats (Condensed Continuity):\n${surroundingCondensedBeats.join('\n')}\n`
    : (planContent ? `Full Plan:\n${stripCreativityComments(planContent)}\n` : '');

  const userPrompt = `### 1. TIER 1 STORY BIBLE CANON:
${formatChunks(tier1Chunks)}

### 2. PRECEDING SCENE CONTINUITY:
${pastChapterSummaries ? `Past Chapter Summaries:\n${pastChapterSummaries}\n` : ''}
${chapterSummary ? `Current Chapter Summary (whole-chapter background only — do NOT require events from other beats inside Target Beat ${beat?.num}):\n${chapterSummary}\n` : ''}
${tier2Chunks.length > 0 ? `Related Manuscript Excerpts (Tier 2):\n${formatChunks(tier2Chunks)}\n` : ''}
${lastProseSnippet ? `Verbatim Preceding Scene Tail:\n"...${lastProseSnippet}"\n` : '(Opening of chapter)'}

### 3. CHAPTER & BEAT WRITING INSTRUCTIONS:
${chapterInstructions ? `Chapter Instructions:\n${chapterInstructions}\n` : ''}
${beat?.instructions ? `Beat Instructions (Narrow & Specific to this Beat):\n${beat.instructions}\n` : ''}
${globalInstructions ? `Global Writing Directives:\n${globalInstructions}\n` : ''}

### 4. TARGET BEAT PLAN & AUTHOR'S NOTES:
${surroundingContextBlock}Target Beat to Verify: Beat ${beat?.num} (${beat?.title || ''})
Required Characters: ${beat?.characters || 'Unspecified'}
Required Location: ${beat?.setting || beat?.location || 'Unspecified'}
Beat Outline (Planned Actions & Spoken Dialogue):
${beat?.beatOutline || beat?.action || 'Unspecified'}
Author's Notes (Author's Vision & Purpose for this Beat):
${beat?.authorNotes || beat?.goalHook || 'Unspecified'}
${beatClarifications ? `Author Beat Clarifications:\n${beatClarifications}\n` : ''}
### 5. DRAFTED BEAT PROSE TO AUDIT:
${beatProse}

Audit the drafted Beat Prose against:
1. Plan adherence (were planned events, character actions, and planned dialogue lines from the Target Beat Outline executed? Note: prose renders dialogue in standard literary novel format, NOT planning tags. Do NOT flag events that belong to other beats in the Current Chapter Summary or Surrounding Beats.)
2. Author's Notes & Purpose (was the specific emotional texture, subtext, and creative vision achieved?)
3. Beat & Chapter Instructions adherence (were pacing, tone, and emotional distance constraints followed?)
4. Grammar, spelling, broken/split words (e.g., mid-word line breaks like "Har\\n\\nin"), and syntax flaws (including robotic/ungrammatical tags like "said personifying" or "said matter-of-fact")
5. Story Bible canon and scene continuity
6. Ungrounded physical inventions (check whether the prose manufactured new physical props, unprompted characters, unmentioned room furnishings, or ungrounded physical actions not derived from the plan. Allow natural prose connective tissue).

Return your evaluation strictly as the JSON schema requested in your instructions.`;

  try {
    const result = await groqClient.jsonCompletion({
      model: 'small',
      messages: [
        { role: 'system', content: CONTINUITY_CRITIC_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt }
      ],
      temperature: 0.1,
      maxTokens: 4096,
      reasoningEffort: 'low',
      signal,
      sessionId,
      workflow: 'CONTINUITY_CRITIC'
    });

    if (!result || typeof result !== 'object') {
      return {
        passed: true,
        checklist: {
          planFollowed: true,
          authorVisionMet: true,
          instructionsFollowed: true,
          grammarCorrect: true
        },
        severity: 'none',
        issues: [],
        skipped: true,
        missingCanon: tier1Chunks.length === 0,
        skipReason: 'Invalid or empty critic JSON object'
      };
    }

    const rawIssues = Array.isArray(result.issues) ? result.issues : [];

    // Filter out small-model hallucinations that tell the author to put planning tags in prose
    const issues = rawIssues.filter((i) => {
      const desc = (i.description || '').toLowerCase();
      const fix = (i.fixSuggestion || '').toLowerCase();
      if (
        fix.includes('inline plan tag') ||
        fix.includes('inline format') ||
        fix.includes('required inline') ||
        /replace.*prose dialogue.*with.*to.*:/i.test(fix) ||
        (desc.includes('written as prose') && desc.includes('inline'))
      ) {
        return false;
      }
      return true;
    });

    const discardedHallucinations = rawIssues.length - issues.length;
    const onlyDiscardedHallucinations = discardedHallucinations > 0 && issues.length === 0;
    const hasPlanDiscrepancyIssue = issues.some((i) =>
      (i.category || i.type) === 'plan_discrepancy' ||
      (i.category || i.type) === 'raw_dialogue_tags_leaked' ||
      (i.category || i.type) === 'ungrounded_physical_invention'
    );
    const checklist = result.checklist && typeof result.checklist === 'object' ? {
      planFollowed: hasPlanDiscrepancyIssue ? false : (onlyDiscardedHallucinations ? true : Boolean(result.checklist.planFollowed !== false)),
      authorVisionMet: Boolean(result.checklist.authorVisionMet !== false),
      instructionsFollowed: Boolean(result.checklist.instructionsFollowed !== false),
      grammarCorrect: Boolean(result.checklist.grammarCorrect !== false)
    } : {
      planFollowed: !hasPlanDiscrepancyIssue,
      authorVisionMet: issues.every((i) => (i.category || i.type) !== 'purpose_vision'),
      instructionsFollowed: issues.every((i) => (i.category || i.type) !== 'instructions_violation'),
      grammarCorrect: issues.every((i) => (i.category || i.type) !== 'grammar_spelling')
    };

    // Deterministic check: raw planning bracket/dialogue tags leaked into prose
    const leakedDialogueRegex = /(?:\[([^\]]+?)\s+to\s+([^\]]+?)(?:\s*\([^)]+\))?\]:\s*["“']|\[Non-verbal[^\]]*\]|^(?:[\p{L}\p{N}_\s'.-]+?)\s+to\s+(?:[\p{L}\p{N}_\s'.-]+?)(?:\s*\([^)]+\))?:\s*["“']|^Non-verbal\s*\/\s*silent interaction:)/imu;
    const leakedMatch = beatProse.match(leakedDialogueRegex);
    if (leakedMatch) {
      checklist.planFollowed = false;
      const alreadyReported = issues.some((i) =>
        i.type === 'raw_dialogue_tags_leaked' ||
        (i.description && (i.description.includes('bracket') || i.description.includes('dialogue tag')))
      );
      if (!alreadyReported) {
        issues.unshift({
          type: 'raw_dialogue_tags_leaked',
          category: 'plan_discrepancy',
          description: 'Raw planning dialogue tags detected in prose. Convert all planning dialogue tags into natural literary prose with dialogue attributions or action beats.',
          quote: leakedMatch[0],
          fixSuggestion: 'Remove raw planning syntax and integrate speech or physical action directly into novel prose narrative.'
        });
      }
    }

    // Deterministic check: robotic delivery cues pasted literally into dialogue tags
    const roboticCueRegex = /\b(?:said|asked|replied|answered|whispered|murmured|muttered|spoke)\s+(?:personifying|matter-of-fact|inquiring|questioningly|surprised)\b/i;
    const roboticMatch = beatProse.match(roboticCueRegex);
    if (roboticMatch) {
      checklist.grammarCorrect = false;
      const alreadyReported = issues.some((i) => i.quote && i.quote.includes(roboticMatch[0]));
      if (!alreadyReported) {
        issues.push({
          type: 'grammar_spelling',
          category: 'grammar_spelling',
          description: `Robotic planning delivery cue leaked into dialogue tag ("${roboticMatch[0]}"). Delivery cues are subtext directions, not literal speech adverbs.`,
          quote: roboticMatch[0],
          fixSuggestion: 'Express the delivery through character action beats, gestures, tone, or clean standard dialogue attributions.'
        });
      }
    }

    const allChecklistPassed = Object.values(checklist).every(Boolean);
    const passed = Boolean((onlyDiscardedHallucinations || result.passed !== false) && issues.length === 0 && allChecklistPassed) && !leakedMatch;
    const severity = leakedMatch ? 'major' : (passed ? 'none' : (result.severity || 'minor'));

    return {
      passed,
      checklist,
      severity,
      issues,
      missingCanon: tier1Chunks.length === 0,
      kind: 'prose'
    };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return {
      passed: true,
      checklist: {
        planFollowed: true,
        authorVisionMet: true,
        instructionsFollowed: true,
        grammarCorrect: true
      },
      severity: 'none',
      issues: [],
      skipped: true,
      missingCanon: tier1Chunks.length === 0,
      error: err.message,
      skipReason: err.message,
      kind: 'prose'
    };
  }
}

/**
 * On-demand Continuity Critic audit for an open chapter.md beat in the Web IDE.
 */
export async function auditChapterBeatOnDemand({
  cwd = process.cwd(),
  chapterNum,
  beatNum = 1,
  chapterContent = '',
  groqClient,
  vectorStore = null,
  embedder = null,
  reranker = null,
  config = {},
  signal = null
}) {
  const padded = padChapter(chapterNum);
  const chDir = path.join(cwd, 'project', `chapter-${padded}`);
  const chapterFile = path.join(chDir, 'chapter.md');
  const planFile = path.join(chDir, 'plan.md');

  const rawChapter = chapterContent || (await fs.readFile(chapterFile, 'utf8').catch(() => ''));
  if (!rawChapter.trim()) {
    throw new Error(`No prose found in project/chapter-${padded}/chapter.md.`);
  }
  const { beatsMap } = parseChapterBeats(rawChapter);
  const targetBeatNum = beatsMap.has(beatNum) ? beatNum : ([...beatsMap.keys()].sort((a, b) => a - b)[0] || 1);
  const beatProse = beatsMap.get(targetBeatNum) || rawChapter;

  const planContent = await fs.readFile(planFile, 'utf8').catch(() => '');
  const beats = parseBeatsFromPlan(planContent);
  const beat = beats.find((b) => b.num === targetBeatNum) || { num: targetBeatNum, title: `Beat ${targetBeatNum}` };
  const { chapterSummary, chapterInstructions } = parseChapterPlanHeader(planContent);
  const beatClarifications = parseBeatClarifications(planContent, targetBeatNum);

  const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
  const queryTerms = [beat.characters, beat.location, beat.title, (beat.action || '').slice(0, 220)].filter(Boolean).join(' ');
  const { tier1, tier2 } = await retrieveBeatRagContext({
    baseQueryTerms: queryTerms,
    embedder,
    vectorStore,
    reranker,
    isPaid
  });

  const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({ currentChapterNum: chapterNum, cwd });
  const pastChapterSummaries = [
    storySoFar ? `### Story So Far:\n${storySoFar}` : '',
    previousChapterSummary ? `### Chapter ${chapterNum - 1} Summary:\n${previousChapterSummary}` : ''
  ].filter(Boolean).join('\n\n');

  const surroundingCondensedBeats = await loadCondensedBeats({
    chapterNum,
    beats,
    excludeBeatNum: targetBeatNum,
    cwd
  });
  const lastProseSnippet = await getProseBeforeBeat(chapterFile, targetBeatNum, config?.generation?.continuityTailWords || 350);
  const globalInstructions = await loadInstructions(cwd);

  const result = await runContinuityCritic({
    beatProse,
    beat,
    tier1Chunks: tier1,
    tier2Chunks: tier2,
    pastChapterSummaries,
    lastProseSnippet,
    surroundingCondensedBeats,
    chapterSummary,
    beatClarifications,
    chapterInstructions,
    globalInstructions,
    groqClient,
    sessionId: `ondemand_critic_ch${chapterNum}_b${targetBeatNum}`,
    signal
  });

  return {
    ...result,
    chapterNum,
    beatNum: targetBeatNum,
    beatTitle: beat.title || `Beat ${targetBeatNum}`
  };
}
