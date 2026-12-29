import fs from 'node:fs/promises';
import path from 'node:path';
import { padChapter } from '../../parsers/planParser.js';
import { expandTagReferencesForRag } from '../../parsers/tagParser.js';

export function buildMacroStorySummaryString({ storySoFar = '', previousChapterSummary = '', currentChapterNum = 1 }) {
  return [
    storySoFar ? `### Story So Far (Chapters 1 to ${Math.max(1, currentChapterNum - 2)}):\n${storySoFar}` : '',
    previousChapterSummary ? `### Chapter ${currentChapterNum - 1} Summary:\n${previousChapterSummary}` : ''
  ].filter(Boolean).join('\n\n');
}

export function assemblePlanningStyle(config = {}) {
  const enhanced = (config.enhancedWritingStyle || '').trim();
  const core = (config.writingStyle || '').trim();
  if (core && enhanced && core !== enhanced) {
    return `Author's Original Writing Style (Higher Precedence):\n${core}\n\nAI-Enhanced Style Guide:\n${enhanced}`;
  }
  return core || enhanced || '';
}

export function mergeOriginalNotes(existingNotes = '', newNotes = '') {
  const prev = String(existingNotes || '').trim();
  const next = String(newNotes || '').trim();
  if (!next) return prev;
  if (!prev || prev === next || prev.includes(next)) return prev || next;
  if (next.includes(prev)) return next;
  return `${prev}\n\n${next}`;
}

export async function retrieveScopedPlanContext({
  searchQuery = '',
  embedder,
  vectorStore,
  reranker,
  topKBible = 5,
  topKSupp = 3,
  isPaid = false,
  cwd = process.cwd(),
  config = {}
}) {
  if (!searchQuery || !searchQuery.trim() || !embedder || !vectorStore || !reranker) {
    return { tier1: [], tier2: [], tier3: [] };
  }
  try {
    const tagExpanded = await expandTagReferencesForRag({
      queryText: searchQuery,
      cwd,
      config: { ...config, apiTier: isPaid ? 'paid' : (config?.apiTier || 'free') },
      maxDirectChunks: 4
    });
    const effectiveQuery = tagExpanded.expandedQuery || searchQuery;
    const queryVector = await embedder.embedQuery(effectiveQuery);
    const bibleCandidates = await vectorStore.hybridSearch({
      queryText: effectiveQuery,
      queryVector,
      vectorTopK: 15,
      bm25TopK: 15,
      sourceTypes: isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'],
      authorityTiers: [1],
      isPaid
    });
    const rerankedBible = await reranker.rerank({
      queryText: effectiveQuery,
      candidates: bibleCandidates,
      topK: topKBible
    });
    const directTier1 = tagExpanded.directChunks.filter((c) => Number(c.authority_tier) === 1);
    const seenT1 = new Set();
    const tier1 = [];
    for (const c of [...directTier1, ...rerankedBible.filter((x) => Number(x.authority_tier) === 1)]) {
      const k = `${c.source_path || ''}::${c.section_title || ''}`;
      if (seenT1.has(k)) continue;
      seenT1.add(k);
      tier1.push(c);
      if (tier1.length >= Math.max(topKBible, directTier1.length + 2)) break;
    }

    let tier2 = tagExpanded.directChunks.filter((c) => Number(c.authority_tier) === 2);
    let tier3 = [];
    if (topKSupp > 0) {
      const suppCandidates = await vectorStore.hybridSearch({
        queryText: effectiveQuery,
        queryVector,
        vectorTopK: 10,
        bm25TopK: 10,
        sourceTypes: ['chapter', 'chapter-summary', 'condensed-story-so-far', 'conversation'],
        authorityTiers: [2, 3],
        isPaid
      });
      if (suppCandidates && suppCandidates.length > 0) {
        const rerankedSupp = await reranker.rerank({
          queryText: effectiveQuery,
          candidates: suppCandidates,
          topK: topKSupp
        });
        const seenT2 = new Set(tier2.map((c) => `${c.source_path || ''}::${c.section_title || ''}`));
        for (const c of rerankedSupp.filter((x) => Number(x.authority_tier) === 2)) {
          const k = `${c.source_path || ''}::${c.section_title || ''}`;
          if (seenT2.has(k)) continue;
          seenT2.add(k);
          tier2.push(c);
        }
        tier3 = rerankedSupp.filter((c) => Number(c.authority_tier) === 3);
      }
    }
    return { tier1, tier2, tier3 };
  } catch {
    return { tier1: [], tier2: [], tier3: [] };
  }
}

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
