import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { isPaidTier } from '../../llm/tierPolicy.js';
import {
  PLAN_CHAPTER_SYSTEM_PROMPT,
  PLAN_CHAPTER_HEADER_SYSTEM_PROMPT,
  PLAN_SINGLE_BEAT_SYSTEM_PROMPT,
  GENERATE_BEAT_QUESTIONS_SYSTEM_PROMPT,
  GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT,
  buildHierarchyContext,
  buildStoryBibleContext,
  buildPlanningCreativityDirective,
  buildAuthorOriginalInstructionsContext
} from '../../llm/prompts.js';
import {
  loadInstructions,
  getExecutionProfile
} from '../../config/configManager.js';
import { setActiveBeat, loadState } from '../../config/stateManager.js';
import { createBackup } from '../../config/backupManager.js';
import {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  updateBeatInPlan,
  upsertChapterOriginalNotes,
  upsertBeatOriginalNotes,
  parseClarificationQuestions,
  serializeClarificationQuestions
} from '../../parsers/planParser.js';
import { autoTagTextWithWorkspaceBible } from '../../parsers/tagParser.js';
import { enforceWorkflowCooldown } from '../../llm/quotaManager.js';
import { syncAllFiles } from '../../rag/fileSync.js';
import { resolveUiAdapter, isEscapeBack, ESCAPE_BACK } from '../../ui/uiAdapter.js';
import {
  saveCondensedBeatPlan,
  pruneCondensedBeatsNotIn,
  loadPlanningContinuityContext,
  loadStoryContextForChapter
} from '../../config/condensedManager.js';
import {
  learnFromAuthorChange,
  retrieveAuthorTasteContext
} from '../../config/tasteManager.js';
import {
  buildMacroStorySummaryString,
  assemblePlanningStyle,
  mergeOriginalNotes,
  retrieveScopedPlanContext,
  loadPastChapterSummaries
} from './context.js';
import { runPlanCritic } from './critic.js';
import { addIgnoredEntity } from '../../config/ignoredEntitiesManager.js';
import { handleBibleEdit } from '../bible/workflow.js';
import { loadStoryBibleGraphContext } from '../../server/graphService.js';

export {
  padChapter,
  stripCreativityComments,
  parseChapterPlanHeader,
  parseBeatsFromPlan,
  updateBeatInPlan,
  upsertChapterOriginalNotes,
  upsertBeatOriginalNotes,
  loadPastChapterSummaries,
  runPlanCritic
};

async function syncPlanIndex({ cwd, vectorStore, embedder, config }) {
  if (vectorStore && embedder) {
    await syncAllFiles({ cwd, vectorStore, embedder, config });
  }
}

export function upsertChapterCreativityComment(planContent = '') {
  return stripCreativityComments(planContent);
}

export function upsertBeatCreativityComment(beatBlock = '') {
  return stripCreativityComments(beatBlock);
}

export function parseCreativityFlagFromArg(rawArg = '') {
  const str = String(rawArg || '').trim();
  if (!str) return { creativityArg: null, cleanArg: '' };

  const flagRegex = /(?:^|\s)--creativity(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(highly\s+expressive|expressive|balanced|low|off))(?=\s|$)/i;
  const match = str.match(flagRegex);
  if (!match) {
    return { creativityArg: null, cleanArg: str };
  }

  const cleanArg = str.replace(match[0], ' ').replace(/\s+/g, ' ').trim();
  return { creativityArg: null, cleanArg };
}

// Story-bible context & retrieval helpers are imported from ./context.js

async function promptBeatInputs({
  beatNum,
  isEditingExisting = false,
  initialEvents = '',
  initialNotes = '',
  skipTextPrompts = false,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  let beatEvents = initialEvents;
  let beatNotes = initialNotes;

  if (!activeUi.isInteractive || skipTextPrompts) {
    return {
      cancelled: false,
      beatEvents,
      beatNotes,
      beatCreativity: 'balanced'
    };
  }

  let inputStep = 0;
  while (inputStep >= 0 && inputStep <= 1) {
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
        return { cancelled: true, beatEvents, beatNotes, beatCreativity: 'balanced' };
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
      break;
    }
  }

  return {
    cancelled: false,
    beatEvents,
    beatNotes,
    beatCreativity: 'balanced'
  };
}

// Planning style, notes merge, scoped RAG, and summary helpers live in ./context.js

async function promptResolveMissingEntities({
  missingEntities = [],
  chapterNum,
  beatNum,
  cwd,
  groqClient,
  vectorStore,
  embedder,
  reranker,
  config,
  activeUi
}) {
  if (!Array.isArray(missingEntities) || missingEntities.length === 0) return;
  activeUi.emitMeta('missing_entities', { chapterNum, beatNum, entities: missingEntities });

  if (!activeUi.isInteractive || typeof activeUi.select !== 'function') return;

  for (const ent of missingEntities) {
    const label = ent.kind === 'locations' ? 'location' : 'character';
    const targetFile = ent.kind === 'locations' ? 'locations.md' : 'characters.md';
    const choice = await activeUi.select({
      message: `Beat ${beatNum} mentions new ${label} "${ent.name}" (not in story-bible/${targetFile}). What would you like to do?`,
      choices: [
        { name: `Quick Add "${ent.name}" to story-bible/${targetFile}`, value: 'add' },
        { name: `Dismiss "${ent.name}" (ignore in .quillbot/ignored-entities.json)`, value: 'dismiss' },
        { name: 'Skip for now', value: 'skip' }
      ],
      defaultValue: 'skip'
    });
    if (isEscapeBack(choice)) break;
    if (choice === 'skip') continue;
    if (choice === 'dismiss') {
      await addIgnoredEntity(cwd, { kind: ent.kind, name: ent.name });
      activeUi.notify('info', `Dismissed "${ent.name}" (${label}).`);
      continue;
    }
    if (choice === 'add') {
      const desc = [
        `Add a new ${label} entry named "${ent.name}" introduced in Chapter ${chapterNum}, Beat ${beatNum}.`,
        ent.suggestedRole ? `Suggested Role: ${ent.suggestedRole}` : '',
        ent.context ? `Context from beat plan: ${ent.context}` : ''
      ].filter(Boolean).join('\n');
      await handleBibleEdit({
        arg: targetFile,
        initialInstructions: desc,
        editModeOverride: 'ai',
        confirmInputFirst: true,
        entryOnly: true,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        config,
        ui: activeUi
      });
    }
  }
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
 * Workflow to plan or edit a specific beat in a chapter plan.
 */
export function upsertBeatClarificationsInPlan(planContent = '', beatNum, beatTitle = '', answeredItems = []) {
  if (!Array.isArray(answeredItems) || answeredItems.length === 0) return planContent;
  const serializedBeat = serializeClarificationQuestions(
    answeredItems.map((q) => ({ ...q, beatNum, beatTitle: beatTitle || q.beatTitle || `Beat ${beatNum}` }))
  ).trim();
  if (!serializedBeat) return planContent;

  const sectionRegex = /##\s+(?:Author\s+Clarifications[^\n]*|Clarifications[^\n]*)([\s\S]*)$/i;
  const secMatch = planContent.match(sectionRegex);
  if (!secMatch) {
    return `${planContent.trim()}\n\n## Author Clarifications & Beat Directives\n\n${serializedBeat}\n`;
  }

  const sectionHeaderEnd = secMatch.index + secMatch[0].indexOf(secMatch[1]);
  const beforeSection = planContent.slice(0, sectionHeaderEnd).trimEnd();
  const body = secMatch[1] || '';

  const beatBlockRegex = new RegExp(`###?\\s*Beat\\s*${beatNum}[:\\s][^\\n]*[\\s\\S]*?(?=(?:###?\\s*Beat\\s*\\d+)|$)`, 'i');
  let nextBody;
  if (beatBlockRegex.test(body)) {
    nextBody = body.replace(beatBlockRegex, `${serializedBeat}\n\n`).trim();
  } else {
    nextBody = body.trim() ? `${body.trim()}\n\n${serializedBeat}` : serializedBeat;
  }
  return `${beforeSection}\n\n${nextBody}\n`;
}

export async function runSingleBeatClarificationsStep({
  chapterNum,
  beatNum,
  beatTitle = '',
  beatGuidance = '',
  chapterSummary = '',
  chapterInstructions = '',
  previousBeatPlan = '',
  storyBibleXml = '',
  planFilePath = '',
  groqClient,
  config,
  activeUi,
  onProgress = null
}) {
  if (!config?.groqApiKey || !groqClient?.chatCompletion) {
    return { answeredItems: [], clarificationsText: '' };
  }

  onProgress?.({ phase: 'generating_clarifications', chapterNum, beatNum });
  activeUi.notify('cyan', `\n  Generating clarification questions for Beat ${beatNum}...`);
  const questionsProfile = getExecutionProfile('PLAN_BEAT_QUESTIONS', config);

  let draft = '';
  const qSpinner = activeUi.spinner(`Formulating Beat ${beatNum} clarifying questions...`).start();
  try {
    await enforceWorkflowCooldown({
      groqClient,
      config,
      activeUi,
      modelKey: 'large',
      estimatedTokens: 1200
    });

    const qPrompt = `Project Title: ${config.projectTitle || 'Novel'}
Target: Chapter ${chapterNum}, Beat ${beatNum}${beatTitle ? ` (${beatTitle})` : ''}

${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${chapterSummary ? `Chapter Summary:\n${chapterSummary}\n\n` : ''}${chapterInstructions ? `Chapter Instructions:\n${chapterInstructions}\n\n` : ''}${previousBeatPlan ? `Immediate Preceding Beat Plan:\n${previousBeatPlan}\n\n` : ''}Author's Beat ${beatNum} Direction & Notes:
${beatGuidance?.trim() || `(Beat ${beatNum} of Chapter ${chapterNum})`}

Generate 1 to 2 targeted clarifying questions specifically for Beat ${beatNum}.`;

    draft = await groqClient.chatCompletion({
      model: 'large',
      messages: [
        { role: 'system', content: GENERATE_SINGLE_BEAT_QUESTIONS_SYSTEM_PROMPT },
        { role: 'user', content: qPrompt }
      ],
      temperature: questionsProfile.temperaturePlan,
      maxTokens: questionsProfile.maxTokens,
      reasoningEffort: questionsProfile.reasoningEffort,
      sessionId: `plan_questions_ch_${chapterNum}_b_${beatNum}`,
      workflow: 'PLAN_BEAT_QUESTIONS'
    });
    qSpinner.succeed(`Beat ${beatNum} clarifying questions ready.`);
    groqClient?.quotaManager?.recordGenerationEnd?.();
  } catch (err) {
    qSpinner.warn(`Skipping Beat ${beatNum} clarifications: ${err.message}`);
    return { answeredItems: [], clarificationsText: '' };
  }

  if (!draft || !draft.trim()) {
    return { answeredItems: [], clarificationsText: '' };
  }

  const parsed = parseClarificationQuestions(draft);
  const items = parsed.items.map((item) => ({
    ...item,
    beatNum,
    beatTitle: item.beatTitle || beatTitle || `Beat ${beatNum}`
  }));

  if (items.length > 0 && activeUi.isInteractive && typeof activeUi.promptClarificationStep === 'function') {
    onProgress?.({ phase: 'clarifications_input', chapterNum, beatNum, totalQuestions: items.length });
    let openedInEditor = false;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const stepRes = await activeUi.promptClarificationStep({
        index: i,
        total: items.length,
        beatNum,
        beatTitle: item.beatTitle,
        qLabel: item.qLabel,
        question: item.question,
        options: item.options || []
      });

      if (stepRes?.openInEditor) {
        openedInEditor = true;
        const prefilledMarkdown = serializeClarificationQuestions(
          items,
          `# Beat ${beatNum} Clarifications (Chapter ${chapterNum})\nAnswer below **Answer:** and click Submit & Continue (or Skip).`
        );
        try {
          const editRes = await activeUi.editDocument({
            kind: 'clarifications',
            title: `Chapter ${chapterNum} Beat ${beatNum} Clarifications`,
            content: prefilledMarkdown,
            targetPath: planFilePath,
            preferredEditor: config.editor,
            helpText: 'Answer below **Answer:** for this beat, then click Submit & Continue (or Skip).'
          });
          if (editRes.submitted && editRes.content && editRes.content.trim()) {
            const reparsed = parseClarificationQuestions(editRes.content);
            const answered = reparsed.items.filter((q) => q.answer && q.answer.trim());
            if (answered.length > 0) {
              activeUi.notify('success', `✓ Recorded ${answered.length} clarification(s) for Beat ${beatNum}.`);
              return {
                answeredItems: answered,
                clarificationsText: serializeClarificationQuestions(answered).trim()
              };
            }
          }
        } catch (err) {
          activeUi.notify('warn', `Could not open editor (${err.message}). Continuing without clarifications.`);
        }
        break;
      }

      if (stepRes?.skipAll) {
        break;
      }
      if (!stepRes?.skip && stepRes?.answer && stepRes.answer.trim()) {
        items[i].answer = stepRes.answer.trim();
      }
    }

    if (!openedInEditor) {
      const answeredItems = items.filter((q) => q.answer && q.answer.trim());
      if (answeredItems.length > 0) {
        activeUi.notify('success', `✓ Recorded ${answeredItems.length} clarification answer(s) for Beat ${beatNum}.`);
        return {
          answeredItems,
          clarificationsText: serializeClarificationQuestions(answeredItems).trim()
        };
      }
    }
    return { answeredItems: [], clarificationsText: '' };
  }

  return { answeredItems: [], clarificationsText: '' };
}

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
  autofillBeat = null,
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

  if (isEditingExisting) {
    activeUi.notify('cyan', `\n  Editing Planned Beat ${targetNum} of Chapter ${chapterNum}: "${matchedBeat.title}"`);
  } else {
    activeUi.notify('cyan', `\n  Adding Beat ${targetNum} to Chapter ${chapterNum} Plan`);
  }

  let beatEditMode = 'generate_prompt';
  let beatEvents = autofillBeat?.events || '';
  let beatNotes = autofillBeat?.notes || '';
  let guidance = userGuidance;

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
        if (editedRes?.cancelled || editedRes?.submitted === false || isEscapeBack(editedRes?.content)) {
          activeUi.notify('info', `\nBeat ${targetNum} direct editor cancelled.`);
          continue;
        }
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
        const finalBeatPlan = stripCreativityComments(editedClean);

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
      const inputRes = await promptBeatInputs({
        beatNum: targetNum,
        isEditingExisting,
        initialEvents: beatEvents,
        initialNotes: beatNotes,
        skipTextPrompts: Boolean(userGuidance && !autofillBeat),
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

      if (!userGuidance) {
        guidance = [
          beatEvents?.trim() ? `Beat Events & Outline:\n${beatEvents.trim()}` : '',
          beatNotes?.trim() ? `Author's Notes & Instructions:\n${beatNotes.trim()}` : ''
        ].filter(Boolean).join('\n\n');
      }
    }

    const effectiveBeatOriginalNotes = mergeOriginalNotes(
      matchedBeat?.authorOriginalNotes || '',
      beatNotes?.trim() || ''
    );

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

    const isPaid = isPaidTier(config);
    const { tier1, tier2, tier3 } = await retrieveScopedPlanContext({
      searchQuery,
      embedder,
      vectorStore,
      reranker,
      isPaid,
      cwd,
      config
    });
    const tasteCtx = await retrieveAuthorTasteContext({
      queryText: searchQuery,
      cwd,
      vectorStore,
      embedder,
      reranker,
      config,
      topK: 3,
      scope: 'planning'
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
    const authorOriginalXml = buildAuthorOriginalInstructionsContext({
      globalStyle: config?.writingStyle || '',
      chapterOriginalNotes: existingHeader.authorOriginalNotes || '',
      beatOriginalNotes: effectiveBeatOriginalNotes
    });
    const graphXml = await loadStoryBibleGraphContext(cwd, config, [
      guidance,
      matchedBeat?.characters || '',
      matchedBeat?.location || '',
      existingHeader.chapterSummary || ''
    ]);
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

    const storyBibleXmlForQ = tier1.length > 0 ? buildStoryBibleContext(tier1) : '';
    const singleBeatClarifyRes = await runSingleBeatClarificationsStep({
      chapterNum,
      beatNum: targetNum,
      beatTitle: matchedBeat?.title || `Beat ${targetNum}`,
      beatGuidance: guidance,
      chapterSummary: existingHeader.chapterSummary || '',
      chapterInstructions: existingHeader.chapterInstructions || '',
      previousBeatPlan,
      storyBibleXml: storyBibleXmlForQ,
      planFilePath: relPlanPath,
      groqClient,
      config,
      activeUi
    });
    const beatClarificationBlock = singleBeatClarifyRes.clarificationsText
      ? `\n<beat_author_clarifications>\n${singleBeatClarifyRes.clarificationsText}\n</beat_author_clarifications>\n`
      : '';

    while (!accepted) {
      const profile = getExecutionProfile('PLAN_BEAT', config);
      const creativityDirective = buildPlanningCreativityDirective('balanced', 'beat');
      const planTemp = profile.temperaturePlan;
      const reasoningEffort = profile.reasoningEffort;
      const maxTokens = profile.maxTokens;

      const beatSpinner = activeUi.spinner(
        isEditingExisting
          ? `Re-planning Beat ${targetNum} for Chapter ${chapterNum} (balanced, temp ${planTemp})...`
          : `Drafting Beat ${targetNum} for Chapter ${chapterNum} (balanced, temp ${planTemp})...`
      ).start();

      try {
        const userPrompt = `${hierarchyXml}

${graphXml ? `${graphXml}\n\n` : ''}${authorOriginalXml ? `${authorOriginalXml}\n\n` : ''}${tasteCtx.xml ? `${tasteCtx.xml}\n\n` : ''}<writing_style_and_pacing_rules>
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
${beatClarificationBlock}${currentFeedback ? `\nRevision Feedback from previous attempt:\n${currentFeedback}` : ''}

Generate the deterministic, complete scene blueprint for Beat ${targetNum} defining the entire scene chronologically from start to end (numbered list of every event and dialogue turn as it occurs and how it occurs, matching the author's intent with zero invented details):
### Beat ${targetNum}: [Short Beat Title]
- **Characters:** [Comma-separated character names matching Story Bible]
- **Setting:** [Location and time/environment]
- **Beat Outline:**
1. [Exact chronological physical action / movement and how it occurs]
2. Speaker to Listener (how): "Verbatim or author-intended line"
3. [Exact physical reaction, non-verbal interaction, or subsequent step as it occurs]
- **Author's Notes:** [Captures how and what the author wants to achieve: the emotional texture, subtext, and creative vision for this specific beat.]
- **Beat Instructions:** [Concise beat-level prose directives: pacing, tone, and emotional distance. NO camera/screenplay jargon.]`;

        await enforceWorkflowCooldown({
          groqClient,
          config,
          activeUi,
          modelKey: 'large',
          estimatedTokens: 1600
        });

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

        beatSpinner.succeed(`Generated Beat ${targetNum} plan (balanced, temp ${planTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        beatSpinner.fail(`Failed to generate beat plan: ${err.message}`);
        return;
      }

      const draftForReview = upsertBeatOriginalNotes(
        stripCreativityComments(finalBeatPlan),
        effectiveBeatOriginalNotes
      );

      activeUi.printPreview(`--- Beat ${targetNum} Plan Preview ---`, draftForReview);

      let planCriticResult = { passed: true, checklist: null, severity: 'none', issues: [] };
      try {
        planCriticResult = await runPlanCritic({
          beatPlanMarkdown: draftForReview,
          authorOriginalNotes: effectiveBeatOriginalNotes,
          authorGuidance: guidance,
          chapterSummary: existingHeader.chapterSummary || '',
          priorBeatsText: priorCondensedPlans.join('\n'),
          tier1Chunks: tier1,
          cwd,
          groqClient,
          config,
          signal: activeUi.signal,
          sessionId: `plan_critic_ch${chapterNum}_b${targetNum}`
        });
        activeUi.emitMeta('critic_report', {
          kind: 'plan',
          chapterNum,
          beatNum: targetNum,
          ...planCriticResult
        });
        if (planCriticResult.missingEntities?.length > 0) {
          activeUi.emitMeta('missing_entities', { chapterNum, beatNum: targetNum, entities: planCriticResult.missingEntities });
          const summaryList = planCriticResult.missingEntities.map((e) => `${e.name} (${e.kind === 'locations' ? 'location' : 'character'})`).join(', ');
          activeUi.notify('warn', `New in Story Bible (not yet recorded): ${summaryList}`);
        }
      } catch {}

      const review = await activeUi.reviewDraft({
        draftContent: draftForReview,
        previousContent: matchedBeat ? stripCreativityComments(matchedBeat.rawBlock || '') : '',
        targetPath: relPlanPath,
        itemLabel: `Chapter ${chapterNum} Beat ${targetNum} Plan`,
        allowPause: false,
        allowCreativityChange: false,
        preferredEditor: config.editor,
        criticIssues: planCriticResult.issues || [],
        criticChecklist: planCriticResult.checklist || null,
        quotaManager: groqClient?.quotaManager,
        config,
        model: largeModel
      });

      if (review.action === 'fix_critic') {
        const selected = Array.isArray(review.selectedIssueIndices) && review.selectedIssueIndices.length > 0
          ? review.selectedIssueIndices.map((idx) => planCriticResult.issues[idx]).filter(Boolean)
          : (planCriticResult.issues || []);
        currentFeedback = selected.length > 0
          ? `Fix these Plan Critic issues:\n${selected.map((iss, i) => `${i + 1}. ${iss.description}${iss.fixSuggestion ? ` (${iss.fixSuggestion})` : ''}`).join('\n')}`
          : 'Fix flagged Plan Critic issues.';
        continue;
      }

      if (review.action === 'accept') {
        const rawAccepted = review.content.trim();
        const acceptedContent = stripCreativityComments(rawAccepted);
        const hasOrigInAccepted = /\*\*Author's Original Notes:\*\*/i.test(acceptedContent);
        finalBeatPlan = hasOrigInAccepted
          ? acceptedContent
          : upsertBeatOriginalNotes(acceptedContent, effectiveBeatOriginalNotes);
        if (rawAccepted !== draftForReview.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_beat_review_edit',
            scope: 'planning',
            beforeContent: draftForReview,
            afterContent: rawAccepted,
            contextLabel: `Chapter ${chapterNum} Beat ${targetNum} Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
        accepted = true;
        if (planCriticResult.missingEntities?.length > 0) {
          await promptResolveMissingEntities({
            missingEntities: planCriticResult.missingEntities,
            chapterNum,
            beatNum: targetNum,
            cwd,
            groqClient,
            vectorStore,
            embedder,
            reranker,
            config,
            activeUi
          });
        }
      } else if (review.action === 'retry') {
        if (review.feedback && review.feedback.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_beat_retry_feedback',
            scope: 'planning',
            feedbackText: review.feedback,
            contextLabel: `Chapter ${chapterNum} Beat ${targetNum} Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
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

    let updatedPlan = updateBeatInPlan(existingPlan, targetNum, finalBeatPlan);
    const updatedBeats = parseBeatsFromPlan(updatedPlan);
    const matched = updatedBeats.find((b) => b.num === targetNum) || { num: targetNum, title: `Beat ${targetNum}`, rawBlock: finalBeatPlan };
    if (singleBeatClarifyRes.answeredItems.length > 0) {
      updatedPlan = upsertBeatClarificationsInPlan(
        updatedPlan,
        targetNum,
        matched.title,
        singleBeatClarifyRes.answeredItems
      );
    }
    await fs.writeFile(planFile, updatedPlan, 'utf8');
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
    if (conversationMgr?.recordWorkflowEvent) {
      await conversationMgr.recordWorkflowEvent({
        workflow: 'plan_beat',
        summary: `Planned Ch ${chapterNum} Beat ${targetNum}${matched.title ? `: ${matched.title}` : ''}`,
        chapterNum,
        beatNum: targetNum,
        filePath: relPlanPath
      });
    }

    // Prompt gently for Butterfly Check after editing an existing beat plan (never burns tokens automatically)
    if (isEditingExisting && activeUi.isInteractive) {
      activeUi.emitMeta('butterfly_suggest', {
        chapterNum,
        beatNum: targetNum,
        fileType: 'plan',
        beforeContent: matchedBeat?.rawBlock || '',
        afterContent: finalBeatPlan
      });
    }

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

export async function runClarificationsStep({
  chapterNum,
  finalPlan,
  planFilePath = '',
  groqClient,
  config,
  activeUi,
  onProgress = null
}) {
  if (!config?.groqApiKey || !finalPlan || finalPlan.includes('## Author Clarifications & Beat Directives')) {
    return finalPlan;
  }

  onProgress?.({ phase: 'generating_clarifications', chapterNum });
  activeUi.notify('cyan', '\n  Formulating beat clarifying questions (120B model)...');
  const questionsProfile = getExecutionProfile('PLAN_BEAT_QUESTIONS', config);

  let beatQuestionsDraft = '';
  const qSpinner = activeUi.spinner('Generating open clarifying questions per beat...').start();
  try {
    await enforceWorkflowCooldown({
      groqClient,
      config,
      activeUi,
      modelKey: 'large',
      estimatedTokens: 1500
    });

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
    groqClient?.quotaManager?.recordGenerationEnd?.();
  } catch (err) {
    qSpinner.warn(`Skipping beat questions generation: ${err.message}`);
    return finalPlan;
  }

  if (!beatQuestionsDraft || !beatQuestionsDraft.trim()) {
    return finalPlan;
  }

  const parsed = parseClarificationQuestions(beatQuestionsDraft);
  if (
    parsed.items.length > 0 &&
    activeUi.isInteractive &&
    typeof activeUi.promptClarificationStep === 'function'
  ) {
    onProgress?.({ phase: 'clarifications_input', chapterNum, totalQuestions: parsed.items.length });
    let openedInEditor = false;

    for (let i = 0; i < parsed.items.length; i++) {
      const item = parsed.items[i];
      const stepRes = await activeUi.promptClarificationStep({
        index: i,
        total: parsed.items.length,
        beatNum: item.beatNum,
        beatTitle: item.beatTitle,
        qLabel: item.qLabel,
        question: item.question,
        options: item.options || []
      });

      if (stepRes?.openInEditor) {
        openedInEditor = true;
        const prefilledMarkdown = serializeClarificationQuestions(
          parsed.items,
          parsed.header || `# Chapter Plan Clarifications: Chapter ${chapterNum}\nAnswer the questions for each beat below to guide prose generation. Save and close when finished.`
        );
        try {
          const editRes = await activeUi.editDocument({
            kind: 'clarifications',
            title: `Chapter ${chapterNum} Beat Clarifications`,
            content: prefilledMarkdown,
            targetPath: planFilePath,
            preferredEditor: config.editor,
            helpText: 'Answer below **Answer:** for any beat, then click Submit & Continue (or Skip).'
          });
          if (editRes.submitted && editRes.content && editRes.content.trim() && editRes.content.trim() !== beatQuestionsDraft.trim()) {
            const nextPlan = `${finalPlan.trim()}\n\n## Author Clarifications & Beat Directives\n\n${editRes.content.trim()}\n`;
            activeUi.notify('success', '✓ Author beat clarifications appended to chapter plan.');
            return nextPlan;
          }
        } catch (err) {
          activeUi.notify('warn', `Could not open editor (${err.message}). Continuing without beat clarifications.`);
        }
        break;
      }

      if (stepRes?.skipAll) {
        break;
      }
      if (!stepRes?.skip && stepRes?.answer && stepRes.answer.trim()) {
        parsed.items[i].answer = stepRes.answer.trim();
      }
    }

    if (!openedInEditor) {
      const answeredItems = parsed.items.filter((q) => q.answer && q.answer.trim());
      if (answeredItems.length > 0) {
        const serialized = serializeClarificationQuestions(answeredItems);
        activeUi.notify('success', `✓ Recorded ${answeredItems.length} beat clarification answer(s) into chapter plan.`);
        return `${finalPlan.trim()}\n\n## Author Clarifications & Beat Directives\n\n${serialized.trim()}\n`;
      }
      activeUi.notify('dim', 'No additional beat clarifications entered.');
    }
    return finalPlan;
  }

  activeUi.notify('cyan', activeUi.isCli
    ? 'Opening questions in your editor. Add your beat-specific directives/answers, then save and close.'
    : 'Beat clarifying questions opened in the Center Editor. Add your directives and click Submit (or Skip).');
  try {
    const editRes = await activeUi.editDocument({
      kind: 'clarifications',
      title: `Chapter ${chapterNum} Beat Clarifications`,
      content: beatQuestionsDraft,
      targetPath: planFilePath,
      preferredEditor: config.editor,
      helpText: 'Answer below **Answer:** for any beat, then click Submit & Continue (or Skip).'
    });
    if (editRes.submitted && editRes.content && editRes.content.trim() && editRes.content.trim() !== beatQuestionsDraft.trim()) {
      activeUi.notify('success', '✓ Author beat clarifications appended to chapter plan.');
      return `${finalPlan.trim()}\n\n## Author Clarifications & Beat Directives\n\n${editRes.content.trim()}\n`;
    }
    activeUi.notify('dim', 'No additional beat clarifications entered.');
  } catch (err) {
    activeUi.notify('warn', `Could not open editor (${err.message}). Continuing without beat clarifications.`);
  }
  return finalPlan;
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
  ui = null,
  oneShotAutonomous = false,
  autonomousGuidance = '',
  autofill = null,
  autoStartWrite = false,
  deferWriteToCaller = false,
  onProgress = null
}) {
  const activeUi = resolveUiAdapter(ui);
  let chapterNum = NaN;
  let targetBeatNum = null;
  let userGuidance = String(autonomousGuidance || '').trim();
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
      if (!userGuidance) {
        userGuidance = (singleNumMatch[2] || '').trim();
      }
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
    const res = await runEditSingleBeatPlanWorkflow({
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
      autofillBeat: Array.isArray(autofill?.beats) ? (autofill.beats[0] || null) : null,
      explicitCreativity,
      ui: activeUi
    });
    return {
      completed: res !== '__back__',
      chapterNum,
      planPath: relPlanPath
    };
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
        return { completed: Boolean(res?.completed !== false && !res?.cancelled && !res?.paused), chapterNum, planPath: relPlanPath };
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
        return { completed: Boolean(res?.completed !== false && !res?.cancelled && !res?.paused), chapterNum, planPath: relPlanPath };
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
    if (editedRes?.cancelled || editedRes?.submitted === false || isEscapeBack(editedRes?.content)) {
      activeUi.notify('warn', `\nChapter ${chapterNum} plan editing cancelled.`);
      return;
    }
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
    const editedFullPlan = stripCreativityComments(review.content.trim()) + '\n';
    await fs.writeFile(planFile, editedFullPlan, 'utf8');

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
        await pruneCondensedBeatsNotIn(chapterNum, parsedBeats.map((b) => b.num), cwd);
        condenseSpinner.succeed(`All ${parsedBeats.length} beats condensed into ${relCondensedPath}`);
      } catch (err) {
        condenseSpinner.fail(`Failed to condense beat plans: ${err.message}`);
      }
    } else {
      await pruneCondensedBeatsNotIn(chapterNum, [], cwd);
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
  let chEvents = autofill?.chapterEvents || '';
  let chNotes = autofill?.chapterNotes || '';
  if ((!guidance || autofill) && activeUi.isInteractive) {
    let inputStep = 0;
    while (inputStep >= 0 && inputStep <= 1) {
      if (inputStep === 0) {
        const ans = await activeUi.promptText({
          message: isEditingFullPlan
            ? `What changes or improvements would you like to make to Chapter ${chapterNum} plan? (Press Enter for structural polish):`
            : `What happens in Chapter ${chapterNum}? (Brief ideas, plot action, or press Enter for AI direction):`,
          defaultValue: chEvents || (!isEditingFullPlan ? guidance : ''),
          prefill: (chEvents || guidance) ? 'editable' : 'tab',
          multiline: true
        });
        if (isEscapeBack(ans)) {
          return { completed: false, cancelled: true };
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
    const combinedPromptGuidance = [
      chEvents?.trim() ? `Chapter Events & Plot Direction:\n${chEvents.trim()}` : '',
      chNotes?.trim() ? `Author's Notes & Chapter Instructions:\n${chNotes.trim()}` : ''
    ].filter(Boolean).join('\n\n');
    if (combinedPromptGuidance) {
      guidance = combinedPromptGuidance;
    }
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
  const isPaid = isPaidTier(config);
  const { tier1, tier2, tier3 } = await retrieveScopedPlanContext({
    searchQuery,
    embedder,
    vectorStore,
    reranker,
    isPaid,
    cwd,
    config
  });
  const chapterTasteCtx = await retrieveAuthorTasteContext({
    queryText: searchQuery,
    cwd,
    vectorStore,
    embedder,
    reranker,
    config,
    topK: 3,
    scope: 'planning'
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

  const effectiveChapterOriginalNotes = mergeOriginalNotes(
    isEditingFullPlan ? existingHeader.authorOriginalNotes : '',
    chNotes?.trim() || ''
  );
  const chapterOriginalXml = buildAuthorOriginalInstructionsContext({
    globalStyle: config?.writingStyle || '',
    chapterOriginalNotes: effectiveChapterOriginalNotes
  });

  let finalPlan = '';
  const condensedBeatNums = new Set();
  const largeModel = config.models?.large || 'openai/gpt-oss-120b';
  let clarificationsAskedPerBeat = false;

  if (!isEditingFullPlan) {
    activeUi.notify('cyan', `\n  Step 1: Planning Chapter ${chapterNum} Foundation (Summary & Instructions)...`);
    onProgress?.({ phase: 'generating_header', chapterNum });

    const chapterAuthorOutline = guidance.trim();

    // 1. Plan Chapter Header
    let headerAccepted = false;
    let headerFeedback = '';
    let chapterHeaderContent = '';

    while (!headerAccepted) {
      const headerProfile = getExecutionProfile('PLAN_CHAPTER_HEADER', config);
      const headerCreativityDirective = buildPlanningCreativityDirective('balanced', 'header');
      const headerTemp = headerProfile.temperaturePlan;
      const headerReasoning = headerProfile.reasoningEffort;
      const headerMaxTokens = headerProfile.maxTokens;

      const headerSpinner = activeUi.spinner(`Drafting Chapter ${chapterNum} Summary & Chapter Instructions (balanced, temp ${headerTemp})...`).start();
      try {
        const headerPrompt = `${hierarchyXml}

${chapterOriginalXml ? `${chapterOriginalXml}\n\n` : ''}${chapterTasteCtx.xml ? `${chapterTasteCtx.xml}\n\n` : ''}Target: Chapter ${chapterNum}
Author Guidance / Core Conflict:
${guidance.trim() || '(Rely on Story Bible and previous chapter arc)'}

${headerCreativityDirective}
${headerFeedback ? `\nRevision Feedback:\n${headerFeedback}` : ''}

Draft the Chapter Title, Chapter Summary (1-2 paragraphs), and Chapter Instructions (under 50 words) adhering strictly to the schema.`;

        await enforceWorkflowCooldown({
          groqClient,
          config,
          activeUi,
          modelKey: 'large',
          estimatedTokens: 1600
        });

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

        headerSpinner.succeed(`Drafted Chapter ${chapterNum} Foundation (balanced, temp ${headerTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        headerSpinner.fail(`Failed to draft chapter foundation: ${err.message}`);
        return { completed: false, error: err.message, chapterNum };
      }

      const headerForReview = upsertChapterOriginalNotes(
        stripCreativityComments(chapterHeaderContent),
        effectiveChapterOriginalNotes
      );

      activeUi.printPreview(`--- Chapter ${chapterNum} Foundation Preview ---`, headerForReview);

      const review = await activeUi.reviewDraft({
        draftContent: headerForReview,
        targetPath: relPlanPath,
        itemLabel: `Chapter ${chapterNum} Foundation`,
        allowPause: false,
        allowCreativityChange: false,
        preferredEditor: config.editor,
        quotaManager: groqClient?.quotaManager,
        config,
        model: largeModel
      });

      if (review.action === 'accept') {
        const rawAccepted = review.content.trim();
        const acceptedHeader = stripCreativityComments(rawAccepted);
        chapterHeaderContent = /##\s+Author's Original Notes/i.test(acceptedHeader)
          ? acceptedHeader
          : upsertChapterOriginalNotes(acceptedHeader, effectiveChapterOriginalNotes);
        if (rawAccepted !== headerForReview.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_header_review_edit',
            scope: 'planning',
            beforeContent: headerForReview,
            afterContent: rawAccepted,
            contextLabel: `Chapter ${chapterNum} Foundation Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
        headerAccepted = true;
      } else if (review.action === 'retry') {
        if (review.feedback && review.feedback.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_header_retry_feedback',
            scope: 'planning',
            feedbackText: review.feedback,
            contextLabel: `Chapter ${chapterNum} Foundation Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
        headerFeedback = review.feedback || 'Please refine the chapter summary and tone instructions.';
      } else if (review.action === 'back') {
        activeUi.notify('warn', `\nChapter ${chapterNum} foundation draft discarded.`);
        return { completed: false, cancelled: true, chapterNum };
      }
    }

    await fs.mkdir(chapterDir, { recursive: true });
    let currentPlanMarkdown = `${chapterHeaderContent}\n\n## Beats\n`;
    await fs.writeFile(planFile, currentPlanMarkdown, 'utf8');
    activeUi.emitMeta('files_changed', { paths: [relPlanPath] });

    const { title: chTitle, chapterSummary: chSummary, chapterInstructions: chInstructions, authorOriginalNotes: chOriginalNotes } = parseChapterPlanHeader(currentPlanMarkdown);

    // 2. Plan Beats sequentially over multiple requests (Beats 1, 2, 3...)
    let currentBeatNum = 1;
    let continuePlanningBeats = true;
    const savedInputsByBeat = new Map();

    while (continuePlanningBeats) {
      activeUi.notify('cyan', `\n  Step 2.${currentBeatNum}: Planning Beat ${currentBeatNum} for Chapter ${chapterNum}`);
      onProgress?.({ phase: 'planning_beat', chapterNum, beatNum: currentBeatNum });
      const prevInputs = savedInputsByBeat.get(currentBeatNum) || {};
      const beatAutofill = Array.isArray(autofill?.beats) ? autofill.beats[currentBeatNum - 1] : null;

      const inputRes = await promptBeatInputs({
        beatNum: currentBeatNum,
        isEditingExisting: false,
        initialEvents: prevInputs.beatEvents || beatAutofill?.events || '',
        initialNotes: prevInputs.beatNotes || beatAutofill?.notes || '',
        ui: activeUi
      });

      if (inputRes.cancelled) {
        if (currentBeatNum > 1) {
          activeUi.notify('warn', `\nStopped before Beat ${currentBeatNum}. Keeping completed beat(s) 1-${currentBeatNum - 1} in ${relPlanPath}.`);
          continuePlanningBeats = false;
          break;
        }
        activeUi.notify('warn', `\nChapter ${chapterNum} planning cancelled before Beat 1.`);
        return { completed: false, cancelled: true, chapterNum };
      }

      savedInputsByBeat.set(currentBeatNum, {
        beatEvents: inputRes.beatEvents || '',
        beatNotes: inputRes.beatNotes || ''
      });

      const beatGuidance = [
        inputRes.beatEvents?.trim() ? `Beat Events & Plot Outline:\n${inputRes.beatEvents.trim()}` : '',
        inputRes.beatNotes?.trim() ? `Author's Notes & Beat Instructions:\n${inputRes.beatNotes.trim()}` : ''
      ].filter(Boolean).join('\n\n');
      const beatOriginalNotes = (inputRes.beatNotes || '').trim();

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
          isPaid,
          cwd,
          config
        });
        if (beatRag.tier1.length > 0) {
          const seenIds = new Set(beatRag.tier1.map((c) => c.id));
          beatTier1 = [...beatRag.tier1, ...tier1.filter((c) => !seenIds.has(c.id))].slice(0, 5);
        }
      }
      const beatTasteCtx = await retrieveAuthorTasteContext({
        queryText: perBeatQuery || searchQuery,
        cwd,
        vectorStore,
        embedder,
        reranker,
        config,
        topK: 3,
        scope: 'planning'
      });

      const storyBibleXmlForBeatQ = beatTier1.length > 0 ? buildStoryBibleContext(beatTier1) : '';
      const beatClarifyRes = await runSingleBeatClarificationsStep({
        chapterNum,
        beatNum: currentBeatNum,
        beatTitle: `Beat ${currentBeatNum}`,
        beatGuidance,
        chapterSummary: chSummary,
        chapterInstructions: chInstructions,
        previousBeatPlan,
        storyBibleXml: storyBibleXmlForBeatQ,
        planFilePath: relPlanPath,
        groqClient,
        config,
        activeUi,
        onProgress
      });
      clarificationsAskedPerBeat = true;
      const beatClarificationBlock = beatClarifyRes.clarificationsText
        ? `\n<beat_author_clarifications>\n${beatClarifyRes.clarificationsText}\n</beat_author_clarifications>\n`
        : '';

      let beatPlanDraft = '';
      let beatAccepted = false;
      let beatFeedback = '';

      while (!beatAccepted) {
        const beatProfile = getExecutionProfile('PLAN_CHAPTER_BEAT', config);
        const beatCreativityDirective = buildPlanningCreativityDirective('balanced', 'beat');
        const beatTemp = beatProfile.temperaturePlan;
        const beatReasoning = beatProfile.reasoningEffort;
        const beatMaxTokens = beatProfile.maxTokens;

        const beatSpinner = activeUi.spinner(`Drafting Beat ${currentBeatNum} Plan (balanced, temp ${beatTemp})...`).start();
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

          const beatOriginalXml = buildAuthorOriginalInstructionsContext({
            globalStyle: config?.writingStyle || '',
            chapterOriginalNotes: chOriginalNotes || effectiveChapterOriginalNotes,
            beatOriginalNotes
          });
          const beatGraphXml = await loadStoryBibleGraphContext(cwd, config, [
            beatGuidance,
            chSummary,
            chapterAuthorOutline,
            previousBeatPlan
          ]);

          const beatUserPrompt = `${sysInstrXml}${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${beatGraphXml ? `${beatGraphXml}\n\n` : ''}${macroContinuityBlock ? `<macro_story_continuity>\n${macroContinuityBlock}\n</macro_story_continuity>\n\n` : ''}${beatOriginalXml ? `${beatOriginalXml}\n\n` : ''}${beatTasteCtx.xml ? `${beatTasteCtx.xml}\n\n` : ''}${chapterAuthorOutline ? `<chapter_author_outline>\nFull Chapter Arc & Milestones specified by Author:\n${chapterAuthorOutline}\n</chapter_author_outline>\n\n` : ''}<chapter_foundation>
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
${beatClarificationBlock}${beatFeedback ? `\nRevision Feedback from previous attempt:\n${beatFeedback}` : ''}

Generate the deterministic, complete scene blueprint for Beat ${currentBeatNum} defining the entire scene chronologically from start to end (numbered list of every event and dialogue turn as it occurs and how it occurs, matching the author's intent with zero invented details):
### Beat ${currentBeatNum}: [Short Beat Title]
- **Characters:** [Comma-separated character names matching Story Bible]
- **Setting:** [Location and time/environment]
- **Beat Outline:**
1. [Exact chronological physical action / movement and how it occurs]
2. Speaker to Listener (how): "Verbatim or author-intended line"
3. [Exact physical reaction, non-verbal interaction, or subsequent step as it occurs]
- **Author's Notes:** [Captures how and what the author wants to achieve: the emotional texture, subtext, and creative vision for this specific beat.]
- **Beat Instructions:** [Concise beat-level prose directives: pacing, tone, and emotional distance. NO camera/screenplay jargon.]`;

          await enforceWorkflowCooldown({
            groqClient,
            config,
            activeUi,
            modelKey: 'large',
            estimatedTokens: 1600
          });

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

          beatSpinner.succeed(`Drafted Beat ${currentBeatNum} Plan (balanced, temp ${beatTemp}).`);
          if (groqClient?.quotaManager) {
            groqClient.quotaManager.recordGenerationEnd();
          }
        } catch (err) {
          beatSpinner.fail(`Failed to draft beat plan: ${err.message}`);
          return { completed: false, error: err.message, chapterNum };
        }

        const rawBeatDraft = upsertBeatOriginalNotes(
          stripCreativityComments(beatPlanDraft),
          beatOriginalNotes
        );
        const beatDraftForReview = await autoTagTextWithWorkspaceBible(rawBeatDraft, cwd, config, {
          filePath: `project/chapter-${padChapter(chapterNum)}/plan.md`,
          removeLegacyBoilerplate: true,
          stripUnresolvedTags: true
        });

        activeUi.printPreview(`--- Beat ${currentBeatNum} Plan Preview ---`, beatDraftForReview);

        let beatPlanCritic = { passed: true, checklist: null, severity: 'none', issues: [] };
        try {
          beatPlanCritic = await runPlanCritic({
            beatPlanMarkdown: beatDraftForReview,
            authorOriginalNotes: beatOriginalNotes,
            authorGuidance: beatGuidance,
            chapterSummary: chSummary,
            priorBeatsText: priorCondensedPlans.join('\n'),
            tier1Chunks: beatTier1,
            cwd,
            groqClient,
            config,
            signal: activeUi.signal,
            sessionId: `plan_critic_ch${chapterNum}_b${currentBeatNum}`
          });
          activeUi.emitMeta('critic_report', {
            kind: 'plan',
            chapterNum,
            beatNum: currentBeatNum,
            ...beatPlanCritic
          });
          if (beatPlanCritic.missingEntities?.length > 0) {
            activeUi.emitMeta('missing_entities', { chapterNum, beatNum: currentBeatNum, entities: beatPlanCritic.missingEntities });
            const summaryList = beatPlanCritic.missingEntities.map((e) => `${e.name} (${e.kind === 'locations' ? 'location' : 'character'})`).join(', ');
            activeUi.notify('warn', `New in Story Bible (not yet recorded): ${summaryList}`);
          }
        } catch {}

        const beatReview = await activeUi.reviewDraft({
          draftContent: beatDraftForReview,
          targetPath: relPlanPath,
          itemLabel: `Chapter ${chapterNum} Beat ${currentBeatNum} Plan`,
          allowPause: true,
          allowCreativityChange: false,
          preferredEditor: config.editor,
          criticIssues: beatPlanCritic.issues || [],
          criticChecklist: beatPlanCritic.checklist || null,
          quotaManager: groqClient?.quotaManager,
          config,
          model: largeModel
        });

        if (beatReview.action === 'fix_critic') {
          const selected = Array.isArray(beatReview.selectedIssueIndices) && beatReview.selectedIssueIndices.length > 0
            ? beatReview.selectedIssueIndices.map((idx) => beatPlanCritic.issues[idx]).filter(Boolean)
            : (beatPlanCritic.issues || []);
          beatFeedback = selected.length > 0
            ? `Fix these Plan Critic issues:\n${selected.map((iss, i) => `${i + 1}. ${iss.description}${iss.fixSuggestion ? ` (${iss.fixSuggestion})` : ''}`).join('\n')}`
            : 'Fix flagged Plan Critic issues.';
          continue;
        }

        if (beatReview.action === 'accept') {
          const rawAccepted = beatReview.content.trim();
          const acceptedBeat = stripCreativityComments(rawAccepted);
          beatPlanDraft = /\*\*Author's Original Notes:\*\*/i.test(acceptedBeat)
            ? acceptedBeat
            : upsertBeatOriginalNotes(acceptedBeat, beatOriginalNotes);
          if (rawAccepted !== beatDraftForReview.trim()) {
            const tasteRes = await learnFromAuthorChange({
              cwd,
              groqClient,
              vectorStore,
              embedder,
              config,
              sourcePath: relPlanPath,
              changeKind: 'plan_chapter_beat_review_edit',
              scope: 'planning',
              beforeContent: beatDraftForReview,
              afterContent: rawAccepted,
              contextLabel: `Chapter ${chapterNum} Beat ${currentBeatNum} Plan`
            });
            if (tasteRes.learned) {
              activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
            }
          }
          beatAccepted = true;

          currentPlanMarkdown = updateBeatInPlan(currentPlanMarkdown, currentBeatNum, beatPlanDraft);
          const allBeats = parseBeatsFromPlan(currentPlanMarkdown);
          const currentBeatObj = allBeats.find((b) => b.num === currentBeatNum) || { num: currentBeatNum, title: `Beat ${currentBeatNum}`, rawBlock: beatPlanDraft };
          if (beatClarifyRes.answeredItems.length > 0) {
            currentPlanMarkdown = upsertBeatClarificationsInPlan(
              currentPlanMarkdown,
              currentBeatNum,
              currentBeatObj.title,
              beatClarifyRes.answeredItems
            );
          }
          await createBackup(planFile, cwd);
          await fs.writeFile(planFile, currentPlanMarkdown, 'utf8');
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

          if (beatPlanCritic.missingEntities?.length > 0) {
            await promptResolveMissingEntities({
              missingEntities: beatPlanCritic.missingEntities,
              chapterNum,
              beatNum: currentBeatNum,
              cwd,
              groqClient,
              vectorStore,
              embedder,
              reranker,
              config,
              activeUi
            });
          }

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
                // Respect explicit author stop — NEVER force startWritingAfterPlan on 'finish' or Esc
                startWritingAfterPlan = false;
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
            if (menuStatus === 'paused') return { completed: false, paused: true };
          } else if (currentBeatNum >= 1 && !activeUi.isCli && activeUi.isInteractive) {
            const menuStatus = await handlePostBeatMenu();
            if (menuStatus === 'paused') return { completed: false, paused: true };
          } else {
            if (currentBeatNum >= 3 && !activeUi.isInteractive) {
              if (autoStartWrite) startWritingAfterPlan = true;
              continuePlanningBeats = false;
            } else {
              currentBeatNum++;
            }
          }
        } else if (beatReview.action === 'retry') {
          if (beatReview.feedback && beatReview.feedback.trim()) {
            const tasteRes = await learnFromAuthorChange({
              cwd,
              groqClient,
              vectorStore,
              embedder,
              config,
              sourcePath: relPlanPath,
              changeKind: 'plan_chapter_beat_retry_feedback',
              scope: 'planning',
              feedbackText: beatReview.feedback,
              contextLabel: `Chapter ${chapterNum} Beat ${currentBeatNum} Plan`
            });
            if (tasteRes.learned) {
              activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
            }
          }
          beatFeedback = beatReview.feedback || 'Please refine the action, character motivation, and scene instructions.';
        } else if (beatReview.action === 'back') {
          activeUi.notify('warn', `\nBeat ${currentBeatNum} plan draft discarded.`);
          break;
        } else if (beatReview.action === 'pause') {
          try {
            await syncAllFiles({ cwd, vectorStore, embedder, config });
          } catch {}
          activeUi.notify('warn', `\nPlanning paused at Beat ${currentBeatNum}. Progress saved in ${relPlanPath}. Resume with /plan ${chapterNum}`);
          return { completed: false, paused: true, chapterNum, planPath: relPlanPath };
        }
      }
    }

    finalPlan = currentPlanMarkdown;
  } else {
    let currentFeedback = '';
    let accepted = false;

    while (!accepted) {
      const profile = getExecutionProfile('PLAN_CHAPTER', config);
      const creativityDirective = buildPlanningCreativityDirective('balanced', 'beat');
      const planTemp = profile.temperaturePlan;
      const reasoningEffort = profile.reasoningEffort;
      const maxTokens = profile.maxTokens;

      const planSpinner = activeUi.spinner(`Revising Beat Plan for Chapter ${chapterNum} (balanced, temp ${planTemp})...`).start();

      try {
        const activeStyle = assemblePlanningStyle(config);

        const userPrompt = `${hierarchyXml}

${chapterOriginalXml ? `${chapterOriginalXml}\n\n` : ''}${chapterTasteCtx.xml ? `${chapterTasteCtx.xml}\n\n` : ''}<writing_style_and_pacing_rules>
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

        await enforceWorkflowCooldown({
          groqClient,
          config,
          activeUi,
          modelKey: 'large',
          estimatedTokens: 1600
        });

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

        planSpinner.succeed(`Revised Chapter ${chapterNum} plan (balanced, temp ${planTemp}).`);
        if (groqClient?.quotaManager) {
          groqClient.quotaManager.recordGenerationEnd();
        }
      } catch (err) {
        planSpinner.fail(`Failed to generate plan: ${err.message}`);
        return { completed: false, error: err.message, chapterNum };
      }

      // Preserve chapter-level and per-beat Author's Original Notes deterministically
      let planForReview = await autoTagTextWithWorkspaceBible(stripCreativityComments(finalPlan), cwd, config, {
        filePath: `project/chapter-${padChapter(chapterNum)}/plan.md`,
        removeLegacyBoilerplate: true,
        stripUnresolvedTags: true
      });
      if (!/##\s+Author's Original Notes/i.test(planForReview) && effectiveChapterOriginalNotes) {
        planForReview = upsertChapterOriginalNotes(planForReview, effectiveChapterOriginalNotes);
      }
      for (const oldBeat of existingBeats) {
        if (oldBeat.authorOriginalNotes) {
          const revisedBeats = parseBeatsFromPlan(planForReview);
          const matchedRevised = revisedBeats.find((b) => b.num === oldBeat.num);
          if (matchedRevised && !matchedRevised.authorOriginalNotes) {
            const withNotes = upsertBeatOriginalNotes(matchedRevised.rawBlock, oldBeat.authorOriginalNotes);
            planForReview = updateBeatInPlan(planForReview, oldBeat.num, withNotes);
          }
        }
      }

      activeUi.printPreview(`--- Chapter ${chapterNum} Plan Preview ---`, planForReview);

      const validation = validatePlanFormat(planForReview);
      if (!validation.valid) {
        activeUi.notify('warn', `\nWarning: Could not detect standard "### Beat N:" headings. Please review or edit.`);
      } else {
        activeUi.notify('dim', `Detected ${validation.beatCount} structured beats.\n`);
      }

      const review = await activeUi.reviewDraft({
        draftContent: planForReview,
        previousContent: existingPlan,
        targetPath: relPlanPath,
        itemLabel: `Chapter ${chapterNum} Plan`,
        allowPause: false,
        allowCreativityChange: false,
        preferredEditor: config.editor,
        quotaManager: groqClient?.quotaManager,
        config,
        model: largeModel
      });

      if (review.action === 'accept') {
        const rawAccepted = review.content.trim();
        finalPlan = stripCreativityComments(review.content);
        if (!/##\s+Author's Original Notes/i.test(finalPlan) && effectiveChapterOriginalNotes) {
          finalPlan = upsertChapterOriginalNotes(finalPlan, effectiveChapterOriginalNotes);
        }
        if (rawAccepted !== planForReview.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_chapter_review_edit',
            scope: 'planning',
            beforeContent: planForReview,
            afterContent: rawAccepted,
            contextLabel: `Chapter ${chapterNum} Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
        accepted = true;
      } else if (review.action === 'retry') {
        if (review.feedback && review.feedback.trim()) {
          const tasteRes = await learnFromAuthorChange({
            cwd,
            groqClient,
            vectorStore,
            embedder,
            config,
            sourcePath: relPlanPath,
            changeKind: 'plan_chapter_retry_feedback',
            scope: 'planning',
            feedbackText: review.feedback,
            contextLabel: `Chapter ${chapterNum} Plan`
          });
          if (tasteRes.learned) {
            activeUi.emitMeta('files_changed', { paths: [tasteRes.path] });
          }
        }
        currentFeedback = review.feedback || 'Please refine beat pacing and dramatic turns.';
      } else if (review.action === 'back') {
        activeUi.notify('warn', `\nChapter ${chapterNum} plan draft discarded.`);
        return { completed: false, cancelled: true, chapterNum };
      }
    }
  }

  finalPlan = stripCreativityComments(finalPlan);

  // Ask targeted end-of-chapter beat clarifying questions only if per-beat clarifications were not already asked
  if (!clarificationsAskedPerBeat) {
    finalPlan = await runClarificationsStep({
      chapterNum,
      finalPlan,
      planFilePath: relPlanPath,
      groqClient,
      config,
      activeUi,
      onProgress
    });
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
  await pruneCondensedBeatsNotIn(chapterNum, finalBeats.map((b) => b.num), cwd);

  activeUi.notify('success', `\nSaved plan to ${relPlanPath}`);
  activeUi.notify('cyan', `Active chapter set to ${chapterNum}, beat 1. Ready to write with: /write ${chapterNum}`);
  activeUi.emitMeta('files_changed', { paths: [relPlanPath, relCondensedPath] });
  if (conversationMgr?.recordWorkflowEvent) {
    await conversationMgr.recordWorkflowEvent({
      workflow: 'plan_chapter',
      summary: `Saved Ch ${chapterNum} plan (${finalBeats.length} beat${finalBeats.length === 1 ? '' : 's'})`,
      chapterNum,
      filePath: relPlanPath
    });
  }

  const syncSpinner = activeUi.spinner('Indexing plan into LanceDB...').start();
  try {
    await syncAllFiles({ cwd, vectorStore, embedder, config });
    syncSpinner.succeed('Chapter plan indexed.');
  } catch (err) {
    syncSpinner.fail(`Indexing failed: ${err.message}`);
  }

  if (startWritingAfterPlan && !deferWriteToCaller) {
    activeUi.notify('success', `\nTransitioning to write Chapter ${chapterNum} Beat 1...`);
    const { runWriteChapterWorkflow } = await import('../writeChapter.js');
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

  return {
    completed: true,
    chapterNum,
    planPath: relPlanPath,
    beatCount: finalBeats.length,
    shouldStartWriting: startWritingAfterPlan
  };
}
