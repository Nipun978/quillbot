import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import {
  BIBLE_QUERY_IMPROVISE_SYSTEM_PROMPT,
  GENERAL_QUERY_IMPROVISE_SYSTEM_PROMPT,
  BIBLE_SAVE_EXTRACT_SYSTEM_PROMPT,
  CREATE_BIBLE_FILE_SYSTEM_PROMPT,
  EDIT_BIBLE_FILE_SYSTEM_PROMPT,
  BIBLE_ENTRY_ONLY_SYSTEM_PROMPT,
  buildStoryBibleContext,
  buildHierarchyContext
} from '../../llm/prompts.js';
import { INVARIANT_TEMPERATURES } from '../../config/configManager.js';
import { createBackup } from '../../config/backupManager.js';
import { syncAllFiles } from '../../rag/fileSync.js';
import { resolveUiAdapter, isEscapeBack } from '../../ui/uiAdapter.js';
import { isPaidTier } from '../../llm/tierPolicy.js';
import { enforceWorkflowCooldown } from '../../llm/quotaManager.js';
import { extractPrimaryHeadingName, normalizeBibleEntityKind, parseBibleEntries } from '../../parsers/bibleParser.js';
import { parseLegacyOkfMetaLine, expandTagReferencesForRag, autoTagTextWithWorkspaceBible } from '../../parsers/tagParser.js';
import { deleteBibleEntity } from '../../server/workspaceService.js';
import { runInteractiveBibleRippleWorkflow, runInteractiveBibleDeleteRippleWorkflow } from './ripple.js';
import {
  resolveSafeBibleFile,
  listBibleFilesRecursive,
  isAllowedMentionedFilePath,
  filterMentionedChapterOrPlanFiles,
  buildMentionedFilesContextXml,
  buildEditorContextXml,
  isTrivialGreeting,
  stripMarkdownForStorage,
  loadWrittenProgressSummary
} from './context.js';

export {
  isAllowedMentionedFilePath,
  filterMentionedChapterOrPlanFiles,
  buildMentionedFilesContextXml,
  isTrivialGreeting,
  stripMarkdownForStorage
};

const READABLE_RESPONSE_RULES = `
Formatting & Readability Rules:
- Write in a helpful, clear, easy-to-read conversational style.
- Do NOT use raw markdown syntax: no # headings, no ** or __ bold/italic markers, no backticks, and no markdown tables.
- Use short paragraphs, plain section labels (for example, "Key Details:" or "Next Steps:"), and simple "- " bullet points with blank lines between sections.`;

const WEB_MARKDOWN_RESPONSE_RULES = `
Formatting & Readability Rules:
- Write in a helpful, clear, well-structured conversational style using clean GitHub-flavored Markdown (headings, bullet lists, and bold labels where helpful, avoiding messy ASCII tables).
- Cite exact workspace relative paths (for example \`story-bible/characters.md\` or \`project/chapter-01/chapter.md\`) when referencing facts.`;

// Mention filtering, editor context XML, greeting detection & progress helpers live in ./context.js

/**
 * Shared Hybrid RAG consultation pipeline supporting two scopes:
 * - 'bible': Queries strictly Story Bible files (story-bible/**, Tier 1)
 * - 'all':   Queries all project sources (Story Bible, chapters, .condensed files, and archived conversations)
 */
async function runRagConsultation({
  query,
  scope = 'all',
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  ui = null,
  editorContext = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const responseRules = activeUi.isCli ? READABLE_RESPONSE_RULES : WEB_MARKDOWN_RESPONSE_RULES;
  const cleanQuery = (query || '').trim();
  if (!cleanQuery) return null;

  const isBibleScope = scope === 'bible';
  const recentTurns = conversationMgr?.getRecentTurns ? conversationMgr.getRecentTurns(4) : [];
  const rollingSummary = conversationMgr?.getRollingSummary ? conversationMgr.getRollingSummary() : '';
  const editorContextXml = await buildEditorContextXml(cwd, editorContext);

  if (!isBibleScope && isTrivialGreeting(cleanQuery) && !editorContextXml) {
    const sink = activeUi.createStreamSink({
      mode: activeUi.isCli ? 'readable' : 'raw',
      header: activeUi.isCli ? chalk.bold.magenta('\nQuillbot:\n') : ''
    });
    let fullAnswer = '';
    try {
      await enforceWorkflowCooldown({
        groqClient,
        config,
        activeUi,
        modelKey: 'large',
        estimatedTokens: 600
      });
      fullAnswer = await groqClient.streamChatCompletion({
        model: 'large',
        messages: [
          {
            role: 'system',
            content: `You are Quillbot, a friendly novel writing assistant. Reply warmly and concisely to the author's greeting or acknowledgement without dumping story spoilers or unsolicited project recaps. Offer brief slash-command next steps like /bible, /plan, or /write if appropriate.\n${responseRules}`
          },
          ...recentTurns.map((t) => ({ role: t.role, content: t.content })),
          { role: 'user', content: cleanQuery }
        ],
        temperature: 0.6,
        maxTokens: 256,
        sessionId: conversationMgr?.current?.id || 'current',
        workflow: 'GENERAL_GREETING',
        onChunk: (delta) => sink.push(delta)
      });
      sink.end(fullAnswer);
      groqClient?.quotaManager?.recordGenerationEnd?.();
      if (conversationMgr?.addTurn) {
        await conversationMgr.addTurn('user', cleanQuery);
        await conversationMgr.addTurn('assistant', stripMarkdownForStorage(fullAnswer));
      }
      return { answer: fullAnswer, citedFiles: [], improvisedQuery: '' };
    } catch (err) {
      sink.end(fullAnswer);
      activeUi.notify('error', `\nGeneration error: ${err.message}`);
      return null;
    }
  }

  // 1. Always improvise the query first using the 20B (small) model
  let improvisedQuery = cleanQuery;
  const improviseSpinner = activeUi.spinner('Improvising search query with 20B model...').start();
  try {
    const turnsText = recentTurns.length > 0
      ? recentTurns.map((t) => `${t.role}: ${t.content}`).join('\n')
      : '(None — standalone question)';

    const allowedMentions = filterMentionedChapterOrPlanFiles(editorContext?.mentionedFiles || []);
    const attachHint = allowedMentions.length > 0
      ? `\nAttached Chapter/Plan Files: ${allowedMentions.join(', ')}`
      : '';

    const improvisePrompt = `Conversation History:\n${turnsText}${attachHint}\n\nUser Question:\n${cleanQuery}\n\nImprovised search query:`;

    const rewritten = await groqClient.chatCompletion({
      model: 'small',
      messages: [
        {
          role: 'system',
          content: isBibleScope ? BIBLE_QUERY_IMPROVISE_SYSTEM_PROMPT : GENERAL_QUERY_IMPROVISE_SYSTEM_PROMPT
        },
        { role: 'user', content: improvisePrompt }
      ],
      temperature: 0.1,
      maxTokens: 512,
      reasoningEffort: 'low',
      sessionId: conversationMgr?.current?.id || 'current',
      workflow: isBibleScope ? 'IMPROVISE_BIBLE_QUERY' : 'IMPROVISE_GENERAL_QUERY'
    });

    if (rewritten && rewritten.trim()) {
      improvisedQuery = rewritten.trim();
    }
    improviseSpinner.succeed(`Search query: "${improvisedQuery}"`);
  } catch {
    improviseSpinner.stop();
  }

  // 2. Hybrid Retrieval (Vector + BM25 + RRF) + Cross-Encoder Reranking
  const searchLabel = isBibleScope
    ? 'Searching Story Bible files with Hybrid RAG...'
    : 'Searching all project sources (Story Bible, chapters, condensed files, notes) with Hybrid RAG...';
  const searchSpinner = activeUi.spinner(searchLabel).start();

  const writtenProgress = !isBibleScope
    ? await loadWrittenProgressSummary(cwd)
    : { text: '', hasWrittenContent: false };

  let rerankedChunks = [];
  try {
    const isPaid = isPaidTier(config, groqClient?.quotaManager);
    const tagExpanded = await expandTagReferencesForRag({
      queryText: `${cleanQuery} ${improvisedQuery}`,
      cwd,
      config,
      maxDirectChunks: 4,
      allowedSourceTypes: isBibleScope
        ? (isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'])
        : null
    });
    const effectiveRagQuery = tagExpanded.resolvedTags.length > 0
      ? (tagExpanded.expandedQuery || improvisedQuery)
      : improvisedQuery;
    const queryVector = await embedder.embedQuery(effectiveRagQuery);
    const searchOpts = {
      queryText: effectiveRagQuery,
      queryVector,
      vectorTopK: config?.rag?.vectorTopK || 15,
      bm25TopK: config?.rag?.bm25TopK || 15,
      rrfK: config?.rag?.rrfK || 60,
      isPaid
    };

    if (isBibleScope) {
      searchOpts.sourceTypes = isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'];
      searchOpts.authorityTiers = [1];
    }

    const candidates = await vectorStore.hybridSearch(searchOpts);
    const defaultTopK = isBibleScope ? 5 : 8;
    const effectiveMinScore = config?.rag?.minScore ?? 0.03;
    rerankedChunks = await reranker.rerank({
      queryText: effectiveRagQuery,
      candidates,
      topK: config?.rag?.rerankTopK || defaultTopK,
      minScore: effectiveMinScore
    });

    if (tagExpanded.directChunks.length > 0) {
      const seenKeys = new Set();
      const merged = [];
      for (const c of [...tagExpanded.directChunks, ...rerankedChunks]) {
        const k = `${c.source_path || ''}::${c.section_title || ''}`;
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        merged.push(c);
      }
      rerankedChunks = merged;
    }

    if (isBibleScope) {
      rerankedChunks = rerankedChunks.filter((c) => {
        const isBibleDoc = c.source_type === 'story-bible' ||
          (isPaid && c.source_type === 'story-bible-reference') ||
          Number(c.authority_tier) === 1 ||
          String(c.source_path || '').replace(/\\/g, '/').startsWith('story-bible/');
        const isRef = c.source_type === 'story-bible-reference' ||
          String(c.source_path || '').replace(/\\/g, '/').startsWith('story-bible/references/');
        return isPaid ? isBibleDoc : (isBibleDoc && !isRef);
      });
    } else {
      if (!isPaid) {
        rerankedChunks = rerankedChunks.filter((c) => (
          c.source_type !== 'story-bible-reference' &&
          !String(c.source_path || '').replace(/\\/g, '/').startsWith('story-bible/references/')
        ));
      }
      if (
        writtenProgress.hasWrittenContent &&
        rerankedChunks.every((c) => Number(c.authority_tier) !== 2)
      ) {
      try {
        const tier2Candidates = await vectorStore.hybridSearch({
          ...searchOpts,
          sourceTypes: ['condensed-story-so-far', 'chapter-summary', 'chapter', 'condensed-chapter-so-far', 'condensed-prose', 'condensed-plan'],
          authorityTiers: [2]
        });
        if (tier2Candidates?.length > 0) {
          const tier2Ranked = await reranker.rerank({
            queryText: improvisedQuery,
            candidates: tier2Candidates,
            topK: 4,
            minScore: effectiveMinScore
          });
          rerankedChunks = [...rerankedChunks, ...tier2Ranked];
        }
      } catch {
        // Supplemental Tier 2 search is best-effort
      }
      }
    }

    const sourceDesc = isBibleScope ? 'Story Bible sources' : 'project sources';
    searchSpinner.succeed(`Retrieved ${rerankedChunks.length} relevant ${sourceDesc}.`);
  } catch (err) {
    searchSpinner.fail(`Retrieval error: ${err.message}`);
  }

  // 3. Assemble Context & System Prompt (omit prose-style <system_instructions> so Q&A stays crisp & factual)
  let systemMessage = '';

  if (isBibleScope) {
    const bibleContext = rerankedChunks.length > 0
      ? buildStoryBibleContext(rerankedChunks)
      : '<story_bible_lore>\n(No matching Story Bible entries found)\n</story_bible_lore>';

    systemMessage = `${bibleContext}${rollingSummary ? `\n\n<recent_discussion_summary>\n${rollingSummary}\n</recent_discussion_summary>` : ''}${editorContextXml ? `\n\n${editorContextXml}` : ''}

You are Quillbot, a helpful Story Bible canon assistant.
Answer the author's question based strictly on the Story Bible files retrieved above${editorContextXml ? ' and any files explicitly attached or open in <active_editor_context>' : ''}.
Mention the relevant Story Bible filenames naturally. If a detail is not recorded in the Story Bible yet, state that clearly and offer helpful creative suggestions consistent with existing canon.
${responseRules}`;
  } else {
    const seenTier1 = new Set();
    const uniqueTier1 = [];
    for (const c of rerankedChunks.filter((c) => Number(c.authority_tier) === 1)) {
      const key = `${c.source_path || ''}::${c.section_title || ''}`;
      if (!seenTier1.has(key)) {
        seenTier1.add(key);
        uniqueTier1.push(c);
      }
    }
    const tier1 = uniqueTier1.slice(0, 6);

    const tier2Candidates = rerankedChunks.filter((c) => Number(c.authority_tier) === 2);
    const uniqueTier2 = [];
    const seenTier2 = new Set();
    for (const c of tier2Candidates) {
      const p = String(c.source_path || '').replace(/\\/g, '/');
      const isAlreadyInSummary = writtenProgress.hasWrittenContent && (
        p.endsWith('summary.md') || p.endsWith('story-so-far.md')
      );
      const key = `${c.source_path || ''}::${c.section_title || ''}`;
      if (!isAlreadyInSummary && !seenTier2.has(key)) {
        seenTier2.add(key);
        uniqueTier2.push(c);
      }
    }
    const tier2 = uniqueTier2.slice(0, 4);
    const tier3 = rerankedChunks.filter((c) => Number(c.authority_tier) === 3).slice(0, 2);

    const hierarchyXml = buildHierarchyContext({
      tier1Chunks: tier1,
      tier2Chunks: tier2,
      pastChapterSummaries: writtenProgress.text,
      tier3Chunks: tier3,
      rollingSummary
    });

    systemMessage = `${hierarchyXml}${editorContextXml ? `\n\n${editorContextXml}` : ''}

You are Quillbot, a helpful novel writing assistant consulting across all project sources: Story Bible canon, chapter plans, chapter manuscripts, condensed progress files (.condensed), and archived discussion notes.
Synthesize the most relevant facts while honoring the Hierarchy of Truth (Past Chapters & Condensed Progress > Story Bible Canon > Archived Notes), and cite the exact files or chapters you draw from.

CRITICAL GROUNDING & MANUSCRIPT INTEGRITY RULES:
1. Distinguish strictly between events ALREADY WRITTEN in the manuscript (<past_chapters> / project/) versus high-level planned outline arcs in <story_bible_canon> (story-bible/plot-overview.md).
2. MANUSCRIPT GROUNDING RULE: You may ONLY state that a character, event, or object "appears in the written manuscript" or "has already happened in the story" if that character or event is explicitly named in <past_chapters> (Previous Chapter Summaries or Manuscript Excerpts) or in an attached chapter file inside <active_editor_context>. If they are only mentioned in <story_bible_canon>, state explicitly that they exist in the planned Story Bible outline but have NOT YET appeared in the written manuscript.
3. ATTACHED FILES RULE: When <active_editor_context> contains an Attached @File (chapter or plan), treat its full text as directly provided by the author and answer directly based on its contents.
4. If something hasn't been written or decided yet, say so clearly and offer practical next-step suggestions.
${responseRules}`;
  }

  const citedFiles = rerankedChunks.length > 0
    ? [...new Set(rerankedChunks.map((c) => c.source_path))]
    : [];

  activeUi.emitMeta('citations', {
    scope,
    improvisedQuery,
    sources: citedFiles
  });

  const messages = [
    { role: 'system', content: systemMessage },
    ...recentTurns.map((t) => ({ role: t.role, content: t.content })),
    { role: 'user', content: cleanQuery }
  ];

  // 4. Stream Easy-to-Read Output
  const headerLabel = isBibleScope ? '\nQuillbot (Story Bible):\n' : '\nQuillbot:\n';
  const sink = activeUi.createStreamSink({
    mode: activeUi.isCli ? 'readable' : 'chat',
    header: activeUi.isCli ? chalk.bold.magenta(headerLabel) : ''
  });
  let fullAnswer = '';

  try {
    await enforceWorkflowCooldown({
      groqClient,
      config,
      activeUi,
      modelKey: 'large',
      estimatedTokens: 1500
    });
    fullAnswer = await groqClient.streamChatCompletion({
      model: 'large',
      messages,
      temperature: 0.7,
      sessionId: conversationMgr?.current?.id || 'current',
      workflow: isBibleScope ? 'BIBLE_QUERY' : 'PROJECT_QUERY',
      signal: activeUi.signal,
      onChunk: (delta) => {
        sink.push(delta);
      }
    });
    sink.end(fullAnswer);
    groqClient?.quotaManager?.recordGenerationEnd?.();
  } catch (err) {
    sink.end(fullAnswer);
    activeUi.notify('error', `\nGeneration error: ${err.message}`);
    return null;
  }

  if (conversationMgr?.addTurn) {
    await conversationMgr.addTurn('user', isBibleScope ? `/bible query ${cleanQuery}` : cleanQuery);
    await conversationMgr.addTurn('assistant', stripMarkdownForStorage(fullAnswer));
  }

  return { answer: fullAnswer, citedFiles, improvisedQuery };
}

export async function runGeneralQuery({
  query,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  ui = null,
  editorContext = null
}) {
  const clean = (query || '').trim();
  if (!clean) return null;
  return runRagConsultation({
    query: clean,
    scope: 'all',
    cwd,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    config,
    ui,
    editorContext
  });
}

export async function runBibleQuery({
  query,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  ui = null,
  editorContext = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const trimmed = (query || '').trim();

  // If /bible is called without arguments, show an interactive submenu
  if (!trimmed) {
    while (true) {
      const action = await activeUi.select({
        message: 'Story Bible Actions:',
        choices: [
          { name: `🔍 ${chalk.bold.cyan('Query Story Bible')} — Search & ask questions from Story Bible files`, value: 'query' },
          { name: `➕ ${chalk.bold('Create File')} — Add a new Story Bible file (e.g. magic-system.md)`, value: 'create' },
          { name: `✏️  ${chalk.bold('Edit File')} — Safely update/expand an existing Story Bible file`, value: 'edit' },
          { name: `🗑️  ${chalk.bold('Delete Entry')} — Delete a character or location with opt-in cleanup ripple`, value: 'delete' },
          { name: `📋 ${chalk.bold('List Files')} — View all Story Bible documents and word counts`, value: 'list' },
          { name: `💾 ${chalk.bold('Save Lore')} — Extract and save decisions from recent conversation`, value: 'save' },
          { name: chalk.dim('← Back to prompt'), value: 'cancel' }
        ]
      });

      if (isEscapeBack(action) || action === 'cancel') return;
      if (action === 'create') {
        const res = await handleBibleCreate({ cwd, groqClient, vectorStore, embedder, config, ui: activeUi });
        if (res === '__back__') continue;
        return;
      }
      if (action === 'edit') {
        const res = await handleBibleEdit({ cwd, groqClient, vectorStore, embedder, reranker, config, ui: activeUi });
        if (res === '__back__') continue;
        return;
      }
      if (action === 'delete') {
        const res = await handleBibleDelete({ cwd, groqClient, vectorStore, embedder, reranker, config, ui: activeUi });
        if (res === '__back__') continue;
        return;
      }
      if (action === 'list') {
        return handleBibleList({ cwd, ui: activeUi });
      }
      if (action === 'save') {
        return handleBibleSave({ cwd, groqClient, vectorStore, embedder, conversationMgr, config, ui: activeUi });
      }

      // Otherwise query Story Bible
      const q = await activeUi.promptText({
        message: 'Enter your Story Bible question:'
      });
      if (isEscapeBack(q)) continue;
      if (!q || !q.trim()) return;
      query = q.trim();
      break;
    }
  }

  let effectiveQuery = query.trim();
  const lower = effectiveQuery.toLowerCase();

  // Handle "/bible query" (prompt interactively) or "/bible query <question>"
  if (lower === 'query') {
    const q = await activeUi.promptText({
      message: 'Enter your Story Bible question:'
    });
    if (isEscapeBack(q) || !q || !q.trim()) return;
    effectiveQuery = q.trim();
  } else if (lower.startsWith('query ')) {
    effectiveQuery = effectiveQuery.replace(/^query\s+/i, '').trim();
    if (!effectiveQuery) return;
  }

  const effectiveLower = effectiveQuery.toLowerCase();

  // Check for "/bible save"
  if (effectiveLower === 'save') {
    return handleBibleSave({
      cwd,
      groqClient,
      vectorStore,
      embedder,
      conversationMgr,
      config,
      ui: activeUi
    });
  }

  // Check for "/bible create [filename]" or "/bible new [filename]"
  if (/^(?:create|new)(?:\s|$)/i.test(effectiveQuery)) {
    const arg = effectiveQuery.replace(/^(?:create|new)\s*/i, '').trim();
    return handleBibleCreate({
      arg,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      config,
      ui: activeUi
    });
  }

  // Check for "/bible edit [filename]"
  if (/^edit(?:\s|$)/i.test(effectiveQuery)) {
    const arg = effectiveQuery.replace(/^edit\s*/i, '').trim();
    return handleBibleEdit({
      arg,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      config,
      ui: activeUi
    });
  }

  // Check for "/bible delete [characters|locations] [name]"
  if (/^delete(?:\s|$)/i.test(effectiveQuery)) {
    const arg = effectiveQuery.replace(/^delete\s*/i, '').trim();
    return handleBibleDelete({
      arg,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      config,
      ui: activeUi
    });
  }

  // Check for "/bible list"
  if (effectiveLower === 'list') {
    return handleBibleList({ cwd, ui: activeUi });
  }

  return runRagConsultation({
    query: effectiveQuery,
    scope: 'bible',
    cwd,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    config,
    ui: activeUi,
    editorContext
  });
}

/**
 * Merges a single generated Story Bible entry block (e.g. "## Character Name\n...")
 * into an existing Story Bible document without touching unrelated entries.
 * - If a matching heading exists (case-insensitive), replaces only that section.
 * - Otherwise appends the entry cleanly at the end of the file.
 */
export function mergeBibleEntryIntoFile(existingContent = '', entryBlock = '') {
  const cleanEntry = String(entryBlock || '')
    .trim()
    .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
    .trim();
  const base = String(existingContent || '').trimEnd();
  if (!cleanEntry) return base ? `${base}\n` : '';
  if (!base) return `${cleanEntry}\n`;

  const headingMatch = cleanEntry.match(/^(#{1,4})\s+(.+?)\s*$/m);
  if (headingMatch) {
    const level = headingMatch[1].length;
    const title = headingMatch[2].trim().toLowerCase();
    const lines = base.split(/\r?\n/);
    let startLine = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m && m[1].length === level && m[2].trim().toLowerCase() === title) {
        startLine = i;
        break;
      }
    }
    if (startLine !== -1) {
      let endLine = lines.length;
      for (let i = startLine + 1; i < lines.length; i++) {
        const m = lines[i].match(/^(#{1,4})\s+/);
        if (m && m[1].length <= level) {
          endLine = i;
          break;
        }
      }
      const before = lines.slice(0, startLine).join('\n').trimEnd();
      const after = lines.slice(endLine).join('\n').trimStart();
      const parts = [];
      if (before) parts.push(before);
      parts.push(cleanEntry);
      if (after) parts.push(after);
      return `${parts.join('\n\n')}\n`;
    }
  }

  return `${base}\n\n${cleanEntry}\n`;
}

/**
 * Creates a brand new Story Bible file without touching existing files
 */
function detectEntityKindFromBibleFilename(filename = '') {
  const lower = String(filename || '').toLowerCase().replace(/\\/g, '/');
  if (lower === 'characters.md' || lower.endsWith('/characters.md')) return 'characters';
  if (lower === 'locations.md' || lower.endsWith('/locations.md')) return 'locations';
  return null;
}

async function maybeOfferRippleAfterBibleEntrySave({
  filename,
  entryContent,
  entryOnly,
  skipRipplePrompt,
  rippleDepth = 0,
  visitedEntityKeys = null,
  cwd,
  config,
  groqClient,
  vectorStore,
  embedder,
  reranker,
  activeUi
}) {
  if (skipRipplePrompt || !activeUi?.isInteractive || !groqClient) return;
  const entityKind = detectEntityKindFromBibleFilename(filename);
  if (!entityKind) return;
  if (!entryOnly && !entryContent?.trim()) return;

  const entryName = extractPrimaryHeadingName(entryContent, '');
  if (!entryName) return;

  await runInteractiveBibleRippleWorkflow({
    cwd,
    config,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    activeUi,
    triggerKind: entityKind,
    triggerName: entryName,
    triggerContent: entryContent,
    depth: rippleDepth,
    visitedKeys: visitedEntityKeys,
    onQuickAddEntity: async ({ kind, name, context, depth, visitedKeys }) => {
      const targetFile = kind === 'characters' ? 'characters.md' : 'locations.md';
      return handleBibleEdit({
        arg: targetFile,
        initialInstructions: `Add a new ${kind === 'characters' ? 'character' : 'location'} entry named "${name}". Context from approved patch: ${context || ''}`.trim(),
        editModeOverride: 'ai',
        confirmInputFirst: true,
        entryOnly: true,
        skipRipplePrompt: true,
        rippleDepth: depth,
        visitedEntityKeys: visitedKeys,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        config,
        ui: activeUi
      });
    }
  });
}

export async function handleBibleCreate({
  arg = '',
  initialDescription = '',
  confirmInputFirst = false,
  entryOnly = false,
  skipRipplePrompt = false,
  rippleDepth = 0,
  visitedEntityKeys = null,
  onPhase = null,
  editorContext = null,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker = null,
  config,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const bibleDir = path.join(cwd, 'story-bible');
  await fs.mkdir(bibleDir, { recursive: true });

  let filename = (arg || '').trim();
  let description = String(initialDescription || '').trim();
  let step = filename ? 1 : 0;

  while (step >= 0 && step <= 2) {
    if (step === 0) {
      const ans = await activeUi.promptText({
        message: 'Enter new Story Bible filename (e.g. factions.md or magic-system.md):',
        defaultValue: filename,
        prefill: filename ? 'editable' : 'tab'
      });
      if (isEscapeBack(ans)) return '__back__';
      filename = (ans || '').trim();
      if (!filename) {
        activeUi.notify('warn', 'File creation aborted: No filename provided.');
        return '__back__';
      }
      step = 1;
    } else if (step === 1) {
      const resolved = resolveSafeBibleFile(bibleDir, filename);
      if (!resolved) {
        activeUi.notify('error', `\nInvalid Story Bible filename: "${filename}". Path must remain inside story-bible/.`);
        if (arg) return '__back__';
        filename = '';
        step = 0;
        continue;
      }
      filename = resolved.relName;
      const filePath = resolved.filePath;

      let fileExists = false;
      try {
        await fs.access(filePath);
        fileExists = true;
      } catch {}

      if (fileExists) {
        if (description || confirmInputFirst) {
          return handleBibleEdit({
            arg: filename,
            initialInstructions: description,
            editModeOverride: 'ai',
            confirmInputFirst,
            entryOnly,
            skipRipplePrompt,
            rippleDepth,
            visitedEntityKeys,
            onPhase,
            editorContext,
            cwd,
            groqClient,
            vectorStore,
            embedder,
            reranker,
            config,
            ui: activeUi
          });
        }
        activeUi.notify('warn', `\nFile story-bible/${filename} already exists! Use /bible edit ${filename} to safely update it.`);
        if (arg) return '__back__';
        step = 0;
        continue;
      }

      if (!description || confirmInputFirst) {
        const ans = await activeUi.promptText({
          message: `What should story-bible/${filename} document? (Review or refine details before generating):`,
          defaultValue: description,
          prefill: 'editable',
          multiline: true
        });
        if (isEscapeBack(ans)) {
          if (confirmInputFirst) return { saved: false, cancelled: true };
          if (arg) return '__back__';
          step = 0;
          continue;
        }
        description = (ans || '').trim();
        if (confirmInputFirst && !description) {
          activeUi.notify('warn', 'No details provided. Cancelled Story Bible creation.');
          return { saved: false, cancelled: true };
        }
      }
      step = 2;
    } else if (step === 2) {
      const resolved = resolveSafeBibleFile(bibleDir, filename);
      if (!resolved) {
        activeUi.notify('error', `\nInvalid Story Bible path: "${filename}".`);
        return '__back__';
      }
      filename = resolved.relName;
      const filePath = resolved.filePath;
      let fileContent = '';

      if (description && description.trim()) {
        await enforceWorkflowCooldown({
          groqClient,
          config,
          activeUi,
          modelKey: 'large',
          estimatedTokens: 1500
        });
        const attachedXml = await buildMentionedFilesContextXml(cwd, editorContext);
        const spinner = activeUi.spinner(`Drafting story-bible/${filename} in paragraph format...`).start();
        try {
          fileContent = await groqClient.chatCompletion({
            model: 'large',
            messages: [
              { role: 'system', content: entryOnly ? BIBLE_ENTRY_ONLY_SYSTEM_PROMPT : CREATE_BIBLE_FILE_SYSTEM_PROMPT },
              {
                role: 'user',
                content: `Project Title: ${config.projectTitle || 'Novel'}\nWriting Style: ${config.writingStyle || 'Prose'}\n\n${attachedXml ? `${attachedXml}\n\n` : ''}Target File: story-bible/${filename}\n${entryOnly ? 'Generate ONLY the requested entry section (starting with ## Heading).' : ''}\nTopic & Requirements:\n${description.trim()}`
              }
            ],
            temperature: INVARIANT_TEMPERATURES.temperaturePlan,
            sessionId: 'bible_create',
            workflow: 'CREATE_BIBLE_FILE',
            signal: activeUi.signal
          });
          spinner.succeed(`Generated draft for story-bible/${filename}`);
          groqClient?.quotaManager?.recordGenerationEnd?.();
        } catch (err) {
          spinner.fail(`Generation failed: ${err.message}`);
          return;
        }
      } else {
        const title = path.basename(filename, path.extname(filename)).replace(/[-_]/g, ' ').toUpperCase();
        fileContent = `# ${title}\n\nWrite your canon details here in paragraphs...\n`;
      }

      activeUi.printPreview(`--- Preview: story-bible/${filename} ---`, fileContent);
      onPhase?.('review');

      const review = await activeUi.reviewDraft({
        draftContent: fileContent,
        targetPath: `story-bible/${filename}`,
        itemLabel: `new Story Bible file story-bible/${filename}`,
        allowPause: false,
        preferredEditor: config.editor,
        quotaManager: groqClient?.quotaManager,
        config,
        model: (description && description.trim())
          ? (config.models?.large || 'openai/gpt-oss-120b')
          : (config.models?.small || 'openai/gpt-oss-20b')
      });

      if (review.action === 'back') {
        step = 1;
        continue;
      }

      if (review.action === 'retry') {
        description = review.feedback ? `${description}\n\nRevision: ${review.feedback}`.trim() : description;
        continue;
      }

      if (review.action === 'accept') {
        const savedEntryContent = await autoTagTextWithWorkspaceBible(review.content.trim(), cwd, config, {
          filePath: `story-bible/${filename}`,
          removeLegacyBoilerplate: true,
          stripUnresolvedTags: true
        });
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, savedEntryContent + '\n', 'utf8');
        activeUi.notify('success', `\nSuccessfully created story-bible/${filename}!`);
        activeUi.emitMeta('files_changed', { paths: [`story-bible/${filename}`] });

        const syncSpinner = activeUi.spinner('Indexing new file into LanceDB...').start();
        try {
          await syncAllFiles({ cwd, vectorStore, embedder, config });
          syncSpinner.succeed(`story-bible/${filename} indexed as Tier 1 canon.`);
        } catch (err) {
          syncSpinner.fail(`Index update failed: ${err.message}`);
        }
        await maybeOfferRippleAfterBibleEntrySave({
          filename,
          entryContent: savedEntryContent,
          entryOnly,
          skipRipplePrompt,
          rippleDepth,
          visitedEntityKeys,
          cwd,
          config,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          activeUi
        });
        return {
          saved: true,
          path: `story-bible/${filename}`,
          name: extractPrimaryHeadingName(savedEntryContent, ''),
          content: savedEntryContent
        };
      }
      return { saved: false };
    }
  }
}

/**
 * Safely edits an existing Story Bible file without ruining or wiping previous content
 */
export async function handleBibleEdit({
  arg = '',
  initialInstructions = '',
  editModeOverride = '',
  confirmInputFirst = false,
  entryOnly = false,
  skipRipplePrompt = false,
  rippleDepth = 0,
  visitedEntityKeys = null,
  onPhase = null,
  editorContext = null,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker = null,
  config,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const bibleDir = path.join(cwd, 'story-bible');
  await fs.mkdir(bibleDir, { recursive: true });

  let filename = (arg || '').trim();
  let editMode = editModeOverride || 'editor';
  let instructions = String(initialInstructions || '').trim();
  let step = filename ? 1 : 0;

  while (step >= 0 && step <= 3) {
    if (step === 0) {
      const bibleFiles = await listBibleFilesRecursive(bibleDir);

      if (bibleFiles.length === 0) {
        activeUi.notify('warn', '\nNo Story Bible files found in story-bible/. Create one with /bible create.');
        return '__back__';
      }

      const choices = bibleFiles.map((f) => ({ name: f, value: f }));
      choices.push({ name: chalk.dim('← Cancel'), value: '__cancel__' });

      const ans = await activeUi.select({
        message: 'Select a Story Bible file to edit:',
        choices
      });

      if (isEscapeBack(ans) || ans === '__cancel__') return '__back__';
      filename = ans;
      step = 1;
    } else if (step === 1) {
      const resolved = resolveSafeBibleFile(bibleDir, filename);
      if (!resolved) {
        activeUi.notify('error', `\nInvalid Story Bible path: "${filename}". Path must remain inside story-bible/.`);
        if (arg) return '__back__';
        filename = '';
        step = 0;
        continue;
      }
      filename = resolved.relName;
      const filePath = resolved.filePath;

      let existingContent = '';
      let fileExists = false;
      try {
        existingContent = await fs.readFile(filePath, 'utf8');
        fileExists = true;
      } catch {
        fileExists = false;
      }

      if (!fileExists) {
        if (instructions || confirmInputFirst) {
          return handleBibleCreate({
            arg: filename,
            initialDescription: instructions,
            confirmInputFirst,
            entryOnly,
            skipRipplePrompt,
            rippleDepth,
            visitedEntityKeys,
            onPhase,
            editorContext,
            cwd,
            groqClient,
            vectorStore,
            embedder,
            reranker,
            config,
            ui: activeUi
          });
        }
        activeUi.notify('warn', `\nFile story-bible/${filename} does not exist. Use /bible create to create it.`);
        if (arg) return '__back__';
        step = 0;
        continue;
      }

      if (editModeOverride === 'ai' && (instructions || confirmInputFirst)) {
        editMode = 'ai';
        step = confirmInputFirst ? 2 : 3;
        continue;
      }

      const ans = await activeUi.select({
        message: `How would you like to edit story-bible/${filename}?`,
        choices: [
          { name: activeUi.isCli ? `Open and edit directly in text editor (${config.editor || 'editor'})` : 'Edit directly in Center Pane editor', value: 'editor' },
          { name: `AI-assisted update (add or refine lore while strictly preserving existing text)`, value: 'ai' },
          { name: chalk.dim('← Cancel'), value: 'cancel' }
        ]
      });

      if (isEscapeBack(ans) || ans === 'cancel') {
        if (arg) return '__back__';
        step = 0;
        continue;
      }

      editMode = ans;

      if (editMode === 'editor') {
        const editedRes = await activeUi.editDocument({
          kind: 'file',
          title: `Edit story-bible/${filename}`,
          content: existingContent,
          preferredEditor: config.editor,
          targetPath: `story-bible/${filename}`
        });

        if (editedRes?.cancelled || editedRes?.submitted === false || isEscapeBack(editedRes?.content)) {
          activeUi.notify('info', 'Direct editor cancelled. Keeping original file untouched.');
          continue;
        }

        const review = await activeUi.reviewDraft({
          draftContent: editedRes.content,
          previousContent: existingContent,
          targetPath: `story-bible/${filename}`,
          itemLabel: `edited story-bible/${filename}`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: config.models?.small || 'openai/gpt-oss-20b'
        });

        if (review.action === 'back') {
          continue;
        }

        if (review.action === 'accept') {
          const backupPath = await createBackup(filePath, cwd);
          if (backupPath) {
            activeUi.emitMeta('backup', { relativePath: path.relative(cwd, backupPath) });
          }
          await fs.writeFile(filePath, review.content.trim() + '\n', 'utf8');
          activeUi.notify('success', `\nSaved changes to story-bible/${filename}. Previous content preserved.`);
          activeUi.emitMeta('files_changed', { paths: [`story-bible/${filename}`] });

          const syncSpinner = activeUi.spinner('Syncing updated Story Bible to LanceDB...').start();
          try {
            await syncAllFiles({ cwd, vectorStore, embedder, config });
            syncSpinner.succeed('LanceDB hybrid RAG updated with edits.');
          } catch (err) {
            syncSpinner.fail(`Sync error: ${err.message}`);
          }
          return { saved: true, path: `story-bible/${filename}` };
        }
        return { saved: false, cancelled: true };
      }

      step = 2;
    } else if (step === 2) {
      const ans = await activeUi.promptText({
        message: entryOnly
          ? `Describe the new or updated entry for story-bible/${filename} (review/edit before generating):`
          : `What additions, lore updates, or adjustments would you like to make to ${filename}?`,
        defaultValue: instructions,
        prefill: 'editable',
        multiline: true
      });

      if (isEscapeBack(ans)) {
        if (confirmInputFirst) return { saved: false, cancelled: true };
        step = 1;
        continue;
      }

      if (!ans || !ans.trim()) {
        activeUi.notify('warn', 'No instructions provided. Keeping original file untouched.');
        return { saved: false, cancelled: true };
      }

      instructions = ans.trim();
      step = 3;
    } else if (step === 3) {
      const resolved = resolveSafeBibleFile(bibleDir, filename);
      if (!resolved) {
        activeUi.notify('error', `\nInvalid Story Bible path: "${filename}".`);
        return '__back__';
      }
      const filePath = resolved.filePath;
      let existingContent = '';
      try {
        existingContent = await fs.readFile(filePath, 'utf8');
      } catch {}

      let currentFeedback = '';
      while (true) {
        await enforceWorkflowCooldown({
          groqClient,
          config,
          activeUi,
          modelKey: 'large',
          estimatedTokens: 1600
        });
        const attachedXml = await buildMentionedFilesContextXml(cwd, editorContext);
        const spinner = activeUi.spinner(`Updating story-bible/${filename} with AI (preserving existing canon)...`).start();
        let updatedContent = '';

        try {
          const messages = entryOnly
            ? [
                { role: 'system', content: BIBLE_ENTRY_ONLY_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `Project Title: ${config.projectTitle || 'Novel'}\nTarget File: story-bible/${filename}\n\n${attachedXml ? `${attachedXml}\n\n` : ''}EXISTING CANON CONTEXT (for consistency only — do NOT repeat other entries):\n${existingContent.slice(0, 8000)}\n\nAUTHOR REQUESTED NEW/UPDATED ENTRY:\n${instructions}${currentFeedback ? `\n\nREVISION FEEDBACK:\n${currentFeedback}` : ''}\n\nOutput ONLY the single new or updated entry section starting with \`## <Entry Name>\`.`
                }
              ]
            : [
                { role: 'system', content: EDIT_BIBLE_FILE_SYSTEM_PROMPT },
                {
                  role: 'user',
                  content: `Project Title: ${config.projectTitle || 'Novel'}\nFile: story-bible/${filename}\n\n${attachedXml ? `${attachedXml}\n\n` : ''}EXISTING CANON CONTENT (PRESERVE ALL EXISTING FACTS & PARAGRAPHS):\n${existingContent}\n\nAUTHOR REQUESTED UPDATE (INTEGRATE SEAMLESSLY WITHOUT RUINING EXISTING CONTENT):\n${instructions}${currentFeedback ? `\n\nREVISION FEEDBACK:\n${currentFeedback}` : ''}`
                }
              ];

          updatedContent = await groqClient.chatCompletion({
            model: 'large',
            messages,
            temperature: INVARIANT_TEMPERATURES.temperaturePlan,
            sessionId: 'bible_edit',
            workflow: entryOnly ? 'CREATE_BIBLE_ENTRY' : 'EDIT_BIBLE_FILE',
            signal: activeUi.signal
          });

          spinner.succeed(
            entryOnly
              ? `Generated entry draft for story-bible/${filename}`
              : `Generated updated draft for story-bible/${filename}`
          );
          groqClient?.quotaManager?.recordGenerationEnd?.();
        } catch (err) {
          spinner.fail(`Failed to update: ${err.message}`);
          return { saved: false, error: err.message };
        }

        activeUi.printPreview(
          entryOnly
            ? `--- Entry Preview for story-bible/${filename} ---`
            : `--- Updated Preview: story-bible/${filename} ---`,
          updatedContent
        );
        onPhase?.('review');

        const review = await activeUi.reviewDraft({
          draftContent: updatedContent,
          ...(entryOnly ? {} : { previousContent: existingContent }),
          targetPath: `story-bible/${filename}`,
          itemLabel: entryOnly ? `new/updated entry for story-bible/${filename}` : `updated story-bible/${filename}`,
          allowPause: false,
          preferredEditor: config.editor,
          quotaManager: groqClient?.quotaManager,
          config,
          model: config.models?.large || 'openai/gpt-oss-120b'
        });

        if (review.action === 'back') {
          step = 2;
          break;
        }

        if (review.action === 'retry') {
          currentFeedback = review.feedback || 'Refine integration while preserving all existing canon.';
          continue;
        }

        if (review.action === 'accept') {
          const backupPath = await createBackup(filePath, cwd);
          if (backupPath) {
            activeUi.emitMeta('backup', { relativePath: path.relative(cwd, backupPath) });
          }
          const savedEntryContent = await autoTagTextWithWorkspaceBible(review.content.trim(), cwd, config, {
            filePath: `story-bible/${filename}`,
            removeLegacyBoilerplate: true,
            stripUnresolvedTags: true
          });
          const finalContent = entryOnly
            ? mergeBibleEntryIntoFile(existingContent, savedEntryContent)
            : savedEntryContent + '\n';
          await fs.writeFile(filePath, finalContent, 'utf8');
          activeUi.notify('success', `\nSuccessfully updated story-bible/${filename} without ruining previous lore!`);
          activeUi.emitMeta('files_changed', { paths: [`story-bible/${filename}`] });

          const syncSpinner = activeUi.spinner('Syncing updated file to LanceDB...').start();
          try {
            await syncAllFiles({ cwd, vectorStore, embedder, config });
            syncSpinner.succeed('LanceDB hybrid RAG updated with new edits.');
          } catch (err) {
            syncSpinner.fail(`Sync error: ${err.message}`);
          }
          if (entryOnly) {
            await maybeOfferRippleAfterBibleEntrySave({
              filename,
              entryContent: savedEntryContent,
              entryOnly,
              skipRipplePrompt,
              rippleDepth,
              visitedEntityKeys,
              cwd,
              config,
              groqClient,
              vectorStore,
              embedder,
              reranker,
              activeUi
            });
          }
          return {
            saved: true,
            path: `story-bible/${filename}`,
            name: extractPrimaryHeadingName(savedEntryContent, ''),
            content: savedEntryContent
          };
        }
        return { saved: false, cancelled: true };
      }
    }
  }
}

/**
 * Deletes a character or location entry (with backup + RAG sync) and runs
 * opt-in delete ripple cleanup + read-only chapter/manuscript warnings.
 */
export async function handleBibleDelete({
  arg = '',
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker = null,
  config,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const raw = String(arg || '').trim();
  let kind = '';
  let name = '';

  const m = raw.match(/^(characters?|locations?)\s+(.+)$/i);
  if (m) {
    kind = normalizeBibleEntityKind(m[1]).kind;
    name = m[2].trim();
  } else if (raw) {
    name = raw;
  }

  if (!kind) {
    if (!activeUi.isInteractive) return { deleted: false };
    const pickedKind = await activeUi.select({
      message: 'Delete from which Story Bible section?',
      choices: [
        { name: 'Characters (story-bible/characters.md)', value: 'characters' },
        { name: 'Locations (story-bible/locations.md)', value: 'locations' },
        { name: chalk.dim('← Cancel'), value: 'cancel' }
      ]
    });
    if (isEscapeBack(pickedKind) || pickedKind === 'cancel') return '__back__';
    kind = pickedKind;
  }

  const info = normalizeBibleEntityKind(kind);
  const filePath = path.join(cwd, info.relPath);
  let fileContent = '';
  try {
    fileContent = await fs.readFile(filePath, 'utf8');
  } catch {
    activeUi.notify('warn', `${info.relPath} does not exist yet.`);
    return { deleted: false };
  }

  const entries = parseBibleEntries(fileContent);
  if (entries.length === 0) {
    activeUi.notify('warn', `No entries found in ${info.relPath}.`);
    return { deleted: false };
  }

  let targetEntry = name
    ? entries.find((e) => e.name.toLowerCase() === name.toLowerCase())
    : null;

  if (!targetEntry) {
    if (!activeUi.isInteractive) return { deleted: false };
    const picked = await activeUi.select({
      message: `Select ${info.kind === 'characters' ? 'character' : 'location'} to delete:`,
      choices: [
        ...entries.map((e) => ({ name: `${e.name} (${e.wordCount}w)`, value: e.name })),
        { name: chalk.dim('← Cancel'), value: '__cancel__' }
      ]
    });
    if (isEscapeBack(picked) || picked === '__cancel__') return '__back__';
    targetEntry = entries.find((e) => e.name === picked);
  }

  if (!targetEntry) {
    activeUi.notify('warn', `Entry "${name}" not found in ${info.relPath}.`);
    return { deleted: false };
  }

  if (activeUi.isInteractive) {
    const confirm = await activeUi.select({
      message: `Delete "${targetEntry.name}" from ${info.relPath}? (A safety backup will be saved first.)`,
      choices: [
        { name: `Yes — delete "${targetEntry.name}"`, value: 'yes' },
        { name: 'Cancel', value: 'no' }
      ],
      defaultValue: 'no'
    });
    if (isEscapeBack(confirm) || confirm !== 'yes') return { deleted: false, cancelled: true };
  }

  const meta = parseLegacyOkfMetaLine(targetEntry.rawBlock);
  const delRes = await deleteBibleEntity(cwd, info.kind, targetEntry.name);
  activeUi.notify('success', `\nDeleted "${delRes.deletedName}" from ${delRes.filePath} (backup saved).`);
  activeUi.emitMeta('files_changed', { paths: [delRes.filePath] });

  if (vectorStore && embedder) {
    const syncSpinner = activeUi.spinner('Updating LanceDB index…').start();
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
      syncSpinner.succeed('LanceDB updated.');
    } catch (err) {
      syncSpinner.fail(`Sync error: ${err.message}`);
    }
  }

  await runInteractiveBibleDeleteRippleWorkflow({
    cwd,
    config,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    activeUi,
    triggerKind: info.kind,
    triggerName: delRes.deletedName,
    triggerContent: targetEntry.rawBlock,
    deletedId: meta.id || '',
    deletedAliases: meta.aliases || [],
    deletedLineRange: delRes.deletedLineRange || null
  });

  return {
    deleted: true,
    ...delRes,
    deletedId: meta.id || '',
    deletedAliases: meta.aliases || [],
    deletedContent: targetEntry.rawBlock
  };
}

/**
 * Lists all Story Bible files with word counts and sections
 */
export async function handleBibleList({ cwd = process.cwd(), ui = null }) {
  const activeUi = resolveUiAdapter(ui);
  const bibleDir = path.join(cwd, 'story-bible');
  try {
    const bibleFiles = await listBibleFilesRecursive(bibleDir);

    if (bibleFiles.length === 0) {
      activeUi.notify('warn', '\nNo Story Bible files found in story-bible/.');
      return [];
    }

    const entries = [];
    if (activeUi.isCli) {
      console.log(chalk.bold.cyan(`\n  Story Bible Files (${bibleFiles.length} Total):`));
    }
    for (const file of bibleFiles) {
      const content = await fs.readFile(path.join(bibleDir, file), 'utf8');
      const lines = content.split('\n').length;
      const words = content.trim().split(/\s+/).filter(Boolean).length;
      const headers = content.match(/^#{1,3}\s+(.+)$/gm) || [];
      const headerNames = headers.map((h) => h.replace(/^#{1,3}\s+/, ''));
      entries.push({ file, path: `story-bible/${file}`, words, lines, headers: headerNames });

      if (activeUi.isCli) {
        const headerPreview = headerNames.slice(0, 3).join(', ');
        console.log(`  ${chalk.green(file.padEnd(24))} ${chalk.dim(`${words} words, ${lines} lines`)}`);
        if (headerPreview) {
          console.log(`    ${chalk.dim('Sections:')} ${chalk.white(headerPreview)}${headers.length > 3 ? chalk.dim(', ...') : ''}`);
        }
      }
    }
    if (activeUi.isCli) {
      console.log('');
    } else {
      const summaryMd = entries
        .map((e) => `- \`${e.path}\` — **${e.words} words**, ${e.lines} lines${e.headers.length ? ` (${e.headers.slice(0, 3).join(', ')})` : ''}`)
        .join('\n');
      activeUi.notify('info', `**Story Bible Files (${entries.length}):**\n\n${summaryMd}`);
    }
    return entries;
  } catch (err) {
    activeUi.notify('error', `Failed to list Story Bible files: ${err.message}`);
    return [];
  }
}

export async function handleBibleSave({
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  conversationMgr,
  config,
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const recentTurns = conversationMgr.getRecentTurns(6);
  if (recentTurns.length === 0) {
    activeUi.notify('warn', 'No recent conversation turns to extract lore from.');
    return;
  }

  const spinner = activeUi.spinner('Extracting new lore decisions from recent conversation...').start();
  let extracted = null;

  try {
    const transcript = recentTurns.map((t) => `${t.role.toUpperCase()}: ${t.content}`).join('\n\n');
    extracted = await groqClient.jsonCompletion({
      model: 'small',
      messages: [
        { role: 'system', content: BIBLE_SAVE_EXTRACT_SYSTEM_PROMPT },
        { role: 'user', content: `Extract lore from this conversation:\n\n${transcript}` }
      ],
      temperature: 0.2,
      sessionId: conversationMgr.current?.id || 'current',
      workflow: 'EXTRACT_LORE_SAVE'
    });
    spinner.succeed('Lore extraction complete.');
  } catch (err) {
    spinner.fail(`Failed to extract lore: ${err.message}`);
    return;
  }

  if (!extracted?.markdownContent || !extracted.markdownContent.trim()) {
    activeUi.notify('warn', `\nNo new permanent lore identified to save: ${extracted?.rationale || 'None'}`);
    return;
  }

  const storyBibleRoot = path.resolve(cwd, 'story-bible');
  const rawName = String(extracted.targetFile || 'world-and-lore.md').replace(/\\/g, '/').replace(/^story-bible\//i, '');
  let targetPath = path.resolve(storyBibleRoot, rawName || 'world-and-lore.md');
  if (!targetPath.startsWith(`${storyBibleRoot}${path.sep}`)) {
    targetPath = path.join(storyBibleRoot, 'world-and-lore.md');
  }
  const safeRelativeFile = path.relative(storyBibleRoot, targetPath).replace(/\\/g, '/');

  const preview = `# Proposed Addition to story-bible/${safeRelativeFile}
**Rationale:** ${extracted.rationale || 'New lore decision'}
**Section:** ${extracted.sectionTitle || 'General'}

${extracted.markdownContent}
`;

  activeUi.printPreview('', preview);

  const review = await activeUi.reviewDraft({
    draftContent: extracted.markdownContent,
    targetPath: `story-bible/${safeRelativeFile}`,
    itemLabel: `addition to story-bible/${safeRelativeFile}`,
    allowPause: false,
    preferredEditor: config.editor,
    quotaManager: groqClient?.quotaManager,
    config,
    model: config.models?.small || 'openai/gpt-oss-20b'
  });

  if (review.action === 'accept') {
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    let existing = '';
    try {
      existing = await fs.readFile(targetPath, 'utf8');
      await createBackup(targetPath, cwd);
    } catch {
      existing = '';
    }

    const sectionTitle = (extracted.sectionTitle || 'New Entry').trim();
    const cleanedBody = review.content.trim();
    const trimmedBodyWithoutDupHeader = cleanedBody.replace(
      new RegExp(`^#{1,6}\\s+${sectionTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n+`, 'i'),
      ''
    );
    const prefix = existing.trim() ? '\n\n' : '';
    const toAppend = `${prefix}### ${sectionTitle}\n${trimmedBodyWithoutDupHeader}\n`;
    await fs.appendFile(targetPath, toAppend, 'utf8');
    activeUi.notify('success', `\nAppended new lore to story-bible/${safeRelativeFile} without affecting previous content.`);
    activeUi.emitMeta('files_changed', { paths: [`story-bible/${safeRelativeFile}`] });

    const syncSpinner = activeUi.spinner('Re-indexing Story Bible...').start();
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
      syncSpinner.succeed('Story Bible updated and re-indexed in LanceDB.');
    } catch (err) {
      syncSpinner.fail(`Index update failed: ${err.message}`);
    }
  }
}
