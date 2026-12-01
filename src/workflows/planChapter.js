import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import {
  PLAN_CHAPTER_SYSTEM_PROMPT,
  PLAN_CHAPTER_HEADER_SYSTEM_PROMPT,
  PLAN_SINGLE_BEAT_SYSTEM_PROMPT,
  GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT,
  buildHierarchyContext,
  buildStoryBibleContext,
  buildPlanningCreativityDirective
} from '../llm/prompts.js';
import {
  loadInstructions,
  getExecutionProfile,
  PLANNING_CREATIVITY_LEVELS
} from '../config/configManager.js';
import { setActiveBeat, loadState } from '../config/stateManager.js';
import { createBackup } from '../config/backupManager.js';
import { parseBeatsFromPlan, parseChapterPlanHeader } from './writeChapter.js';
import { syncAllFiles } from '../rag/fileSync.js';
import { resolveUiAdapter, isEscapeBack, ESCAPE_BACK } from '../ui/uiAdapter.js';
import {
  saveCondensedBeatPlan,
  loadPlanningContinuityContext,
  loadStoryContextForChapter
} from '../config/condensedManager.js';

async function syncPlanIndex({ cwd, planFile, chapterNum, vectorStore, embedder, config }) {
  if (vectorStore && typeof vectorStore.syncFile === 'function') {
    await vectorStore.syncFile(planFile, 'project-plan', {
      chapter_number: chapterNum,
      authority_tier: 2
    });
    return;
  }
  if (vectorStore && embedder) {
    await syncAllFiles({ cwd, vectorStore, embedder, config });
  }
}

export function padChapter(num) {
  return String(num).padStart(2, '0');
}

export function stripCreativityComments(text = '') {
  return String(text || '')
    .replace(/<!--\s*(?:planning|beat)-creativity:[^>]*-->\s*\n?/gi, '')
    .trim();
}

export function upsertChapterCreativityComment(planContent = '', level = 'balanced') {
  const normLevel = PLANNING_CREATIVITY_LEVELS.includes(String(level || '').toLowerCase().trim())
    ? String(level).toLowerCase().trim()
    : 'balanced';
  const comment = `<!-- planning-creativity: ${normLevel} -->`;
  const cleaned = String(planContent || '').replace(/<!--\s*planning-creativity:[^>]*-->\s*\n?/gi, '');

  if (/^#\s+[^\n]+/m.test(cleaned)) {
    return cleaned.replace(/^(#\s+[^\n]+)/m, `$1\n${comment}`);
  }
  return `${comment}\n${cleaned}`;
}

export function upsertBeatCreativityComment(beatBlock = '', level = 'balanced') {
  const normLevel = PLANNING_CREATIVITY_LEVELS.includes(String(level || '').toLowerCase().trim())
    ? String(level).toLowerCase().trim()
    : 'balanced';
  const comment = `<!-- beat-creativity: ${normLevel} -->`;
  const cleaned = String(beatBlock || '').replace(/<!--\s*beat-creativity:[^>]*-->\s*\n?/gi, '').trim();

  if (/^###\s+Beat\s+\d+[^\n]*/m.test(cleaned)) {
    return cleaned.replace(/^(###\s+Beat\s+\d+[^\n]*)/m, `$1\n${comment}`);
  }
  return `${comment}\n${cleaned}`;
}

export function parseCreativityFlagFromArg(rawArg = '') {
  const str = String(rawArg || '').trim();
  if (!str) return { creativityArg: null, cleanArg: '' };

  const flagRegex = /(?:^|\s)--creativity(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(highly\s+expressive|expressive|balanced|low|off))(?=\s|$)/i;
  const match = str.match(flagRegex);
  if (!match) {
    return { creativityArg: null, cleanArg: str };
  }

  const candidate = String(match[1] || match[2] || match[3] || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const creativityArg = PLANNING_CREATIVITY_LEVELS.includes(candidate) ? candidate : null;
  const cleanArg = str.replace(match[0], ' ').replace(/\s+/g, ' ').trim();
  return { creativityArg, cleanArg };
}

function buildMacroStorySummaryString({ storySoFar = '', previousChapterSummary = '', currentChapterNum = 1 }) {
  return [
    storySoFar ? `### Story So Far (Chapters 1 to ${Math.max(1, currentChapterNum - 2)}):\n${storySoFar}` : '',
    previousChapterSummary ? `### Chapter ${currentChapterNum - 1} Summary:\n${previousChapterSummary}` : ''
  ].filter(Boolean).join('\n\n');
}

export async function promptPlanningCreativity(config = {}, options = {}) {
  const activeUi = resolveUiAdapter(options.ui);
  const configDefault = config?.generation?.planningCreativity || config?.defaultPlanningCreativity || config?.planningCreativity || 'balanced';
  const requestedDefault = String(options.defaultLevel || '').toLowerCase().trim();
  const defaultLevel = PLANNING_CREATIVITY_LEVELS.includes(requestedDefault) ? requestedDefault : configDefault;
  const allowBack = Boolean(options.allowBack);

  if (!activeUi.isInteractive) {
    return defaultLevel;
  }

  const choices = [
    {
      name: `${chalk.bold('balanced (0.5)')}          — Recommended: Grounded sensory micro-details & non-verbal subtext`,
      value: 'balanced'
    },
    {
      name: `${chalk.bold('low (0.3)')}               — Guided fidelity, minimal physical staging`,
      value: 'low'
    },
    {
      name: `${chalk.bold('off (0.1)')}               — Strict 1:1 literal blueprint, zero embellishment`,
      value: 'off'
    },
    {
      name: `${chalk.bold('expressive (0.7)')}        — Rich atmosphere, nuanced dramatic friction & dialogue proposals`,
      value: 'expressive'
    },
    {
      name: `${chalk.bold('highly expressive (0.9)')} — Bold canon-faithful scene angles, micro-twists & rich dialogue proposals`,
      value: 'highly expressive'
    }
  ];

  try {
    const res = await activeUi.select({
      message: options.message || `Select Planning Creativity Level [default: ${defaultLevel}]:`,
      choices,
      defaultValue: defaultLevel,
      showBackHint: allowBack
    });
    if (isEscapeBack(res)) {
      return allowBack ? ESCAPE_BACK : defaultLevel;
    }
    return res;
  } catch {
    return defaultLevel;
  }
}

async function promptBeatInputsWithCreativity({
  beatNum,
  isEditingExisting = false,
  initialEvents = '',
  initialNotes = '',
  defaultCreativity = 'balanced',
  explicitCreativity = null,
  skipTextPrompts = false,
  config = {},
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  let beatEvents = initialEvents;
  let beatNotes = initialNotes;
  let beatCreativity = explicitCreativity || defaultCreativity;

  if (!activeUi.isInteractive) {
    return {
      cancelled: false,
      beatEvents,
      beatNotes,
      beatCreativity
    };
  }

  const maxStep = explicitCreativity ? 1 : 2;
  let inputStep = skipTextPrompts ? 2 : 0;

  if (skipTextPrompts && explicitCreativity) {
    return {
      cancelled: false,
      beatEvents,
      beatNotes,
      beatCreativity
    };
  }

  while (inputStep >= 0 && inputStep <= maxStep) {
    if (inputStep === 0) {
      const ans = await activeUi.promptText({
        message: isEditingExisting
          ? `What changes or improvements would you like for Beat ${beatNum}? (Press Enter for dramatic polish):`
          : `What should happen in Beat ${beatNum}? (Brief ideas, plot action, or press Enter for AI direction):`,
        defaultValue: beatEvents,
        prefill: beatEvents ? 'editable' : 'tab',
        multiline: true
      });
      if (isEscapeBack(ans)) {
        return { cancelled: true, beatEvents, beatNotes, beatCreativity };
      }
      beatEvents = ans || '';
      inputStep = 1;
    } else if (inputStep === 1) {
      const ans = await activeUi.promptText({
        message: `Paste any author notes, dialogue lines, or beat instructions for Beat ${beatNum} (or press Enter to skip):`,
        defaultValue: beatNotes,
        prefill: beatNotes ? 'editable' : 'tab',
        multiline: true
      });
      if (isEscapeBack(ans)) {
        inputStep = 0;
        continue;
      }
      beatNotes = ans || '';
      inputStep = 2;
    } else if (inputStep === 2) {
      const picked = await promptPlanningCreativity(config, {
        defaultLevel: beatCreativity,
        message: `Select Planning Creativity for Beat ${beatNum} [default: ${beatCreativity}]:`,
        allowBack: true,
        ui: activeUi
      });
      if (isEscapeBack(picked)) {
        if (skipTextPrompts) {
          return { cancelled: true, beatEvents, beatNotes, beatCreativity };
        }
        inputStep = 1;
        continue;
      }
      beatCreativity = picked;
      break;
    }
  }

  return {
    cancelled: false,
    beatEvents,
    beatNotes,
    beatCreativity
  };
}

async function reviewWithCreativitySupport({
  reviewArgs,
  currentCreativity,
  config,
  creativityMessage = 'Select new planning creativity level:',
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  while (true) {
    const review = await activeUi.reviewDraft({
      ...reviewArgs,
      allowCreativityChange: true
    });
    if (review.action !== 'change_creativity') {
      return { review, nextCreativity: currentCreativity };
    }
    const picked = await promptPlanningCreativity(config, {
      defaultLevel: currentCreativity,
      message: creativityMessage,
      allowBack: true,
      ui: activeUi
    });
    if (!isEscapeBack(picked)) {
      return {
        review: { action: 'change_creativity', content: review.content },
        nextCreativity: picked
      };
    }
  }
}

function assemblePlanningStyle(config = {}) {
  const enhanced = (config.enhancedWritingStyle || '').trim();
  const core = (config.writingStyle || '').trim();
  if (enhanced && core && core !== enhanced) {
    return `${enhanced}\n\nAuthor Core Preferences: ${core}`;
  }
  return enhanced || core || '';
}

async function retrieveScopedPlanContext({
  searchQuery = '',
  embedder,
  vectorStore,
  reranker,
  topKBible = 5,
  topKSupp = 3,
  isPaid = false
}) {
  if (!searchQuery || !searchQuery.trim() || !embedder || !vectorStore || !reranker) {
    return { tier1: [], tier2: [], tier3: [] };
  }
  try {
    const queryVector = await embedder.embedQuery(searchQuery);
    const bibleCandidates = await vectorStore.hybridSearch({
      queryText: searchQuery,
      queryVector,
      vectorTopK: 15,
      bm25TopK: 15,
      sourceTypes: isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'],
      authorityTiers: [1],
      isPaid
    });
    const rerankedBible = await reranker.rerank({
      queryText: searchQuery,
      candidates: bibleCandidates,
      topK: topKBible
    });
    const tier1 = rerankedBible.filter((c) => Number(c.authority_tier) === 1);

    let tier2 = [];
    let tier3 = [];
    if (topKSupp > 0) {
      const suppCandidates = await vectorStore.hybridSearch({
        queryText: searchQuery,
        queryVector,
        vectorTopK: 10,
        bm25TopK: 10,
        sourceTypes: ['chapter', 'chapter-summary', 'condensed-story-so-far', 'conversation'],
        authorityTiers: [2, 3],
        isPaid
      });
      if (suppCandidates && suppCandidates.length > 0) {
        const rerankedSupp = await reranker.rerank({
          queryText: searchQuery,
          candidates: suppCandidates,
          topK: topKSupp
        });
        tier2 = rerankedSupp.filter((c) => Number(c.authority_tier) === 2);
        tier3 = rerankedSupp.filter((c) => Number(c.authority_tier) === 3);
      }
    }
    return { tier1, tier2, tier3 };
  } catch {
    return { tier1: [], tier2: [], tier3: [] };
  }
}

// Retained for backwards-compatible external imports; planning workflows now use loadStoryContextForChapter.
export async function loadPastChapterSummaries(cwd = process.cwd(), currentChapterNum = 1) {
  const summaries = [];
  const projectDir = path.join(cwd, 'project');

  for (let i = 1; i < currentChapterNum; i++) {
    const chName = `chapter-${padChapter(i)}`;
    const sumPath = path.join(projectDir, chName, 'summary.md');
    try {
      const text = await fs.readFile(sumPath, 'utf8');
      summaries.push(`### Chapter ${i} Summary:\n${text.trim()}`);
    } catch {}
  }

  return summaries.join('\n\n');
}

export function validatePlanFormat(planText) {
  const beatRegex = /^### Beat (\d+): (.+)$/gm;
  const matches = [...planText.matchAll(beatRegex)];
  return {
    valid: matches.length > 0,
    beatCount: matches.length,
    matches
  };
}

/**
 * Updates or inserts a beat block into plan.md content,
 * maintaining strict numerical order of all beats.
 */
export function updateBeatInPlan(planContent = '', targetBeatNum, newBeatBlock = '') {
  if (!planContent || !planContent.trim()) {
    return `# Chapter Plan\n\n## Beats\n\n${newBeatBlock.trim()}\n`;
  }

  const beatRegex = /^### Beat (\d+):/gm;
  const matches = [...planContent.matchAll(beatRegex)];

  if (matches.length === 0) {
    if (planContent.includes('## Beats')) {
      return `${planContent.trim()}\n\n${newBeatBlock.trim()}\n`;
    }
    return `${planContent.trim()}\n\n## Beats\n\n${newBeatBlock.trim()}\n`;
  }

  const preamble = planContent.slice(0, matches[0].index).trimEnd();
  const lastBeatStartIndex = matches[matches.length - 1].index;
  const afterLastBeat = planContent.slice(lastBeatStartIndex);

  let postscript = '';
  const postSectionMatch = afterLastBeat.match(/\n(##\s+[^\n]+[\s\S]*)$/);
  let lastBeatEndIndex = planContent.length;
  if (postSectionMatch) {
    postscript = postSectionMatch[1].trim();
    lastBeatEndIndex = lastBeatStartIndex + postSectionMatch.index;
  }

  const beats = [];
  for (let i = 0; i < matches.length; i++) {
    const num = parseInt(matches[i][1], 10);
    const startIdx = matches[i].index;
    const endIdx = i < matches.length - 1 ? matches[i + 1].index : lastBeatEndIndex;
    const rawBlock = planContent.slice(startIdx, endIdx).trim();
    beats.push({ num, rawBlock });
  }

  const existingIdx = beats.findIndex((b) => b.num === targetBeatNum);
  if (existingIdx !== -1) {
    beats[existingIdx] = { num: targetBeatNum, rawBlock: newBeatBlock.trim() };
  } else {
    beats.push({ num: targetBeatNum, rawBlock: newBeatBlock.trim() });
    beats.sort((a, b) => a.num - b.num);
  }

  const beatsText = beats.map((b) => b.rawBlock).join('\n\n');
  return postscript
    ? `${preamble}\n\n${beatsText}\n\n${postscript}\n`
    : `${preamble}\n\n${beatsText}\n`;
}

/**
 * Workflow to plan or edit a specific beat in a chapter plan.
 */
export async function runEditSingleBeatPlanWorkflow({
  chapterNum,
  targetBeatNum,
  planFile,
  chapterDir,
  existingPlan = '',
  existingBeats = [],
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  userGuidance = '',
  explicitCreativity = null,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const padded = padChapter(chapterNum);
  const relPlanPath = `project/chapter-${padded}/plan.md`;
  const relCondensedPath = `.condensed/chapters/chapter-${padded}/chapter-so-far.md`;
  let targetNum = typeof targetBeatNum === 'number' ? targetBeatNum : null;

  if (targetBeatNum === 'add' || targetNum === null) {
    targetNum = existingBeats.length > 0
      ? Math.max(...existingBeats.map((b) => b.num)) + 1
      : 1;
  }

  const matchedBeat = existingBeats.find((b) => b.num === targetNum);
  const isEditingExisting = Boolean(matchedBeat);
  const existingHeader = parseChapterPlanHeader(existingPlan);
  const configDefaultCreativity = config?.generation?.planningCreativity || config?.defaultPlanningCreativity || config?.planningCreativity || 'balanced';
  const defaultBeatCreativity = explicitCreativity || matchedBeat?.planningCreativity || existingHeader.planningCreativity || configDefaultCreativity;

  if (isEditingExisting) {
    activeUi.notify('cyan', `\n  Editing Planned Beat ${targetNum} of Chapter ${chapterNum}: "${matchedBeat.title}"`);
  } else {
    activeUi.notify('cyan', `\n  Adding Beat ${targetNum} to Chapter ${chapterNum} Plan`);
  }

  let beatEditMode = 'generate_prompt';
  let beatEvents = '';
  let beatNotes = '';
  let guidance = userGuidance;
  let selectedPlanningCreativity = defaultBeatCreativity;

  while (true) {
    if (isEditingExisting && !userGuidance && activeUi.isInteractive) {
      try {
        beatEditMode = await activeUi.select({
          message: `Beat ${targetNum} plan already exists ("${matchedBeat.title}"). How would you like to edit it?`,
          choices: [
            { name: '1. Generate with additional prompt (AI re-planning with instructions)', value: 'generate_prompt' },
            { name: activeUi.isCli ? '2. Open in editor (manual edits to beat plan)' : '2. Edit directly in Center Pane', value: 'editor' },
            { name: '← Cancel / Return', value: 'cancel' }
          ]
        });
      } catch {
        beatEditMode = 'generate_prompt';
      }

      if (isEscapeBack(beatEditMode) || beatEditMode === 'cancel') {
        return '__back__';
      }

      if (beatEditMode === 'editor') {
        const rawToEdit = stripCreativityComments(
          matchedBeat.rawBlock || `### Beat ${matchedBeat.num}: ${matchedBeat.title}\n- **Characters:** ${matchedBeat.characters || ''}\n- **Setting:** ${matchedBeat.location || ''}\n- **Beat Outline:**\n${matchedBeat.beatOutline || matchedBeat.action || ''}\n- **Author's Notes:** ${matchedBeat.authorNotes || matchedBeat.goalHook || ''}\n- **Beat Instructions:** ${matchedBeat.beatInstructions || ''}`
        );
        const editedRes = await activeUi.editDocument({
          kind: 'beat_plan',
          title: `Edit Chapter ${chapterNum} Beat ${targetNum} Plan`,
          content: rawToEdit,
          preferredEditor: config.editor,
          targetPath: relPlanPath
        });
        const editedBeatPlan = editedRes.content;

        activeUi.printPreview(`--- Beat ${targetNum} Plan Preview ---`, editedBeatPlan);

        const review = await activeUi.reviewDraft({
          draftContent: editedBeatPlan,
          previousContent: rawToEdit,
          targetPath: relPlanPath,
          itemLabel: `Chapter ${chapterNum} Beat ${targetNum} Plan`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: config.models?.large || 'openai/gpt-oss-120b'
        });

        if (review.action === 'back') {
          continue;
        }
        if (review.action !== 'accept') {
          activeUi.notify('warn', `\nBeat ${targetNum} edits discarded.`);
          return '__back__';
        }

        const editedClean = review.content.trim();
        const finalBeatPlan = matchedBeat?.planningCreativity
          ? upsertBeatCreativityComment(editedClean, matchedBeat.planningCreativity)
          : editedClean;

        await fs.mkdir(chapterDir, { recursive: true });
        await createBackup(planFile, cwd);

        const updatedPlan = updateBeatInPlan(existingPlan, targetNum, finalBeatPlan);
        await fs.writeFile(planFile, updatedPlan, 'utf8');

        const updatedBeats = parseBeatsFromPlan(updatedPlan);
        const matched = updatedBeats.find((b) => b.num === targetNum) || { num: targetNum, title: `Beat ${targetNum}`, rawBlock: finalBeatPlan };
        const condenseSpinner = activeUi.spinner(`Condensing Beat ${targetNum} plan with 20B model...`).start();
        try {
          await saveCondensedBeatPlan({
            chapterNum,
            beatNum: targetNum,
            beatTitle: matched.title,
            planText: finalBeatPlan,
            groqClient,
            cwd,
            config
          });
          condenseSpinner.succeed(`Beat ${targetNum} condensed into ${relCondensedPath}`);
        } catch (err) {
          condenseSpinner.fail(`Failed to condense Beat ${targetNum} plan: ${err.message}`);
        }

        activeUi.notify('success', `\nBeat ${targetNum} saved into ${relPlanPath}`);
        activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });

        const syncSpinner = activeUi.spinner('Syncing updated plan to LanceDB...').start();
        try {
          await syncPlanIndex({ cwd, planFile, chapterNum, vectorStore, embedder, config });
          syncSpinner.succeed('Updated plan indexed into LanceDB.');
        } catch (err) {
          syncSpinner.warn(`LanceDB indexing warning: ${err.message}`);
        }

        return;
      }
    }

    if (activeUi.isInteractive) {
      const inputRes = await promptBeatInputsWithCreativity({
        beatNum: targetNum,
        isEditingExisting,
        initialEvents: beatEvents,
        initialNotes: beatNotes,
        defaultCreativity: selectedPlanningCreativity,
        explicitCreativity,
        skipTextPrompts: Boolean(userGuidance),
        config,
        ui: activeUi
      });

      if (inputRes.cancelled) {
        if (isEditingExisting) {
          continue;
        }
        return '__back__';
      }

      beatEvents = inputRes.beatEvents;
      beatNotes = inputRes.beatNotes;
      selectedPlanningCreativity = inputRes.beatCreativity;

      if (!userGuidance) {
        guidance = [
          beatEvents?.trim() ? `Beat Events & Outline:\n${beatEvents.trim()}` : '',
          beatNotes?.trim() ? `Author's Notes & Instructions:\n${beatNotes.trim()}` : ''
        ].filter(Boolean).join('\n\n');
      }
    }

    const spinner = activeUi.spinner('Gathering story lore & beat context...').start();
    const instructions = await loadInstructions(cwd);
    const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({
      currentChapterNum: chapterNum,
      cwd
    });
    const pastSummaries = buildMacroStorySummaryString({
      storySoFar,
      previousChapterSummary,
      currentChapterNum: chapterNum
    });

    const { previousBeatPlan, priorCondensedPlans, nextBeatCondensedPlan } = await loadPlanningContinuityContext({
      chapterNum,
      activeBeatNum: targetNum,
      allBeatsInPlan: existingBeats,
      cwd,
      includeNextBeatForesight: true
    });

    const searchQuery = [guidance, matchedBeat?.title, matchedBeat?.characters, matchedBeat?.location]
      .filter(Boolean)
      .join(' ') || `Chapter ${chapterNum} Beat ${targetNum}`;

    const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
    const { tier1, tier2, tier3 } = await retrieveScopedPlanContext({
      searchQuery,
      embedder,
      vectorStore,
      reranker,
      isPaid
    });

    spinner.succeed('Context assembled.');

    const hierarchyXml = buildHierarchyContext({
      instructions,
      tier1Chunks: tier1,
      tier2Chunks: tier2,
      pastChapterSummaries: pastSummaries,
      tier3Chunks: tier3,
      rollingSummary: conversationMgr?.getRollingSummary ? conversationMgr.getRollingSummary() : ''
    });

    const activeStyle = assemblePlanningStyle(config);
    const beatContextBlock = [
      priorCondensedPlans.length > 0 ? `Prior Beats in Chapter ${chapterNum} (Condensed):\n${priorCondensedPlans.map((p) => `- ${p}`).join('\n')}` : '',
      previousBeatPlan ? `Immediate Preceding Beat Plan (Beat ${targetNum - 1} Full Plan):\n${previousBeatPlan}` : '',
      nextBeatCondensedPlan ? `Next Planned Beat Foresight:\n- ${nextBeatCondensedPlan}` : ''
    ].filter(Boolean).join('\n\n') || '(No other beats planned yet)';

    const chapterFoundationBlock = (existingHeader.title || existingHeader.chapterSummary || existingHeader.chapterInstructions)
      ? `<chapter_foundation>\nChapter Title: ${existingHeader.title || `Chapter ${chapterNum}`}\n${existingHeader.chapterSummary ? `Chapter Summary: ${existingHeader.chapterSummary}\n` : ''}${existingHeader.chapterInstructions ? `Chapter Instructions: ${existingHeader.chapterInstructions}\n` : ''}</chapter_foundation>\n\n`
      : '';

    let currentFeedback = '';
    let accepted = false;
    let finalBeatPlan = '';
    let returnedBackFromReview = false;
    const largeModel = config.models?.large || 'openai/gpt-oss-120b';

    while (!accepted) {
      const profile = getExecutionProfile('PLAN_BEAT', config, selectedPlanningCreativity);
      const creativityDirective = buildPlanningCreativityDirective(selectedPlanningCreativity, 'beat');
      const planTemp = profile.temperaturePlan;
      const reasoningEffort = profile.reasoningEffort;
      const maxTokens = profile.maxTokens;

      const beatSpinner = activeUi.spinner(
        isEditingExisting
          ? `Re-planning Beat ${targetNum} for Chapter ${chapterNum} (${selectedPlanningCreativity}, temp ${planTemp})...`
          : `Drafting Beat ${targetNum} for Chapter ${chapterNum} (${selectedPlanningCreativity}, temp ${planTemp})...`
      ).start();

      try {
        const userPrompt = `${hierarchyXml}

<writing_style_and_pacing_rules>
${activeStyle || '(Standard literary prose guidelines)'}
</writing_style_and_pacing_rules>

${chapterFoundationBlock}${creativityDirective}

<chapter_context>
Chapter ${chapterNum} Surrounding Beats:
${beatContextBlock}
</chapter_context>

${isEditingExisting ? `
<current_beat_draft_to_revise>
${stripCreativityComments(matchedBeat.rawBlock)}
</current_beat_draft_to_revise>

### REVISION & IMPROVEMENT OBJECTIVE FOR BEAT ${targetNum}:
${guidance || 'Improve the beat structure, deepen character motivation, and ensure smooth scene transitions.'}
` : `
### OBJECTIVE FOR NEW BEAT ${targetNum}:
${guidance || 'Plan an impactful new beat advancing the chapter story arc seamlessly.'}
`}
${currentFeedback ? `\nRevision Feedback from previous attempt:\n${currentFeedback}` : ''}

Generate the streamlined planning blueprint for Beat ${targetNum} matching:
### Beat ${targetNum}: [Short Beat Title]
- **Characters:** [Comma-separated character names matching Story Bible]
- **Setting:** [Location and time/environment]
- **Beat Outline:**
1. [Concrete physical action and level-appropriate grounded details]
2. Speaker to Listener (how): "Verbatim line"
3. [Physical reaction, non-verbal interaction, or subsequent step]
- **Author's Notes:** [Captures how and what the author wants to achieve: the emotional texture, subtext, and creative vision for this specific beat.]
- **Beat Instructions:** [Concise beat-level prose directives: pacing, tone, and emotional distance. NO camera/screenplay jargon.]`;

        if (groqClient?.quotaManager) {
          const cd = config?.cooldownSeconds !== undefined ? config.cooldownSeconds : (activeUi.isInteractive ? 45 : 0);
          await groqClient.quotaManager.enforceGenerationCooldown({
            cooldownSeconds: cd,
            isPaid,
            onWait: activeUi.createCooldownHandler?.({ isPaid, model: largeModel, reason: 'cooldown' }),
            signal: activeUi.signal
          });
        }

        finalBeatPlan = await groqClient.chatCompletion({
          model: 'large',
          messages: [
            { role: 'system', content: PLAN_SINGLE_BEAT_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt }
          ],
          temperature: planTemp,
          maxTokens,
          reasoningEffort,
          sessionId: `plan_chapter_${chapterNum}_beat_${targetNum}`,
          workflow: 'PLAN_BEAT'
        });

        beatSpinner.succeed(`Generated Beat ${targetNum} plan (${selectedPlanningCreativity}, temp ${planTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        beatSpinner.fail(`Failed to generate beat plan: ${err.message}`);
        return;
      }

      activeUi.printPreview(`--- Beat ${targetNum} Plan Preview ---`, finalBeatPlan);

      const { review, nextCreativity } = await reviewWithCreativitySupport({
        reviewArgs: {
          draftContent: finalBeatPlan,
          previousContent: matchedBeat ? stripCreativityComments(matchedBeat.rawBlock || '') : '',
          targetPath: relPlanPath,
          itemLabel: `Chapter ${chapterNum} Beat ${targetNum} Plan`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: largeModel
        },
        currentCreativity: selectedPlanningCreativity,
        config,
        creativityMessage: `Select new Planning Creativity for Beat ${targetNum}:`,
        ui: activeUi
      });

      if (review.action === 'accept') {
        finalBeatPlan = upsertBeatCreativityComment(review.content.trim(), selectedPlanningCreativity);
        accepted = true;
      } else if (review.action === 'change_creativity') {
        selectedPlanningCreativity = nextCreativity;
      } else if (review.action === 'retry') {
        currentFeedback = review.feedback || 'Please refine the action and goal/hook.';
      } else if (review.action === 'back') {
        activeUi.notify('warn', `\nBeat ${targetNum} plan draft discarded.`);
        if (!userGuidance && activeUi.isInteractive) {
          returnedBackFromReview = true;
          break;
        }
        return '__back__';
      }
    }

    if (returnedBackFromReview) {
      continue;
    }

    await fs.mkdir(chapterDir, { recursive: true });
    await createBackup(planFile, cwd);

    const updatedPlan = updateBeatInPlan(existingPlan, targetNum, finalBeatPlan);
    await fs.writeFile(planFile, updatedPlan, 'utf8');

    const updatedBeats = parseBeatsFromPlan(updatedPlan);
    const matched = updatedBeats.find((b) => b.num === targetNum) || { num: targetNum, title: `Beat ${targetNum}`, rawBlock: finalBeatPlan };
    const condenseSpinner = activeUi.spinner(`Condensing Beat ${targetNum} plan with 20B model...`).start();
    try {
      await saveCondensedBeatPlan({
        chapterNum,
        beatNum: targetNum,
        beatTitle: matched.title,
        planText: finalBeatPlan,
        groqClient,
        cwd,
        config
      });
      condenseSpinner.succeed(`Beat ${targetNum} condensed into ${relCondensedPath}`);
    } catch (err) {
      condenseSpinner.fail(`Failed to condense Beat ${targetNum} plan: ${err.message}`);
    }

    activeUi.notify('success', `\nBeat ${targetNum} saved into ${relPlanPath}`);
    activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });

    const syncSpinner = activeUi.spinner('Indexing updated plan into LanceDB...').start();
    try {
      await syncPlanIndex({ cwd, planFile, chapterNum, vectorStore, embedder, config });
      syncSpinner.succeed('Updated plan indexed into LanceDB.');
    } catch (err) {
      syncSpinner.fail(`Indexing failed: ${err.message}`);
    }

    break;
  }
}

export async function runPlanChapterWorkflow({
  chapterArg,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  let chapterNum = NaN;
  let targetBeatNum = null;
  let userGuidance = '';
  let explicitCreativity = null;

  if (typeof chapterArg === 'number') {
    chapterNum = chapterArg;
  } else if (typeof chapterArg === 'string') {
    const parsedFlag = parseCreativityFlagFromArg(chapterArg);
    explicitCreativity = parsedFlag.creativityArg;
    const clean = parsedFlag.cleanArg;

    const addMatch = clean.match(/^(\d+)\s+(?:--?add|add)(?:\s+(.*))?$/i);
    const beatFlagMatch = clean.match(/^(\d+)\s+--beat(?:=|\s+)(\d+)(?:\s+(.*))?$/i);
    const twoNumMatch = clean.match(/^(\d+)\s+(\d+)(?:\s+(.*))?$/);
    const singleNumMatch = clean.match(/^(\d+)(?:\s+(.*))?$/);

    if (addMatch) {
      chapterNum = parseInt(addMatch[1], 10);
      targetBeatNum = 'add';
      userGuidance = (addMatch[2] || '').trim();
    } else if (beatFlagMatch) {
      chapterNum = parseInt(beatFlagMatch[1], 10);
      targetBeatNum = parseInt(beatFlagMatch[2], 10);
      userGuidance = (beatFlagMatch[3] || '').trim();
    } else if (twoNumMatch) {
      chapterNum = parseInt(twoNumMatch[1], 10);
      targetBeatNum = parseInt(twoNumMatch[2], 10);
      userGuidance = (twoNumMatch[3] || '').trim();
    } else if (singleNumMatch) {
      chapterNum = parseInt(singleNumMatch[1], 10);
      userGuidance = (singleNumMatch[2] || '').trim();
    }
  }

  if (isNaN(chapterNum) || chapterNum < 1) {
    if (activeUi.isInteractive) {
      try {
        const state = await loadState(cwd);
        const chInput = await activeUi.promptText({
          message: 'Enter chapter number to plan:',
          defaultValue: String(state.activeChapter || 1),
          prefill: 'editable'
        });
        if (isEscapeBack(chInput)) {
          return;
        }
        chapterNum = parseInt(chInput, 10);
      } catch {}
    }
  }

  if (isNaN(chapterNum) || chapterNum < 1) {
    activeUi.notify('warn', 'Please specify a valid chapter number to plan.');
    return;
  }

  const padded = padChapter(chapterNum);
  const chapterDir = path.join(cwd, 'project', `chapter-${padded}`);
  const planFile = path.join(chapterDir, 'plan.md');
  const relPlanPath = `project/chapter-${padded}/plan.md`;
  const relCondensedPath = `.condensed/chapters/chapter-${padded}/chapter-so-far.md`;

  let existingPlan = '';
  let hasExistingPlan = false;
  try {
    existingPlan = await fs.readFile(planFile, 'utf8');
    hasExistingPlan = Boolean(existingPlan && existingPlan.trim());
  } catch {}

  const existingBeats = hasExistingPlan ? parseBeatsFromPlan(existingPlan) : [];
  const existingHeader = hasExistingPlan ? parseChapterPlanHeader(existingPlan) : { planningCreativity: '' };
  let startWritingAfterPlan = false;

  if (targetBeatNum !== null) {
    await runEditSingleBeatPlanWorkflow({
      chapterNum,
      targetBeatNum,
      planFile,
      chapterDir,
      existingPlan,
      existingBeats,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      userGuidance,
      explicitCreativity,
      ui: activeUi
    });
    return;
  }

  let isEditingFullPlan = false;
  if (hasExistingPlan) {
    activeUi.notify('cyan', `\n  Chapter ${chapterNum} already has a plan (${existingBeats.length} beats present).`);
    activeUi.notify('warn', '  Entering Chapter Plan Edit Mode...');

    while (true) {
      let planAction = 'edit_full_plan';
      if (activeUi.isInteractive) {
        try {
          planAction = await activeUi.select({
            message: `Chapter ${chapterNum} plan already exists. Choose an action:`,
            choices: [
              { name: `1. Edit an already planned beat (Choose from Beats 1–${existingBeats.length})`, value: 'edit_beat' },
              { name: `2. Add a new beat to chapter plan (Beat ${existingBeats.length + 1})`, value: 'add_beat' },
              { name: `3. Edit / Revise entire chapter plan (AI prompt re-planning or open in editor)`, value: 'edit_full_plan' },
              { name: `4. Re-plan from scratch (overwrite existing plan)`, value: 'scratch' },
              { name: `← Cancel / Return`, value: 'cancel' }
            ]
          });
        } catch {
          planAction = 'edit_full_plan';
        }
      }

      if (isEscapeBack(planAction) || planAction === 'cancel') {
        return;
      }
      if (planAction === 'edit_beat') {
        let chosenBeat = 1;
        if (activeUi.isInteractive) {
          try {
            chosenBeat = await activeUi.select({
              message: `Select beat in Chapter ${chapterNum} plan to edit:`,
              choices: existingBeats.map((b) => ({
                name: `Beat ${b.num}: ${b.title}`,
                value: b.num
              }))
            });
          } catch {
            chosenBeat = 1;
          }
        }
        if (isEscapeBack(chosenBeat)) {
          continue;
        }
        const res = await runEditSingleBeatPlanWorkflow({
          chapterNum,
          targetBeatNum: chosenBeat,
          planFile,
          chapterDir,
          existingPlan,
          existingBeats,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config,
          userGuidance,
          explicitCreativity,
          ui: activeUi
        });
        if (res === '__back__') {
          continue;
        }
        return;
      }
      if (planAction === 'add_beat') {
        const res = await runEditSingleBeatPlanWorkflow({
          chapterNum,
          targetBeatNum: 'add',
          planFile,
          chapterDir,
          existingPlan,
          existingBeats,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config,
          userGuidance,
          explicitCreativity,
          ui: activeUi
        });
        if (res === '__back__') {
          continue;
        }
        return;
      }
      if (planAction === 'scratch') {
        isEditingFullPlan = false;
        break;
      }
      if (planAction === 'edit_full_plan') {
        isEditingFullPlan = true;
        break;
      }
    }
  }

  activeUi.notify(
    'cyan',
    isEditingFullPlan
      ? `\n  Editing Chapter ${chapterNum} Plan (${relPlanPath})`
      : `\n  Planning Chapter ${chapterNum} (${relPlanPath})`
  );

  let fullPlanEditMode = 'generate_prompt';
  if (isEditingFullPlan && !userGuidance && activeUi.isInteractive) {
    try {
      fullPlanEditMode = await activeUi.select({
        message: `Chapter ${chapterNum} plan already exists. How would you like to edit it?`,
        choices: [
          { name: '1. Generate with additional prompt (AI re-planning with instructions)', value: 'generate_prompt' },
          { name: activeUi.isCli ? '2. Open in editor (manual edits to plan.md)' : '2. Edit directly in Center Pane', value: 'editor' },
          { name: '← Cancel / Return', value: 'cancel' }
        ]
      });
    } catch {
      fullPlanEditMode = 'generate_prompt';
    }
  }

  if (isEscapeBack(fullPlanEditMode) || fullPlanEditMode === 'cancel') {
    return;
  }

  if (fullPlanEditMode === 'editor') {
    const editedRes = await activeUi.editDocument({
      kind: 'plan',
      title: `Edit Chapter ${chapterNum} Plan`,
      content: existingPlan,
      preferredEditor: config.editor,
      targetPath: relPlanPath
    });
    const editedPlan = editedRes.content;

    activeUi.printPreview(`--- Chapter ${chapterNum} Plan Preview ---`, editedPlan);

    const review = await activeUi.reviewDraft({
      draftContent: editedPlan,
      previousContent: existingPlan,
      targetPath: relPlanPath,
      itemLabel: `Chapter ${chapterNum} Plan`,
      allowPause: false,
      preferredEditor: config.editor,
      quotaManager: groqClient?.quotaManager,
      config,
      model: config.models?.large || 'openai/gpt-oss-120b'
    });

    if (review.action !== 'accept') {
      activeUi.notify('warn', `\nChapter ${chapterNum} plan edits discarded.`);
      return;
    }

    await fs.mkdir(chapterDir, { recursive: true });
    await createBackup(planFile, cwd);
    await fs.writeFile(planFile, review.content.trim() + '\n', 'utf8');

    const parsedBeats = parseBeatsFromPlan(review.content);
    if (parsedBeats.length > 0) {
      const condenseSpinner = activeUi.spinner(`Condensing ${parsedBeats.length} beats into .condensed with 20B model...`).start();
      try {
        for (const beat of parsedBeats) {
          await saveCondensedBeatPlan({
            chapterNum,
            beatNum: beat.num,
            beatTitle: beat.title,
            planText: beat.rawBlock || `${beat.title}: ${beat.action}`,
            groqClient,
            cwd,
            config
          });
        }
        condenseSpinner.succeed(`All ${parsedBeats.length} beats condensed into ${relCondensedPath}`);
      } catch (err) {
        condenseSpinner.fail(`Failed to condense beat plans: ${err.message}`);
      }
    }

    activeUi.notify('success', `\nChapter ${chapterNum} plan saved to ${relPlanPath}`);
    activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });

    const syncSpinner = activeUi.spinner('Syncing updated plan to LanceDB...').start();
    try {
      await syncPlanIndex({ cwd, planFile, chapterNum, vectorStore, embedder, config });
      syncSpinner.succeed('Updated plan indexed into LanceDB.');
    } catch (err) {
      syncSpinner.warn(`LanceDB indexing warning: ${err.message}`);
    }

    return;
  }

  let guidance = userGuidance;
  let chEvents = '';
  let chNotes = '';
  if (!guidance && activeUi.isInteractive) {
    let inputStep = 0;
    while (inputStep >= 0 && inputStep <= 1) {
      if (inputStep === 0) {
        const ans = await activeUi.promptText({
          message: isEditingFullPlan
            ? `What changes or improvements would you like to make to Chapter ${chapterNum} plan? (Press Enter for structural polish):`
            : `What happens in Chapter ${chapterNum}? (Brief ideas, plot action, or press Enter for AI direction):`,
          defaultValue: chEvents,
          prefill: chEvents ? 'editable' : 'tab',
          multiline: true
        });
        if (isEscapeBack(ans)) {
          return;
        }
        chEvents = ans || '';
        inputStep = 1;
      } else if (inputStep === 1) {
        const ans = await activeUi.promptText({
          message: `Paste any author notes, constraints, or chapter instructions for Chapter ${chapterNum} (or press Enter to skip):`,
          defaultValue: chNotes,
          prefill: chNotes ? 'editable' : 'tab',
          multiline: true
        });
        if (isEscapeBack(ans)) {
          inputStep = 0;
          continue;
        }
        chNotes = ans || '';
        break;
      }
    }
    guidance = [
      chEvents?.trim() ? `Chapter Events & Plot Direction:\n${chEvents.trim()}` : '',
      chNotes?.trim() ? `Author's Notes & Chapter Instructions:\n${chNotes.trim()}` : ''
    ].filter(Boolean).join('\n\n');
  }

  const spinner = activeUi.spinner('Gathering story continuity & canonical sources...').start();

  const instructions = await loadInstructions(cwd);
  const { storySoFar: macroStorySoFar, previousChapterSummary: macroPrevSummary } = await loadStoryContextForChapter({
    currentChapterNum: chapterNum,
    cwd
  });
  const pastSummaries = buildMacroStorySummaryString({
    storySoFar: macroStorySoFar,
    previousChapterSummary: macroPrevSummary,
    currentChapterNum: chapterNum
  });

  const searchQuery = guidance.trim() || `Chapter ${chapterNum} plot progression and characters`;
  const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
  const { tier1, tier2, tier3 } = await retrieveScopedPlanContext({
    searchQuery,
    embedder,
    vectorStore,
    reranker,
    isPaid
  });

  spinner.succeed('Context assembled.');

  const hierarchyXml = buildHierarchyContext({
    instructions,
    tier1Chunks: tier1,
    tier2Chunks: tier2,
    pastChapterSummaries: pastSummaries,
    tier3Chunks: tier3,
    rollingSummary: conversationMgr?.getRollingSummary ? conversationMgr.getRollingSummary() : ''
  });

  const configDefaultCreativity = config?.generation?.planningCreativity || config?.defaultPlanningCreativity || config?.planningCreativity || 'balanced';
  const defaultChapterCreativity = explicitCreativity || (isEditingFullPlan ? existingHeader.planningCreativity : '') || configDefaultCreativity;
  let selectedPlanningCreativity = explicitCreativity || await promptPlanningCreativity(config, {
    defaultLevel: defaultChapterCreativity,
    message: `Select Chapter ${chapterNum} Planning Creativity [default: ${defaultChapterCreativity}]:`,
    ui: activeUi
  });
  if (isEscapeBack(selectedPlanningCreativity)) {
    return;
  }

  let finalPlan = '';
  const condensedBeatNums = new Set();
  const largeModel = config.models?.large || 'openai/gpt-oss-120b';

  if (!isEditingFullPlan) {
    activeUi.notify('cyan', `\n  Step 1: Planning Chapter ${chapterNum} Foundation (Summary & Instructions)...`);

    const chapterAuthorOutline = guidance.trim();

    // 1. Plan Chapter Header
    let headerAccepted = false;
    let headerFeedback = '';
    let chapterHeaderContent = '';

    while (!headerAccepted) {
      const headerProfile = getExecutionProfile('PLAN_CHAPTER_HEADER', config, selectedPlanningCreativity);
      const headerCreativityDirective = buildPlanningCreativityDirective(selectedPlanningCreativity, 'header');
      const headerTemp = headerProfile.temperaturePlan;
      const headerReasoning = headerProfile.reasoningEffort;
      const headerMaxTokens = headerProfile.maxTokens;

      const headerSpinner = activeUi.spinner(`Drafting Chapter ${chapterNum} Summary & Chapter Instructions (${selectedPlanningCreativity}, temp ${headerTemp})...`).start();
      try {
        const headerPrompt = `${hierarchyXml}

Target: Chapter ${chapterNum}
Author Guidance / Core Conflict:
${guidance.trim() || '(Rely on Story Bible and previous chapter arc)'}

${headerCreativityDirective}
${headerFeedback ? `\nRevision Feedback:\n${headerFeedback}` : ''}

Draft the Chapter Title, Chapter Summary (1-2 paragraphs), and Chapter Instructions (under 50 words) adhering strictly to the schema.`;

        if (groqClient?.quotaManager) {
          const cd = config?.cooldownSeconds !== undefined ? config.cooldownSeconds : (activeUi.isInteractive ? 45 : 0);
          await groqClient.quotaManager.enforceGenerationCooldown({
            cooldownSeconds: cd,
            isPaid,
            onWait: activeUi.createCooldownHandler?.({ isPaid, model: largeModel, reason: 'cooldown' }),
            signal: activeUi.signal
          });
        }

        chapterHeaderContent = await groqClient.chatCompletion({
          model: 'large',
          messages: [
            { role: 'system', content: PLAN_CHAPTER_HEADER_SYSTEM_PROMPT },
            { role: 'user', content: headerPrompt }
          ],
          temperature: headerTemp,
          maxTokens: headerMaxTokens,
          reasoningEffort: headerReasoning,
          sessionId: `plan_chapter_${chapterNum}`,
          workflow: 'PLAN_CHAPTER_HEADER'
        });

        headerSpinner.succeed(`Drafted Chapter ${chapterNum} Foundation (${selectedPlanningCreativity}, temp ${headerTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        headerSpinner.fail(`Failed to draft chapter foundation: ${err.message}`);
        return;
      }

      activeUi.printPreview(`--- Chapter ${chapterNum} Foundation Preview ---`, chapterHeaderContent);

      const { review, nextCreativity } = await reviewWithCreativitySupport({
        reviewArgs: {
          draftContent: chapterHeaderContent,
          targetPath: relPlanPath,
          itemLabel: `Chapter ${chapterNum} Foundation`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: largeModel
        },
        currentCreativity: selectedPlanningCreativity,
        config,
        creativityMessage: `Select new Chapter ${chapterNum} Planning Creativity:`,
        ui: activeUi
      });

      if (review.action === 'accept') {
        chapterHeaderContent = upsertChapterCreativityComment(review.content.trim(), selectedPlanningCreativity);
        headerAccepted = true;
      } else if (review.action === 'change_creativity') {
        selectedPlanningCreativity = nextCreativity;
      } else if (review.action === 'retry') {
        headerFeedback = review.feedback || 'Please refine the chapter summary and tone instructions.';
      } else if (review.action === 'back') {
        activeUi.notify('warn', `\nChapter ${chapterNum} foundation draft discarded.`);
        return;
      }
    }

    await fs.mkdir(chapterDir, { recursive: true });
    let currentPlanMarkdown = `${chapterHeaderContent}\n\n## Beats\n`;
    await fs.writeFile(planFile, currentPlanMarkdown, 'utf8');
    activeUi.emitMeta('files_changed', { paths: [relPlanPath] });

    const { title: chTitle, chapterSummary: chSummary, chapterInstructions: chInstructions } = parseChapterPlanHeader(currentPlanMarkdown);

    // 2. Plan Beats sequentially over multiple requests (Beats 1, 2, 3...)
    let currentBeatNum = 1;
    let continuePlanningBeats = true;

    while (continuePlanningBeats) {
      activeUi.notify('cyan', `\n  Step 2.${currentBeatNum}: Planning Beat ${currentBeatNum} for Chapter ${chapterNum}`);

      const inputRes = await promptBeatInputsWithCreativity({
        beatNum: currentBeatNum,
        isEditingExisting: false,
        defaultCreativity: selectedPlanningCreativity,
        explicitCreativity,
        config,
        ui: activeUi
      });

      if (inputRes.cancelled) {
        if (currentBeatNum > 1) {
          currentBeatNum--;
          continue;
        }
        return;
      }

      const beatGuidance = [
        inputRes.beatEvents?.trim() ? `Beat Events & Plot Outline:\n${inputRes.beatEvents.trim()}` : '',
        inputRes.beatNotes?.trim() ? `Author's Notes & Beat Instructions:\n${inputRes.beatNotes.trim()}` : ''
      ].filter(Boolean).join('\n\n');
      let beatCreativity = inputRes.beatCreativity;

      const existingPlanSoFar = await fs.readFile(planFile, 'utf8');
      const beatsSoFar = parseBeatsFromPlan(existingPlanSoFar);

      const { storySoFar, previousChapterSummary } = await loadStoryContextForChapter({
        currentChapterNum: chapterNum,
        cwd
      });

      const { previousBeatPlan, priorCondensedPlans } = await loadPlanningContinuityContext({
        chapterNum,
        activeBeatNum: currentBeatNum,
        allBeatsInPlan: beatsSoFar,
        cwd,
        includeNextBeatForesight: false
      });

      let beatTier1 = tier1;
      const perBeatQuery = [beatGuidance, chTitle, previousBeatPlan?.slice(0, 200)].filter(Boolean).join(' ');
      if (perBeatQuery.trim()) {
        const beatRag = await retrieveScopedPlanContext({
          searchQuery: perBeatQuery,
          embedder,
          vectorStore,
          reranker,
          topKBible: 5,
          topKSupp: 0,
          isPaid
        });
        if (beatRag.tier1.length > 0) {
          const seenIds = new Set(beatRag.tier1.map((c) => c.id));
          beatTier1 = [...beatRag.tier1, ...tier1.filter((c) => !seenIds.has(c.id))].slice(0, 5);
        }
      }

      let beatPlanDraft = '';
      let beatAccepted = false;
      let beatFeedback = '';

      while (!beatAccepted) {
        const beatProfile = getExecutionProfile('PLAN_CHAPTER_BEAT', config, beatCreativity);
        const beatCreativityDirective = buildPlanningCreativityDirective(beatCreativity, 'beat');
        const beatTemp = beatProfile.temperaturePlan;
        const beatReasoning = beatProfile.reasoningEffort;
        const beatMaxTokens = beatProfile.maxTokens;

        const beatSpinner = activeUi.spinner(`Drafting Beat ${currentBeatNum} Plan (${beatCreativity}, temp ${beatTemp})...`).start();
        try {
          const storyBibleXml = beatTier1.length > 0 ? buildStoryBibleContext(beatTier1) : '';
          const sysInstrXml = instructions && instructions.trim()
            ? `<system_instructions>\n${instructions.trim()}\n</system_instructions>\n\n`
            : '';

          const macroContinuityBlock = buildMacroStorySummaryString({
            storySoFar,
            previousChapterSummary,
            currentChapterNum: chapterNum
          });

          const beatContextBlock = [
            priorCondensedPlans.length > 0 ? `### Prior Beats in Chapter ${chapterNum} (Condensed):\n${priorCondensedPlans.map((p) => `- ${p}`).join('\n')}` : '',
            previousBeatPlan ? `### Immediate Preceding Beat Plan (Beat ${currentBeatNum - 1} Full Plan):\n${previousBeatPlan}` : ''
          ].filter(Boolean).join('\n\n') || '(First beat of this chapter)';

          const beatUserPrompt = `${sysInstrXml}${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${macroContinuityBlock ? `<macro_story_continuity>\n${macroContinuityBlock}\n</macro_story_continuity>\n\n` : ''}${chapterAuthorOutline ? `<chapter_author_outline>\nFull Chapter Arc & Milestones specified by Author:\n${chapterAuthorOutline}\n</chapter_author_outline>\n\n` : ''}<chapter_foundation>
Chapter Title: ${chTitle || `Chapter ${chapterNum}`}
Chapter Summary: ${chSummary}
${chInstructions ? `Chapter Instructions: ${chInstructions}` : ''}
</chapter_foundation>

<chapter_beats_context>
${beatContextBlock}
</chapter_beats_context>

${beatCreativityDirective}

### OBJECTIVE FOR BEAT ${currentBeatNum}:
${beatGuidance.trim() || (chapterAuthorOutline ? `Execute Beat ${currentBeatNum} precisely as specified in <chapter_author_outline>. Obey the exact sequence, verbatim dialogue, and intentional silences.` : 'Advance the chapter narrative arc with concrete character tension and pacing.')}
${beatFeedback ? `\nRevision Feedback from previous attempt:\n${beatFeedback}` : ''}

Generate the streamlined planning blueprint for Beat ${currentBeatNum} matching:
### Beat ${currentBeatNum}: [Short Beat Title]
- **Characters:** [Comma-separated character names matching Story Bible]
- **Setting:** [Location and time/environment]
- **Beat Outline:**
1. [Concrete physical action and level-appropriate grounded details]
2. Speaker to Listener (how): "Verbatim line"
3. [Physical reaction, non-verbal interaction, or subsequent step]
- **Author's Notes:** [Captures how and what the author wants to achieve: the emotional texture, subtext, and creative vision for this specific beat.]
- **Beat Instructions:** [Concise beat-level prose directives: pacing, tone, and emotional distance. NO camera/screenplay jargon.]`;

          if (groqClient?.quotaManager) {
            const cd = config?.cooldownSeconds !== undefined ? config.cooldownSeconds : (activeUi.isInteractive ? 45 : 0);
            await groqClient.quotaManager.enforceGenerationCooldown({
              cooldownSeconds: cd,
              isPaid,
              onWait: activeUi.createCooldownHandler?.({ isPaid, model: largeModel, reason: 'cooldown' }),
              signal: activeUi.signal
            });
          }

          beatPlanDraft = await groqClient.chatCompletion({
            model: 'large',
            messages: [
              { role: 'system', content: PLAN_SINGLE_BEAT_SYSTEM_PROMPT },
              { role: 'user', content: beatUserPrompt }
            ],
            temperature: beatTemp,
            maxTokens: beatMaxTokens,
            reasoningEffort: beatReasoning,
            sessionId: `plan_chapter_${chapterNum}_beat_${currentBeatNum}`,
            workflow: 'PLAN_CHAPTER_BEAT'
          });

          beatSpinner.succeed(`Drafted Beat ${currentBeatNum} Plan (${beatCreativity}, temp ${beatTemp}).`);
          if (groqClient?.quotaManager) {
            groqClient.quotaManager.recordGenerationEnd();
          }
        } catch (err) {
          beatSpinner.fail(`Failed to draft beat plan: ${err.message}`);
          return;
        }

        activeUi.printPreview(`--- Beat ${currentBeatNum} Plan Preview ---`, beatPlanDraft);

        const { review: beatReview, nextCreativity } = await reviewWithCreativitySupport({
          reviewArgs: {
            draftContent: beatPlanDraft,
            targetPath: relPlanPath,
            itemLabel: `Chapter ${chapterNum} Beat ${currentBeatNum} Plan`,
            allowPause: true,
            preferredEditor: config.editor,
            quotaManager: groqClient?.quotaManager,
            config,
            model: largeModel
          },
          currentCreativity: beatCreativity,
          config,
          creativityMessage: `Select new Planning Creativity for Beat ${currentBeatNum}:`,
          ui: activeUi
        });

        if (beatReview.action === 'accept') {
          beatPlanDraft = upsertBeatCreativityComment(beatReview.content.trim(), beatCreativity);
          beatAccepted = true;

          currentPlanMarkdown = updateBeatInPlan(currentPlanMarkdown, currentBeatNum, beatPlanDraft);
          await fs.writeFile(planFile, currentPlanMarkdown, 'utf8');

          const allBeats = parseBeatsFromPlan(currentPlanMarkdown);
          const currentBeatObj = allBeats.find((b) => b.num === currentBeatNum) || { num: currentBeatNum, title: `Beat ${currentBeatNum}`, rawBlock: beatPlanDraft };
          const condenseSpinner = activeUi.spinner(`Condensing Beat ${currentBeatNum} plan with 20B model...`).start();
          try {
            await saveCondensedBeatPlan({
              chapterNum,
              beatNum: currentBeatNum,
              beatTitle: currentBeatObj.title,
              planText: beatPlanDraft,
              groqClient,
              cwd,
              config
            });
            condensedBeatNums.add(currentBeatNum);
            condenseSpinner.succeed(`Beat ${currentBeatNum} condensed into ${relCondensedPath}`);
          } catch (err) {
            condenseSpinner.fail(`Failed to condense Beat ${currentBeatNum} plan: ${err.message}`);
          }

          activeUi.notify('success', `\nBeat ${currentBeatNum} saved into ${relPlanPath}`);
          activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });

          const handlePostBeatMenu = async () => {
            try {
              const nextChoice = await activeUi.select({
                message: `Beat ${currentBeatNum} planned. What would you like to do next?`,
                choices: [
                  { name: `Plan Beat ${currentBeatNum + 1}`, value: 'next' },
                  { name: `Start Writing Chapter ${chapterNum} (Write Beat 1)`, value: 'write' },
                  { name: `Finish Chapter ${chapterNum} Plan (${currentBeatNum} beat(s) total)`, value: 'finish' },
                  { name: `Pause and return to prompt`, value: 'pause' }
                ]
              });
              if (isEscapeBack(nextChoice) || nextChoice === 'finish') {
                continuePlanningBeats = false;
              } else if (nextChoice === 'write') {
                startWritingAfterPlan = true;
                continuePlanningBeats = false;
              } else if (nextChoice === 'pause') {
                continuePlanningBeats = false;
                try {
                  await syncAllFiles({ cwd, vectorStore, embedder, config });
                } catch {}
                activeUi.notify('warn', `\nPlanning paused at Beat ${currentBeatNum}. Progress saved in ${relPlanPath}. Resume with /plan ${chapterNum}`);
                return 'paused';
              } else {
                currentBeatNum++;
              }
            } catch {
              if (currentBeatNum >= 3) {
                continuePlanningBeats = false;
              } else {
                currentBeatNum++;
              }
            }
            return 'ok';
          };

          if (currentBeatNum >= 1 && process.stdin.isTTY) {
            const menuStatus = await handlePostBeatMenu();
            if (menuStatus === 'paused') return;
          } else if (currentBeatNum >= 1 && !activeUi.isCli && activeUi.isInteractive) {
            const menuStatus = await handlePostBeatMenu();
            if (menuStatus === 'paused') return;
          } else {
            if (currentBeatNum >= 3 && !activeUi.isInteractive) {
              continuePlanningBeats = false;
            } else {
              currentBeatNum++;
            }
          }
        } else if (beatReview.action === 'change_creativity') {
          beatCreativity = nextCreativity;
        } else if (beatReview.action === 'retry') {
          beatFeedback = beatReview.feedback || 'Please refine the action, character motivation, and scene instructions.';
        } else if (beatReview.action === 'back') {
          activeUi.notify('warn', `\nBeat ${currentBeatNum} plan draft discarded.`);
          break;
        } else if (beatReview.action === 'pause') {
          try {
            await syncAllFiles({ cwd, vectorStore, embedder, config });
          } catch {}
          activeUi.notify('warn', `\nPlanning paused at Beat ${currentBeatNum}. Progress saved in ${relPlanPath}. Resume with /plan ${chapterNum}`);
          return;
        }
      }
    }

    finalPlan = currentPlanMarkdown;
  } else {
    let currentFeedback = '';
    let accepted = false;

    while (!accepted) {
      const profile = getExecutionProfile('PLAN_CHAPTER', config, selectedPlanningCreativity);
      const creativityDirective = buildPlanningCreativityDirective(selectedPlanningCreativity, 'beat');
      const planTemp = profile.temperaturePlan;
      const reasoningEffort = profile.reasoningEffort;
      const maxTokens = profile.maxTokens;

      const planSpinner = activeUi.spinner(`Revising Beat Plan for Chapter ${chapterNum} (${selectedPlanningCreativity}, temp ${planTemp})...`).start();

      try {
        const activeStyle = assemblePlanningStyle(config);

        const userPrompt = `${hierarchyXml}

<writing_style_and_pacing_rules>
Author's Writing Style & Tone Specification:
${activeStyle || '(Standard literary prose guidelines)'}

CRITICAL: Embody the author's intended tone, emotional restraint, and stylistic pacing in every beat's Beat Outline and Author's Notes.
</writing_style_and_pacing_rules>

Target: Chapter ${chapterNum}

### EXISTING CHAPTER ${chapterNum} PLAN (FOR REVISION & IMPROVEMENT):
${stripCreativityComments(existingPlan)}

${creativityDirective}

### AUTHOR'S REVISION GUIDANCE & EDITORIAL DIRECTION:
${guidance.trim() || 'Refine the dramatic arc, heighten emotional stakes, improve beat pacing, and ensure seamless transitions between beats.'}
${currentFeedback ? `\nRevision Feedback:\n${currentFeedback}` : ''}

CRITICAL REVISION INSTRUCTIONS:
You are editing and improving the existing Chapter ${chapterNum} plan above according to the author's guidance.
- Retain strong beats, characters, and established events from the existing plan.
- Address the author's revision guidance.
- Output the complete, revised Chapter ${chapterNum} plan matching the streamlined Beat blueprint schema (Characters, Setting, Beat Outline, Author's Notes, Beat Instructions).`;

        if (groqClient?.quotaManager) {
          const cd = config?.cooldownSeconds !== undefined ? config.cooldownSeconds : (activeUi.isInteractive ? 45 : 0);
          await groqClient.quotaManager.enforceGenerationCooldown({
            cooldownSeconds: cd,
            isPaid,
            onWait: activeUi.createCooldownHandler?.({ isPaid, model: largeModel, reason: 'cooldown' }),
            signal: activeUi.signal
          });
        }

        finalPlan = await groqClient.chatCompletion({
          model: 'large',
          messages: [
            { role: 'system', content: PLAN_CHAPTER_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt }
          ],
          temperature: planTemp,
          maxTokens,
          reasoningEffort,
          sessionId: `plan_chapter_${chapterNum}`,
          workflow: 'PLAN_CHAPTER'
        });

        planSpinner.succeed(`Revised Chapter ${chapterNum} plan (${selectedPlanningCreativity}, temp ${planTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        planSpinner.fail(`Failed to generate plan: ${err.message}`);
        return;
      }

      activeUi.printPreview(`--- Chapter ${chapterNum} Plan Preview ---`, finalPlan);

      const validation = validatePlanFormat(finalPlan);
      if (!validation.valid) {
        activeUi.notify('warn', `\nWarning: Could not detect standard "### Beat N:" headings. Please review or edit.`);
      } else {
        activeUi.notify('dim', `Detected ${validation.beatCount} structured beats.\n`);
      }

      const { review, nextCreativity } = await reviewWithCreativitySupport({
        reviewArgs: {
          draftContent: finalPlan,
          previousContent: existingPlan,
          targetPath: relPlanPath,
          itemLabel: `Chapter ${chapterNum} Plan`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: largeModel
        },
        currentCreativity: selectedPlanningCreativity,
        config,
        creativityMessage: `Select new Chapter ${chapterNum} Planning Creativity:`,
        ui: activeUi
      });

      if (review.action === 'accept') {
        finalPlan = upsertChapterCreativityComment(review.content, selectedPlanningCreativity);
        accepted = true;
      } else if (review.action === 'change_creativity') {
        selectedPlanningCreativity = nextCreativity;
      } else if (review.action === 'retry') {
        currentFeedback = review.feedback || 'Please refine beat pacing and dramatic turns.';
      } else if (review.action === 'back') {
        activeUi.notify('warn', `\nChapter ${chapterNum} plan draft discarded.`);
        return;
      }
    }
  }

  // Ensure chapter-level planning creativity comment is present on finalPlan
  finalPlan = upsertChapterCreativityComment(finalPlan, selectedPlanningCreativity);

  // Requirement: 120B Open Questions at high reasoning upon finishing chapter plan
  if (config.groqApiKey && !finalPlan.includes('## Author Clarifications & Beat Directives')) {
    activeUi.notify('cyan', '\n  Formulating beat clarifying questions (120B model)...');
    const questionsProfile = getExecutionProfile('PLAN_BEAT_QUESTIONS', config);
    const qSpinner = activeUi.spinner('Generating open clarifying questions per beat...').start();
    let beatQuestionsDraft = '';
    try {
      const qPrompt = `Project Title: ${config.projectTitle || 'Novel'}
Target: Chapter ${chapterNum} Plan

${stripCreativityComments(finalPlan)}`;

      beatQuestionsDraft = await groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT },
          { role: 'user', content: qPrompt }
        ],
        temperature: questionsProfile.temperaturePlan,
        maxTokens: questionsProfile.maxTokens,
        reasoningEffort: questionsProfile.reasoningEffort,
        sessionId: `plan_questions_chapter_${chapterNum}`,
        workflow: 'PLAN_BEAT_QUESTIONS'
      });
      qSpinner.succeed('Beat clarifying questions generated.');
    } catch (err) {
      qSpinner.warn(`Skipping beat questions generation: ${err.message}`);
    }

    if (beatQuestionsDraft && beatQuestionsDraft.trim()) {
      activeUi.notify('cyan', activeUi.isCli
        ? 'Opening questions in your editor. Add your beat-specific directives/answers, then save and close.'
        : 'Beat clarifying questions opened in the Center Editor. Add your directives and click Submit (or Skip).');
      try {
        const editRes = await activeUi.editDocument({
          kind: 'clarifications',
          title: `Chapter ${chapterNum} Beat Clarifications`,
          content: beatQuestionsDraft,
          preferredEditor: config.editor,
          helpText: 'Answer below **Answer:** for any beat, then click Submit & Continue (or Skip).'
        });
        if (editRes.submitted && editRes.content && editRes.content.trim() && editRes.content.trim() !== beatQuestionsDraft.trim()) {
          finalPlan = `${finalPlan.trim()}\n\n## Author Clarifications & Beat Directives\n\n${editRes.content.trim()}\n`;
          activeUi.notify('success', '✓ Author beat clarifications appended to chapter plan.');
        } else {
          activeUi.notify('dim', 'No additional beat clarifications entered.');
        }
      } catch (err) {
        activeUi.notify('warn', `Could not open editor (${err.message}). Continuing without beat clarifications.`);
      }
    }
  }

  await fs.mkdir(chapterDir, { recursive: true });
  if (hasExistingPlan) {
    await createBackup(planFile, cwd);
  }
  await fs.writeFile(planFile, finalPlan, 'utf8');
  await setActiveBeat(chapterNum, 1, cwd);

  // Condense any chapter beats into .condensed/chapters/chapter-XX/chapter-so-far.md not already condensed during the loop
  const finalBeats = parseBeatsFromPlan(finalPlan);
  const beatsToCondense = finalBeats.filter((b) => !condensedBeatNums.has(b.num));
  if (beatsToCondense.length > 0) {
    const condenseSpinner = activeUi.spinner(`Syncing ${beatsToCondense.length} beat(s) into ${relCondensedPath}...`).start();
    try {
      for (const b of beatsToCondense) {
        await saveCondensedBeatPlan({
          chapterNum,
          beatNum: b.num,
          beatTitle: b.title,
          planText: b.rawBlock,
          groqClient,
          cwd,
          config
        });
      }
      condenseSpinner.succeed(`Synced ${beatsToCondense.length} beat(s) into ${relCondensedPath}`);
    } catch (err) {
      condenseSpinner.fail(`Failed to sync condensed beats: ${err.message}`);
    }
  }

  activeUi.notify('success', `\nSaved plan to ${relPlanPath}`);
  activeUi.notify('cyan', `Active chapter set to ${chapterNum}, beat 1. Ready to write with: /write ${chapterNum}`);
  activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });

  const syncSpinner = activeUi.spinner('Indexing plan into LanceDB...').start();
  try {
    await syncAllFiles({ cwd, vectorStore, embedder, config });
    syncSpinner.succeed('Chapter plan indexed.');
  } catch (err) {
    syncSpinner.fail(`Indexing failed: ${err.message}`);
  }

  if (startWritingAfterPlan) {
    activeUi.notify('success', `\nTransitioning to write Chapter ${chapterNum} Beat 1...`);
    const { runWriteChapterWorkflow } = await import('./writeChapter.js');
    await runWriteChapterWorkflow({
      chapterArg: String(chapterNum),
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      ui: activeUi
    });
  }
}
