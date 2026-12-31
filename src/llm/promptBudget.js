import { getModelLimits } from './quotaManager.js';
import { getEffectiveTierPolicy } from './tierPolicy.js';

/**
 * Conservative token estimator for prose and Markdown (~3.4 chars/token).
 */
export function estimateTokens(text = '') {
  const len = String(text || '').length;
  if (len === 0) return 0;
  return Math.ceil(len / 3.4);
}

function clampToParagraphBoundary(text = '', maxChars = 1200) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  const slice = s.slice(0, maxChars);
  const lastPara = slice.lastIndexOf('\n\n');
  if (lastPara > maxChars * 0.55) {
    return slice.slice(0, lastPara).trim();
  }
  const lastLine = slice.lastIndexOf('\n');
  if (lastLine > maxChars * 0.65) {
    return slice.slice(0, lastLine).trim();
  }
  return slice.trim();
}

function trimStoryBibleXml(xml = '', maxChars = 2400) {
  const raw = String(xml || '').trim();
  if (!raw || raw.length <= maxChars) return raw;
  const match = raw.match(/^<story_bible_lore>\s*([\s\S]*?)\s*<\/story_bible_lore>$/i);
  const inner = match ? match[1] : raw;
  const parts = inner.split(/\n\n---\n\n/).map((p) => p.trim()).filter(Boolean);
  const kept = [];
  let len = 0;
  for (const part of parts.slice(0, 3)) {
    const remaining = maxChars - len - 120;
    if (remaining <= 200) break;
    const clipped = part.length > remaining ? clampToParagraphBoundary(part, remaining) : part;
    kept.push(clipped);
    len += clipped.length + 7;
  }
  if (kept.length === 0) return '';
  return `<story_bible_lore>\n${kept.join('\n\n---\n\n')}\n</story_bible_lore>`;
}

function stripTasteRagChunks(xml = '') {
  const raw = String(xml || '').trim();
  if (!raw) return '';
  return raw
    .replace(/\n*### Relevant Past (?:Writing|Planning) Edit Lessons \(RAG\):[\s\S]*?(?=\n<\/learned_author_taste>|$)/i, '')
    .trim();
}

/**
 * Tier-aware prompt budgeting shared by WRITE_BEAT, EDIT_BEAT, CONTINUITY_CRITIC, and planning.
 *
 * - Paid tier: returns full systemPrompt, all sections, desiredMaxTokens, and preferredEffort untouched.
 * - Free tier: applies ordered, lossless-first trimming so output reserves stay healthy
 *   (default 2048–2560 tokens) under Groq's per-model TPM / OTPM limits.
 */
export function fitContextToBudget({
  isPaid = false,
  modelId = 'openai/gpt-oss-120b',
  apiTier = 'free',
  tierSimulation = undefined,
  systemPrompt = '',
  compactSystemPrompt = '',
  sections = {},
  buildUserPrompt,
  desiredMaxTokens = 4096,
  minOutputReserve = 2048,
  preferredReasoningEffort = 'medium'
} = {}) {
  const safeBuild = typeof buildUserPrompt === 'function'
    ? buildUserPrompt
    : (s) => Object.values(s || {}).filter(Boolean).join('\n\n');

  const fullUser = safeBuild(sections);
  const baseMax = Math.max(1, Number(desiredMaxTokens) || 4096);

  const simUnrestricted = tierSimulation !== undefined && tierSimulation !== ''
    ? !getEffectiveTierPolicy({ tierSimulation }).enforceQuotaLimits
    : false;

  if (simUnrestricted || isPaid || apiTier === 'paid' || apiTier === 'developer') {
    return {
      systemPrompt,
      sections: { ...sections },
      userPrompt: fullUser,
      maxTokens: baseMax,
      reasoningEffort: preferredReasoningEffort,
      trimmedLabels: [],
      estimatedInputTokens: estimateTokens(systemPrompt) + estimateTokens(fullUser)
    };
  }

  const limits = getModelLimits(modelId, apiTier);
  const tpmBudget = Math.floor((Number(limits.tpm) || 8000) * 0.94);
  const otpmCap = Number.isFinite(limits.otpm) && limits.otpm > 100 ? limits.otpm - 50 : baseMax;
  const targetMax = Math.min(baseMax, otpmCap, 2560);
  const effectiveMinReserve = Math.min(minOutputReserve, targetMax);

  let activeSystem = systemPrompt;
  const activeSections = { ...sections };
  const trimmedLabels = [];

  const totalInput = () => estimateTokens(activeSystem) + estimateTokens(safeBuild(activeSections));

  // Step 1: Switch to compact system prompt if needed
  if (compactSystemPrompt && totalInput() + targetMax > tpmBudget) {
    activeSystem = compactSystemPrompt;
    trimmedLabels.push('compact_system_prompt');
  }

  // Step 2: Drop duplicated / supplemental Tier-2 excerpts first (tail + condensed progression stay intact)
  if (activeSections.relatedTier2Xml && totalInput() + targetMax > tpmBudget) {
    activeSections.relatedTier2Xml = '';
    trimmedLabels.push('drop_related_tier2_excerpts');
  }

  // Step 3: Trim taste RAG chunks (keep synthesized profile + last exact changes)
  if (activeSections.tasteXml && totalInput() + targetMax > tpmBudget) {
    const stripped = stripTasteRagChunks(activeSections.tasteXml);
    if (stripped.length < activeSections.tasteXml.length) {
      activeSections.tasteXml = stripped;
      trimmedLabels.push('trim_taste_rag_chunks');
    }
  }

  // Step 4: Cap Story Bible lore to top 3 compact chunks
  if (activeSections.storyBibleXml && totalInput() + targetMax > tpmBudget) {
    const room = Math.max(1200, (tpmBudget - targetMax - (totalInput() - estimateTokens(activeSections.storyBibleXml))) * 3);
    const trimmed = trimStoryBibleXml(activeSections.storyBibleXml, Math.min(2600, room));
    if (trimmed.length < activeSections.storyBibleXml.length) {
      activeSections.storyBibleXml = trimmed;
      trimmedLabels.push('cap_story_bible_lore');
    }
  }

  // Step 5: Trim macro continuity if still over budget
  if (activeSections.macroContinuityBlock && totalInput() + targetMax > tpmBudget) {
    activeSections.macroContinuityBlock = clampToParagraphBoundary(activeSections.macroContinuityBlock, 900);
    trimmedLabels.push('trim_macro_continuity');
  }

  // Step 6: Trim surrounding condensed beats (used by Continuity Critic)
  if (activeSections.surroundingContextBlock && totalInput() + targetMax > tpmBudget) {
    activeSections.surroundingContextBlock = clampToParagraphBoundary(activeSections.surroundingContextBlock, 1200);
    trimmedLabels.push('trim_surrounding_beats');
  }

  // Step 7: Final aggressive Story Bible clamp only if still exceeding minOutputReserve room
  if (activeSections.storyBibleXml && totalInput() + effectiveMinReserve > tpmBudget) {
    activeSections.storyBibleXml = trimStoryBibleXml(activeSections.storyBibleXml, 1200);
    trimmedLabels.push('compact_story_bible_lore');
  }

  const finalInput = totalInput();
  const maxTokens = Math.min(
    targetMax,
    Math.max(Math.min(900, otpmCap), tpmBudget - finalInput)
  );

  // Step 8: Last-resort reasoningEffort clamp ONLY if prompt + 2048 still nears TPM/OTPM ceiling
  let reasoningEffort = preferredReasoningEffort;
  if (
    preferredReasoningEffort === 'medium' &&
    (finalInput + effectiveMinReserve > tpmBudget || maxTokens < effectiveMinReserve)
  ) {
    reasoningEffort = 'low';
    trimmedLabels.push('clamp_reasoning_low');
  }

  const userPrompt = safeBuild(activeSections);
  return {
    systemPrompt: activeSystem,
    sections: activeSections,
    userPrompt,
    maxTokens: Math.max(512, Math.floor(maxTokens)),
    reasoningEffort,
    trimmedLabels,
    estimatedInputTokens: finalInput
  };
}
