import fs from 'node:fs/promises';
import path from 'node:path';
import { buildContinuityCriticSystemPrompt } from '../../llm/prompts.js';
import { fitContextToBudget } from '../../llm/promptBudget.js';
import { loadInstructions, resolveProseVoice } from '../../config/configManager.js';
import {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  parseBeatClarifications,
  parseChapterBeats
} from '../../parsers/planParser.js';
import { loadCondensedBeats, loadStoryContextForChapter } from '../../config/condensedManager.js';
import { detectLeakedTagsInProse } from '../../parsers/tagParser.js';
import { getProseBeforeBeat, retrieveBeatRagContext } from './context.js';

/**
 * Normalizes Unicode hyphens, dashes, spaces, and smart quotes before regex leak checks
 * so cues like "matter\u2011of\u2011fact" cannot bypass ASCII-only checks.
 */
export function normalizeForChecks(text = '') {
  return String(text || '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u202F\u2007]/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

/**
 * Detects verbatim or near-verbatim overlapping spans (>= minWords consecutive words)
 * repeated between Beat N-1's tail and Beat N's prose (0 LLM tokens).
 */
export function findVerbatimDuplicateSpan(previousText = '', currentText = '', minWords = 30) {
  const prevNorm = normalizeForChecks(previousText).toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  const currWordsRaw = normalizeForChecks(currentText).split(/\s+/).filter(Boolean);
  const currNorm = currWordsRaw.map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, ''));

  if (prevNorm.length < minWords || currNorm.length < minWords) {
    return null;
  }

  const prevWindows = new Set();
  for (let i = 0; i <= prevNorm.length - minWords; i++) {
    prevWindows.add(prevNorm.slice(i, i + minWords).join(' '));
  }

  for (let j = 0; j <= currNorm.length - minWords; j++) {
    const win = currNorm.slice(j, j + minWords).join(' ');
    if (prevWindows.has(win)) {
      return currWordsRaw.slice(j, Math.min(currWordsRaw.length, j + minWords)).join(' ');
    }
  }
  return null;
}

const CHECKLIST_ISSUE_FALLBACKS = {
  planFollowed: {
    type: 'plan_discrepancy',
    category: 'plan_discrepancy',
    description: 'Continuity Critic marked Plan Followed as failed without listing a specific issue; review beat outline coverage manually.',
    fixSuggestion: 'Compare each numbered step in the Beat Outline against the drafted prose.'
  },
  authorVisionMet: {
    type: 'purpose_vision',
    category: 'purpose_vision',
    description: 'Continuity Critic marked Author Vision as failed without listing a specific issue; review mood and subtext manually.',
    fixSuggestion: 'Check whether the beat conveys the tone and intent in Author\'s Notes.'
  },
  instructionsFollowed: {
    type: 'instructions_violation',
    category: 'instructions_violation',
    description: 'Continuity Critic marked Instructions Followed as failed without listing a specific issue; review pacing/voice directives.',
    fixSuggestion: 'Check beat and chapter instructions for any violated tone or phrasing rule.'
  },
  grammarCorrect: {
    type: 'grammar_spelling',
    category: 'grammar_spelling',
    description: 'Continuity Critic marked Grammar & Spelling as failed without listing a specific issue; proofread the draft.',
    fixSuggestion: 'Check punctuation, spelling, broken words, and dialogue tags.'
  }
};

/**
 * Runs an automated Continuity Critic audit on drafted beat prose
 * using the small model via groqClient.jsonCompletion + deterministic leak & duplication checks.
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
  proseVoice = 'natural',
  config = {},
  groqClient,
  sessionId = 'continuity_critic',
  signal = null
}) {
  const activeVoice = resolveProseVoice(proseVoice || config?.generation?.defaultProseVoice || 'natural');
  const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
  const smallModel = groqClient?.resolveModel?.('small') || config?.models?.small || 'openai/gpt-oss-20b';

  const formatChunks = (chunks) => {
    if (!chunks || chunks.length === 0) return '(None available)';
    return chunks
      .map((c) => `[Source: ${c.source_path || 'Canon'} - Section: ${c.section_title || 'General'}]\n${c.text || ''}`)
      .join('\n\n---\n\n');
  };

  const surroundingContextBlock = surroundingCondensedBeats.length > 0
    ? `Surrounding Beats (Condensed Continuity):\n${surroundingCondensedBeats.join('\n')}\n`
    : (planContent ? `Full Plan:\n${stripCreativityComments(planContent)}\n` : '');

  const budget = fitContextToBudget({
    isPaid,
    modelId: smallModel,
    apiTier: config?.apiTier || 'free',
    systemPrompt: buildContinuityCriticSystemPrompt({ proseVoice: activeVoice, compact: false }),
    compactSystemPrompt: buildContinuityCriticSystemPrompt({ proseVoice: activeVoice, compact: true }),
    desiredMaxTokens: 2048,
    minOutputReserve: 1024,
    preferredReasoningEffort: 'low',
    sections: {
      storyBibleXml: tier1Chunks.length > 0 ? `<story_bible_lore>\n${formatChunks(tier1Chunks)}\n</story_bible_lore>` : '(None available)',
      macroContinuityBlock: [
        pastChapterSummaries ? `Past Chapter Summaries:\n${pastChapterSummaries}` : '',
        chapterSummary ? `Current Chapter Summary (background only — do NOT require events from other beats inside Target Beat ${beat?.num}):\n${chapterSummary}` : ''
      ].filter(Boolean).join('\n\n'),
      relatedTier2Xml: tier2Chunks.length > 0 ? `Related Manuscript Excerpts (Tier 2):\n${formatChunks(tier2Chunks)}` : '',
      surroundingContextBlock
    },
    buildUserPrompt: (s) => `### 1. TIER 1 STORY BIBLE CANON:
${s.storyBibleXml || '(None available)'}

### 2. PRECEDING SCENE CONTINUITY:
${s.macroContinuityBlock || ''}
${s.relatedTier2Xml ? `${s.relatedTier2Xml}\n` : ''}${lastProseSnippet ? `Verbatim Preceding Scene Tail:\n"...${lastProseSnippet}"\n` : '(Opening of chapter)'}

### 3. CHAPTER & BEAT WRITING INSTRUCTIONS (PROSE VOICE: ${activeVoice.toUpperCase()}):
${chapterInstructions ? `Chapter Instructions:\n${chapterInstructions}\n` : ''}
${beat?.instructions ? `Beat Instructions:\n${beat.instructions}\n` : ''}
${globalInstructions ? `Global Writing Directives:\n${globalInstructions}\n` : ''}

### 4. TARGET BEAT PLAN & AUTHOR'S NOTES:
${s.surroundingContextBlock || ''}Target Beat to Verify: Beat ${beat?.num} (${beat?.title || ''})
Required Characters: ${beat?.characters || 'Unspecified'}
Required Location: ${beat?.setting || beat?.location || 'Unspecified'}
Beat Outline (Planned Actions & Spoken Dialogue):
${beat?.beatOutline || beat?.action || 'Unspecified'}
Author's Notes (Author's Vision & Purpose for this Beat):
${beat?.authorNotes || beat?.goalHook || 'Unspecified'}
${beatClarifications ? `Author Beat Clarifications:\n${beatClarifications}\n` : ''}
### 5. DRAFTED BEAT PROSE TO AUDIT:
${beatProse}

Audit ONLY Target Beat ${beat?.num} against the schema in your system instructions. Do NOT require events or dialogue belonging to other beats. Return raw JSON only.`
  });

  try {
    const result = await groqClient.jsonCompletion({
      model: 'small',
      messages: [
        { role: 'system', content: budget.systemPrompt },
        { role: 'user', content: budget.userPrompt }
      ],
      temperature: 0.1,
      maxTokens: budget.maxTokens,
      reasoningEffort: budget.reasoningEffort,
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

    const normalizedProse = normalizeForChecks(beatProse);

    // Deterministic check 1: raw planning bracket/dialogue tags leaked into prose
    const leakedDialogueRegex = /(?:\[([^\]]+?)\s+to\s+([^\]]+?)(?:\s*\([^)]+\))?\]:\s*["']|\[Non-verbal[^\]]*\]|^(?:[\p{L}\p{N}_\s'.-]+?)\s+to\s+(?:[\p{L}\p{N}_\s'.-]+?)(?:\s*\([^)]+\))?:\s*["']|^Non-verbal\s*\/\s*silent interaction:)/imu;
    const leakedMatch = normalizedProse.match(leakedDialogueRegex);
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

    // Deterministic check 1b: Inline @tags, @[...], @file#line, or legacy [[...]] leaked into narrative prose
    const leakedTags = detectLeakedTagsInProse(normalizedProse);
    const leakedTagHit = leakedTags[0] || null;
    if (leakedTagHit) {
      checklist.planFollowed = false;
      issues.unshift({
        type: 'raw_dialogue_tags_leaked',
        category: 'plan_discrepancy',
        description: `Inline reference tag leaked into narrative prose ("${leakedTagHit.token}"). @tags, #line refs, and [[...]] belong only in story-bible/, plan.md, summary.md, and .condensed/.`,
        quote: leakedTagHit.token,
        fixSuggestion: 'Remove the @ / @[...] / #line / [[...]] syntax and keep only the natural plain character or location name in prose.'
      });
    }

    // Deterministic check 2: robotic delivery cues pasted literally into dialogue tags (Unicode-normalized)
    const roboticCueRegex = /\b(?:said|asked|replied|answered|whispered|murmured|muttered|spoke)\s+(?:personifying|matter-of-fact(?:ly)?|inquiring(?:ly)?|questioningly|surprised)\b/i;
    const roboticMatch = normalizedProse.match(roboticCueRegex);
    if (roboticMatch) {
      checklist.grammarCorrect = false;
      const alreadyReported = issues.some((i) => i.quote && normalizeForChecks(i.quote).includes(roboticMatch[0]));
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

    // Deterministic check 3: Beat N-1 -> Beat N verbatim duplicate span (>= 30 consecutive words)
    const dupSpan = lastProseSnippet ? findVerbatimDuplicateSpan(lastProseSnippet, beatProse, 30) : null;
    if (dupSpan) {
      checklist.planFollowed = false;
      issues.push({
        type: 'scene_stalling',
        category: 'plan_discrepancy',
        description: 'Beat repeats a 30+ word verbatim span from the preceding beat prose.',
        quote: dupSpan.slice(0, 140),
        fixSuggestion: 'Delete the repeated opening/closing passage and begin directly with the new events of this beat.'
      });
    }

    // Consistency guarantee: NEVER return passed: false or any false checklist key with issues: []
    if (issues.length === 0) {
      const failedKeys = Object.entries(checklist).filter(([, ok]) => !ok).map(([k]) => k);
      for (const key of failedKeys) {
        const fb = CHECKLIST_ISSUE_FALLBACKS[key];
        if (fb) {
          issues.push({ ...fb, quote: '' });
        }
      }
    }

    const allChecklistPassed = Object.values(checklist).every(Boolean);
    const passed = Boolean((onlyDiscardedHallucinations || result.passed !== false) && issues.length === 0 && allChecklistPassed) && !leakedMatch && !leakedTagHit && !dupSpan;
    const severity = (leakedMatch || leakedTagHit || dupSpan) ? 'major' : (passed ? 'none' : (result.severity && result.severity !== 'none' ? result.severity : 'minor'));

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
    isPaid,
    cwd,
    config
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
  const proseVoice = resolveProseVoice(config?.generation?.defaultProseVoice || config?.defaultProseVoice || 'natural');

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
    proseVoice,
    config,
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
