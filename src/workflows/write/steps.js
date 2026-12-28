import {
  WRITE_SKELETON_SYSTEM_PROMPT,
  WRITE_DRAMATIZE_SKELETON_SYSTEM_PROMPT,
  WRITE_SUB_BEAT_SYSTEM_PROMPT
} from '../../llm/prompts.js';
import { enforceWorkflowCooldown } from '../../llm/quotaManager.js';
import { isEscapeBack } from '../../ui/uiAdapter.js';

export const WRITE_GRANULARITY_MODES = ['full_beat', 'step_by_step', 'skeleton_first'];
export const PROSE_VOICE_MODES = ['literal', 'natural', 'literary'];

export async function chooseProseVoice({
  beat,
  config = {},
  activeUi,
  isRevision = false
}) {
  const configured = PROSE_VOICE_MODES.includes(String(config?.generation?.defaultProseVoice || '').toLowerCase())
    ? String(config.generation.defaultProseVoice).toLowerCase()
    : 'natural';

  if (isRevision || !activeUi?.isInteractive) {
    return configured;
  }

  try {
    const chosen = await activeUi.select({
      message: `Prose voice for Beat ${beat.num}${beat.title ? `: ${beat.title}` : ''}:`,
      choices: [
        { name: 'Natural (0.55) — grounded rhythm, banter, and lived-in texture', value: 'natural' },
        { name: 'Literal (0.30) — bare outline fidelity, minimal embellishment', value: 'literal' },
        { name: 'Literary (0.70) — measured imagery, cadence, and deeper subtext', value: 'literary' }
      ],
      defaultValue: configured
    });
    if (isEscapeBack(chosen)) return '__back__';
    return PROSE_VOICE_MODES.includes(chosen) ? chosen : configured;
  } catch {
    return configured;
  }
}

/**
 * Groups sequential numbered outlineSteps into compact 1–2 step segments for Step-by-Step HITL drafting.
 */
export function groupOutlineStepsIntoPairs(outlineSteps = [], pairSize = 2) {
  if (!Array.isArray(outlineSteps) || outlineSteps.length === 0) return [];
  const size = Math.max(1, Number(pairSize) || 2);
  const groups = [];
  for (let i = 0; i < outlineSteps.length; i += size) {
    const slice = outlineSteps.slice(i, i + size);
    const first = slice[0]?.stepNum ?? i + 1;
    const last = slice[slice.length - 1]?.stepNum ?? first;
    groups.push({
      label: first === last ? `Step ${first}` : `Steps ${first}-${last}`,
      steps: slice,
      text: slice.map((s) => `${s.stepNum}. ${s.text}`).join('\n')
    });
  }
  return groups;
}

export async function chooseWriteGranularity({
  beat,
  config = {},
  activeUi,
  isRevision = false
}) {
  const configured = WRITE_GRANULARITY_MODES.includes(config?.generation?.defaultWriteGranularity)
    ? config.generation.defaultWriteGranularity
    : 'full_beat';

  if (isRevision || !activeUi?.isInteractive) {
    return 'full_beat';
  }

  const hasEnoughSteps = Array.isArray(beat?.outlineSteps) && beat.outlineSteps.length >= 3;
  const choices = [
    { name: 'Full Beat — draft entire beat in one pass', value: 'full_beat' },
    {
      name: hasEnoughSteps
        ? `Step-by-Step — draft 1–2 outline steps at a time (${beat.outlineSteps.length} steps)`
        : 'Step-by-Step (requires 3+ numbered outline steps)',
      value: 'step_by_step',
      disabled: !hasEnoughSteps ? 'Needs 3+ numbered steps in Beat Outline' : false
    },
    { name: 'Skeleton First — blocking & dialogue anchors, tweak, then dramatize', value: 'skeleton_first' }
  ];

  const defaultVal = (configured === 'step_by_step' && !hasEnoughSteps) ? 'full_beat' : configured;
  try {
    const chosen = await activeUi.select({
      message: `Drafting mode for Beat ${beat.num}${beat.title ? `: ${beat.title}` : ''}:`,
      choices,
      defaultValue: defaultVal
    });
    if (isEscapeBack(chosen)) return '__back__';
    return WRITE_GRANULARITY_MODES.includes(chosen) ? chosen : 'full_beat';
  } catch {
    return defaultVal;
  }
}

export async function runStepByStepBeatDrafting({
  beat,
  chapterNum,
  relChapterPath,
  systemPrompt,
  macroContinuityBlock,
  sceneProgressionBlock,
  storyBibleXml,
  relatedTier2Text,
  tasteXml,
  activeLastSnippet,
  downstreamContext,
  beatClarifications,
  writeTemp,
  maxTokens,
  reasoningEffort,
  largeModel,
  groqClient,
  config,
  activeUi,
  onProgress = null
}) {
  const groups = groupOutlineStepsIntoPairs(beat.outlineSteps || [], 2);
  if (groups.length <= 1) {
    return { fallbackToFull: true, prose: '' };
  }

  const committedSegments = [];
  let runningTail = activeLastSnippet || '';

  for (let i = 0; i < groups.length; i++) {
    const seg = groups[i];
    const remainingText = groups.slice(i + 1).map((g) => g.text).join('\n');
    let feedback = '';
    let accepted = false;

    while (!accepted) {
      await enforceWorkflowCooldown({
        groqClient,
        config,
        activeUi,
        modelKey: 'large',
        estimatedTokens: 1200
      });

      const segPrompt = `${macroContinuityBlock ? `<macro_story_continuity>\n${macroContinuityBlock}\n</macro_story_continuity>\n\n` : ''}${sceneProgressionBlock ? `<chapter_scene_progression>\n${sceneProgressionBlock}\n</chapter_scene_progression>\n\n` : ''}${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${relatedTier2Text ? `<related_manuscript_excerpts>\n${relatedTier2Text}\n</related_manuscript_excerpts>\n\n` : ''}${tasteXml ? `${tasteXml}\n\n` : ''}### Immediate Preceding Prose Tail:
${runningTail ? `"...${runningTail}"` : '(Opening of scene)'}

### TARGET SEGMENT (${i + 1}/${groups.length} — ${seg.label} of Beat ${beat.num}: ${beat.title || ''}):
- **Characters:** ${beat.characters || 'Unspecified'}
- **Setting:** ${beat.setting || beat.location || 'Unspecified'}
- **Draft ONLY These Steps Now:**
${seg.text}
${(beat.authorNotes || beat.goalHook) ? `- **Author's Notes:** ${beat.authorNotes || beat.goalHook}\n` : ''}${beatClarifications ? `<beat_author_clarifications>\n${beatClarifications}\n</beat_author_clarifications>\n` : ''}${remainingText ? `\n### Upcoming Steps (DO NOT write yet — foresight only):\n${remainingText}\n` : downstreamContext ? `\n${downstreamContext}\n` : ''}${feedback ? `\n### Revision Feedback:\n${feedback}\n` : ''}
Write ONLY the continuous narrative prose for ${seg.label}.`;

      const sink = activeUi.createStreamSink({
        mode: 'raw',
        targetPath: relChapterPath,
        label: `Beat ${beat.num} · ${seg.label} (${i + 1}/${groups.length})`
      });

      let segProse = '';
      try {
        segProse = await groqClient.streamChatCompletion({
          model: 'large',
          messages: [
            { role: 'system', content: `${systemPrompt}\n\n${WRITE_SUB_BEAT_SYSTEM_PROMPT}` },
            { role: 'user', content: segPrompt }
          ],
          temperature: writeTemp,
          maxTokens: Math.min(maxTokens, 2048),
          reasoningEffort,
          sessionId: `chapter_${chapterNum}_beat_${beat.num}_seg_${i + 1}`,
          workflow: 'WRITE_SUB_BEAT',
          onChunk: (delta) => sink.push(delta)
        });
        sink.end(segProse);
        groqClient?.quotaManager?.recordGenerationEnd?.();
      } catch (err) {
        sink.end(segProse);
        return { error: err.message, prose: '', paused: false };
      }

      onProgress?.({
        phase: 'beat_needs_review',
        chapterNum,
        beatNum: beat.num,
        beatTitle: `${beat.title || ''} (${seg.label})`
      });

      const review = await activeUi.reviewDraft({
        draftContent: segProse.trim(),
        targetPath: relChapterPath,
        itemLabel: `Beat ${beat.num} · ${seg.label} (${i + 1}/${groups.length})`,
        allowPause: true,
        preferredEditor: config.editor,
        quotaManager: groqClient?.quotaManager,
        config,
        model: largeModel
      });

      if (review.action === 'accept') {
        const cleanSeg = review.content.trim();
        committedSegments.push(cleanSeg);
        const words = cleanSeg.split(/\s+/).filter(Boolean);
        runningTail = words.slice(-220).join(' ');
        accepted = true;
      } else if (review.action === 'retry') {
        feedback = review.feedback || 'Tighten phrasing and stay strictly on the target steps.';
      } else if (review.action === 'pause') {
        return { paused: true, prose: '' };
      } else {
        return { cancelled: true, prose: '' };
      }
    }
  }

  return {
    fallbackToFull: false,
    prose: committedSegments.join('\n\n')
  };
}

export async function runSkeletonFirstBeatDrafting({
  beat,
  chapterNum,
  relChapterPath,
  systemPrompt,
  macroContinuityBlock,
  sceneProgressionBlock,
  storyBibleXml,
  relatedTier2Text,
  tasteXml,
  activeLastSnippet,
  downstreamContext,
  beatClarifications,
  writeTemp,
  maxTokens,
  reasoningEffort,
  largeModel,
  groqClient,
  config,
  activeUi
}) {
  // Pass 1: Lean blocking + dialogue-anchor skeleton
  let approvedSkeleton = '';
  let skelFeedback = '';
  let skelAccepted = false;

  while (!skelAccepted) {
    await enforceWorkflowCooldown({
      groqClient,
      config,
      activeUi,
      modelKey: 'large',
      estimatedTokens: 1000
    });

    const skelPrompt = `${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${activeLastSnippet ? `### Preceding Prose Tail:\n"...${activeLastSnippet}"\n\n` : ''}### Beat ${beat.num}: ${beat.title || ''}
- **Characters:** ${beat.characters || 'Unspecified'}
- **Setting:** ${beat.setting || beat.location || 'Unspecified'}
- **Beat Outline:**
${beat.beatOutline || beat.action || 'Unspecified'}
${(beat.authorNotes || beat.goalHook) ? `- **Author's Notes:** ${beat.authorNotes || beat.goalHook}\n` : ''}${beatClarifications ? `<beat_author_clarifications>\n${beatClarifications}\n</beat_author_clarifications>\n` : ''}${skelFeedback ? `\n### Skeleton Revision Notes:\n${skelFeedback}\n` : ''}
Output the concise blocking & dialogue-anchor Scene Skeleton for Beat ${beat.num}.`;

    const spin = activeUi.spinner(`Drafting Beat ${beat.num} Scene Skeleton (blocking & dialogue anchors)...`).start();
    let skeleton = '';
    try {
      skeleton = await groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: WRITE_SKELETON_SYSTEM_PROMPT },
          { role: 'user', content: skelPrompt }
        ],
        temperature: 0.15,
        maxTokens: 1024,
        reasoningEffort: 'medium',
        sessionId: `chapter_${chapterNum}_beat_${beat.num}_skeleton`,
        workflow: 'WRITE_SKELETON'
      });
      spin.succeed(`Beat ${beat.num} Scene Skeleton ready for review.`);
      groqClient?.quotaManager?.recordGenerationEnd?.();
    } catch (err) {
      spin.fail(`Skeleton generation failed: ${err.message}`);
      return { error: err.message, prose: '' };
    }

    const review = await activeUi.reviewDraft({
      draftContent: skeleton.trim(),
      targetPath: relChapterPath,
      itemLabel: `Beat ${beat.num} Scene Skeleton (edit blocking/lines before prose)`,
      allowPause: true,
      preferredEditor: config.editor,
      quotaManager: groqClient?.quotaManager,
      config,
      model: largeModel
    });

    if (review.action === 'accept') {
      approvedSkeleton = review.content.trim();
      skelAccepted = true;
    } else if (review.action === 'retry') {
      skelFeedback = review.feedback || 'Keep blocking leaner and preserve exact author dialogue.';
    } else if (review.action === 'pause') {
      return { paused: true, prose: '' };
    } else {
      return { cancelled: true, prose: '' };
    }
  }

  // Pass 2: Dramatize approved skeleton into continuous literary prose
  await enforceWorkflowCooldown({
    groqClient,
    config,
    activeUi,
    modelKey: 'large',
    estimatedTokens: 1800
  });

  const dramPrompt = `${macroContinuityBlock ? `<macro_story_continuity>\n${macroContinuityBlock}\n</macro_story_continuity>\n\n` : ''}${sceneProgressionBlock ? `<chapter_scene_progression>\n${sceneProgressionBlock}\n</chapter_scene_progression>\n\n` : ''}${storyBibleXml ? `${storyBibleXml}\n\n` : ''}${relatedTier2Text ? `<related_manuscript_excerpts>\n${relatedTier2Text}\n</related_manuscript_excerpts>\n\n` : ''}${tasteXml ? `${tasteXml}\n\n` : ''}### Immediate Narrative Seam:
${activeLastSnippet ? `"...${activeLastSnippet}"` : '(Opening of the chapter)'}
${downstreamContext ? `\n${downstreamContext}\n` : ''}
### AUTHOR-APPROVED SCENE SKELETON FOR BEAT ${beat.num} (FOLLOW STEP-FOR-STEP):
${approvedSkeleton}

Dramatize this approved skeleton into continuous, immersive literary prose.`;

  const sink = activeUi.createStreamSink({
    mode: 'raw',
    targetPath: relChapterPath,
    label: `Beat ${beat.num}: ${beat.title} (Dramatizing Skeleton)`
  });

  let dramatized = '';
  try {
    dramatized = await groqClient.streamChatCompletion({
      model: 'large',
      messages: [
        { role: 'system', content: `${systemPrompt}\n\n${WRITE_DRAMATIZE_SKELETON_SYSTEM_PROMPT}` },
        { role: 'user', content: dramPrompt }
      ],
      temperature: writeTemp,
      maxTokens,
      reasoningEffort,
      sessionId: `chapter_${chapterNum}_beat_${beat.num}_dramatize`,
      workflow: 'WRITE_DRAMATIZE_SKELETON',
      onChunk: (delta) => sink.push(delta)
    });
    sink.end(dramatized);
    groqClient?.quotaManager?.recordGenerationEnd?.();
  } catch (err) {
    sink.end(dramatized);
    return { error: err.message, prose: '' };
  }

  return { prose: dramatized.trim(), skeleton: approvedSkeleton };
}
