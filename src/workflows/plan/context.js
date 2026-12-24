import fs from 'node:fs/promises';
import path from 'node:path';
import { padChapter } from '../../parsers/planParser.js';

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
