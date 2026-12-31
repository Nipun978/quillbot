import fs from 'node:fs/promises';
import path from 'node:path';
import { isPaidTier } from '../llm/tierPolicy.js';
import {
  QUICK_WRITE_SYSTEM_PROMPT,
  REWRITE_SELECTION_SYSTEM_PROMPT,
  EXPAND_SELECTION_SYSTEM_PROMPT,
  buildHierarchyContext
} from '../llm/prompts.js';
import { loadInstructions } from '../config/configManager.js';
import { retrieveAuthorTasteContext } from '../config/tasteManager.js';
import { parseBeatsFromPlan, stripCreativityComments } from '../parsers/planParser.js';

function getLastNWords(text = '', n = 350) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= n) return words.join(' ');
  return words.slice(-n).join(' ');
}

function getFirstNWords(text = '', n = 150) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= n) return words.join(' ');
  return words.slice(0, n).join(' ');
}
import { resolveSafeWorkspacePath, assertRealPathInsideRoot } from '../server/workspaceService.js';

export const VALID_INLINE_MODES = new Set(['quick_write', 'rewrite', 'expand']);

export function isChapterFilePath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return /^project\/chapter-\d+\/chapter\.(md|txt)$/i.test(norm);
}

function getChapterNumAndPlanPath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const m = norm.match(/^project\/(chapter-(\d+))\/chapter\.(md|txt)$/i);
  if (!m) return { chapterNum: null, planRelPath: null };
  return {
    chapterNum: parseInt(m[2], 10),
    planRelPath: `project/${m[1]}/plan.md`
  };
}

function findActiveBeatNum(beforeText = '') {
  const matches = [...String(beforeText || '').matchAll(/<!--\s*BEAT\s+(\d+)\s*-->/gi)];
  if (matches.length === 0) return null;
  return parseInt(matches[matches.length - 1][1], 10);
}

function cleanInlineAssistOutput(raw = '') {
  let text = String(raw || '').trim();
  if (!text) return '';
  // Strip outer markdown code fence if model mistakenly wrapped output
  const fence = text.match(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) {
    text = fence[1].trim();
  }
  // Remove leaked <!-- BEAT N --> comments
  text = text.replace(/<!--\s*BEAT\s+\d+\s*-->/gi, '').trim();
  // Normalize non-breaking hyphens to standard ASCII hyphens
  text = text.replace(/\u2011/g, '-');
  return text;
}

/**
 * Generates contextual inline prose for chapter.md:
 * - quick_write: insert next paragraph / lines at cursor
 * - rewrite: rewrite selected excerpt
 * - expand: expand selected excerpt
 * Supports iterative "Keep Working" refinement via currentDraft.
 */
export async function runInlineProseAssist({
  mode,
  chapterPath,
  fullContent = '',
  selectionStart = 0,
  selectionEnd = 0,
  selectedText = '',
  instruction = '',
  currentDraft = '',
  round = 1,
  cwd = process.cwd(),
  groqClient,
  vectorStore = null,
  embedder = null,
  reranker = null,
  config = {},
  signal = null,
  onProgress = null
}) {
  const cleanMode = String(mode || '').trim().toLowerCase();
  if (!VALID_INLINE_MODES.has(cleanMode)) {
    throw new Error(`Invalid inline assist mode: "${mode}".`);
  }

  const { normalized, fullPath } = resolveSafeWorkspacePath(cwd, chapterPath);
  if (!isChapterFilePath(normalized)) {
    throw new Error('Inline prose assist is only available inside project/chapter-XX/chapter.md.');
  }
  await assertRealPathInsideRoot(cwd, fullPath);

  if (!groqClient || typeof groqClient.chatCompletion !== 'function') {
    throw new Error('Groq client is not available.');
  }

  const cleanInstruction = String(instruction || '').trim();
  if (!cleanInstruction) {
    throw new Error('Please provide instructions for the AI.');
  }

  let docText = typeof fullContent === 'string' && fullContent.length > 0 ? fullContent : '';
  if (!docText) {
    docText = await fs.readFile(fullPath, 'utf8').catch(() => '');
  }

  const docLen = docText.length;
  const start = Math.max(0, Math.min(docLen, Number.isFinite(Number(selectionStart)) ? Number(selectionStart) : docLen));
  const end = Math.max(start, Math.min(docLen, Number.isFinite(Number(selectionEnd)) ? Number(selectionEnd) : start));

  const targetExcerpt = cleanMode === 'quick_write'
    ? ''
    : (String(selectedText || '').trim() || docText.slice(start, end).trim());

  if (cleanMode !== 'quick_write' && !targetExcerpt) {
    throw new Error(`Please select text in chapter.md to ${cleanMode}.`);
  }

  const beforeRaw = docText.slice(0, start);
  const afterRaw = docText.slice(end);
  const beforeContext = getLastNWords(beforeRaw, 350);
  const afterContext = getFirstNWords(afterRaw, 150);

  const { chapterNum, planRelPath } = getChapterNumAndPlanPath(normalized);
  const activeBeatNum = findActiveBeatNum(beforeRaw) || 1;
  let activeBeatBlock = '';
  if (planRelPath) {
    try {
      const planFull = path.join(cwd, planRelPath);
      const planRaw = await fs.readFile(planFull, 'utf8');
      const beats = parseBeatsFromPlan(planRaw);
      const matched = beats.find((b) => b.num === activeBeatNum) || beats[0];
      if (matched) {
        activeBeatBlock = stripCreativityComments(matched.rawBlock || '');
      }
    } catch {}
  }

  // Scoped Tier-1 Story Bible RAG
  const isPaid = isPaidTier(config, groqClient?.quotaManager);
  const queryText = [cleanInstruction, targetExcerpt.slice(0, 250), getLastNWords(beforeContext, 80)]
    .filter(Boolean)
    .join(' ');
  let ragChunks = [];
  if (vectorStore && embedder && typeof embedder.embedQuery === 'function' && typeof vectorStore.hybridSearch === 'function') {
    try {
      const queryVector = await embedder.embedQuery(queryText);
      const candidates = await vectorStore.hybridSearch({
        queryText,
        queryVector,
        vectorTopK: 12,
        bm25TopK: 12,
        sourceTypes: isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'],
        authorityTiers: [1],
        isPaid
      });
      if (reranker && typeof reranker.rerank === 'function') {
        ragChunks = await reranker.rerank({ queryText, candidates, topK: 4 });
      } else {
        ragChunks = candidates.slice(0, 4);
      }
    } catch {}
  }

  const tier1Chunks = ragChunks.filter((c) => Number(c.authority_tier) === 1);
  const citedFiles = Array.from(
    new Set(tier1Chunks.map((c) => String(c.source_path || '').replace(/\\/g, '/')).filter(Boolean))
  );

  const instructions = await loadInstructions(cwd);
  const hierarchyXml = buildHierarchyContext({
    instructions,
    tier1Chunks,
    tier2Chunks: []
  });

  const tasteCtx = await retrieveAuthorTasteContext({
    queryText: queryText || `Chapter ${chapterNum || 1} prose assist`,
    cwd,
    vectorStore,
    embedder,
    reranker,
    config,
    topK: 3,
    scope: 'writing'
  });

  const activeStyle = config?.enhancedWritingStyle
    ? `Author's Original Writing Style (Higher Precedence):\n${config.writingStyle || ''}\n\nAI-Enhanced Style Guide:\n${config.enhancedWritingStyle}`
    : (config?.writingStyle || '');

  const modePrompt =
    cleanMode === 'quick_write'
      ? QUICK_WRITE_SYSTEM_PROMPT
      : cleanMode === 'rewrite'
        ? REWRITE_SELECTION_SYSTEM_PROMPT
        : EXPAND_SELECTION_SYSTEM_PROMPT;

  const systemPrompt = `${hierarchyXml}

${tasteCtx.xml ? `${tasteCtx.xml}\n\n` : ''}${activeBeatBlock ? `<active_beat_plan>\n${activeBeatBlock}\n</active_beat_plan>\n\n` : ''}<writing_style_rules>
${activeStyle || '(Standard literary novel prose)'}
</writing_style_rules>

${modePrompt}`;

  const sections = [];
  if (beforeContext) {
    sections.push(`### PRECEDING PROSE (context only, do NOT repeat):\n${beforeContext}`);
  }
  if (targetExcerpt) {
    sections.push(`### SELECTED EXCERPT TO ${cleanMode.toUpperCase()}:\n${targetExcerpt}`);
  }
  if (afterContext) {
    sections.push(`### FOLLOWING PROSE (context only, do NOT repeat):\n${afterContext}`);
  }
  if (String(currentDraft || '').trim()) {
    sections.push(
      `### CURRENT WORKING DRAFT (Round ${Math.max(1, Number(round) - 1)} — preserve the subject, core details, and prior constraints already achieved in this draft; modify ONLY what the follow-up instruction below requests):\n${String(currentDraft).trim()}`
    );
  }
  sections.push(`### AUTHOR INSTRUCTION${String(currentDraft || '').trim() ? ` (Follow-up Round ${round})` : ''}:\n${cleanInstruction}`);

  if (cleanMode === 'quick_write') {
    sections.push('Write ONLY the next paragraph or few lines to insert right at the cursor.');
  } else if (cleanMode === 'rewrite') {
    sections.push('Write ONLY the rewritten replacement for the selected excerpt.');
  } else {
    sections.push('Write ONLY the expanded replacement for the selected excerpt.');
  }

  const temperature = config?.generation?.temperatureWrite ?? 0.3;
  const maxTokens = cleanMode === 'expand' ? 2048 : 1536;
  const workflowName =
    cleanMode === 'quick_write'
      ? 'INLINE_QUICK_WRITE'
      : cleanMode === 'rewrite'
        ? 'INLINE_REWRITE'
        : 'INLINE_EXPAND';

  const resolvedLarge = groqClient?.resolveModel?.('large') || config?.models?.large || 'openai/gpt-oss-120b';

  // Graceful Free-tier TPM / cooldown buffering with live progress ticks & AbortSignal support
  if (groqClient?.quotaManager?.enforceSmartRateLimit && !isPaid) {
    const cooldownSeconds = Number(config?.cooldownSeconds) > 0 ? Math.min(Number(config.cooldownSeconds), 15) : 0;
    await groqClient.quotaManager.enforceSmartRateLimit({
      modelKey: 'large',
      resolvedModel: resolvedLarge,
      cooldownSeconds,
      isPaid,
      estimatedTokens: cleanMode === 'expand' ? 1800 : 1200,
      signal,
      onWait: async (remaining, total, waitSignal) => {
        for (let s = remaining; s > 0; s--) {
          if (waitSignal?.aborted || signal?.aborted) {
            const abortErr = new Error('Inline assist cancelled.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          onProgress?.({
            type: 'waiting',
            remaining: s,
            total,
            reason: 'tpm_buffer',
            message: `Free-tier rate limit buffer — generating in ${s}s...`
          });
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    });
  }

  onProgress?.({ type: 'status', message: `Generating ${cleanMode.replace('_', ' ')} draft...` });

  const handleRetryWait = async (targetWait, modelName) => {
    for (let s = targetWait; s > 0; s--) {
      if (signal?.aborted) {
        const abortErr = new Error('Inline assist cancelled.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      onProgress?.({
        type: 'waiting',
        remaining: s,
        total: targetWait,
        reason: 'rate_limit_429',
        message: `Rate limit reached (429) on ${modelName} — retrying in ${s}s...`
      });
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };

  let rawProposal = '';
  rawProposal = await groqClient.chatCompletion({
    model: 'large',
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: sections.join('\n\n') }
    ],
    temperature,
    maxTokens,
    reasoningEffort: 'medium',
    signal,
    onRetryWait: handleRetryWait,
    sessionId: `inline_${cleanMode}_ch${chapterNum || 1}`,
    workflow: workflowName
  });
  groqClient?.quotaManager?.recordGenerationEnd?.();

  const proposal = cleanInlineAssistOutput(rawProposal);
  if (!proposal) {
    throw new Error('Model returned empty prose. Please retry with clearer instructions.');
  }

  return {
    mode: cleanMode,
    proposal,
    citedFiles,
    beatNum: activeBeatNum,
    round: Number(round) || 1
  };
}
