import fs from 'node:fs/promises';
import { parseChapterBeats } from '../../parsers/planParser.js';

export function getLastNWords(text = '', count = 350) {
  if (!text) return '';
  const words = text.trim().split(/\s+/);
  if (words.length <= count) return text.trim();
  return words.slice(-count).join(' ');
}

export function getFirstNWords(text = '', count = 150) {
  if (!text) return '';
  const words = text.trim().split(/\s+/);
  if (words.length <= count) return text.trim();
  return words.slice(0, count).join(' ');
}

export async function getCompletedBeatsInChapter(chapterFilePath) {
  try {
    const content = await fs.readFile(chapterFilePath, 'utf8');
    const { beatsMap } = parseChapterBeats(content);
    const completedNums = Array.from(beatsMap.keys()).sort((a, b) => a - b);
    return {
      completedNums,
      content,
      lastBeatNum: completedNums.length > 0 ? Math.max(...completedNums) : 0
    };
  } catch {
    return { completedNums: [], content: '', lastBeatNum: 0 };
  }
}

export async function getBeatProseFromChapter(chapterFilePath, beatNum) {
  try {
    const content = await fs.readFile(chapterFilePath, 'utf8');
    const { beatsMap } = parseChapterBeats(content);
    return beatsMap.get(beatNum) || '';
  } catch {
    return '';
  }
}

export async function getProseBeforeBeat(chapterFilePath, targetBeatNum, tailWordLimit = 350) {
  if (targetBeatNum <= 1) {
    return '';
  }
  try {
    const content = await fs.readFile(chapterFilePath, 'utf8');
    if (!content.trim()) return '';

    const { beatsMap } = parseChapterBeats(content);
    const priorNums = Array.from(beatsMap.keys())
      .filter((n) => n < targetBeatNum)
      .sort((a, b) => a - b);

    if (priorNums.length === 0) return '';

    const textBeforeTarget = priorNums.map((n) => beatsMap.get(n)).join('\n\n');
    return getLastNWords(textBeforeTarget, tailWordLimit);
  } catch {
    return '';
  }
}

function mergeUniqueChunks(baseChunks = [], newChunks = [], maxCount = 5) {
  const seen = new Set();
  const out = [];
  for (const c of [...newChunks, ...baseChunks]) {
    if (!c) continue;
    const key = c.id || `${c.source_path || ''}::${c.section_title || ''}::${String(c.text || '').slice(0, 80)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
    if (out.length >= maxCount) break;
  }
  return out;
}

/**
 * Retrieves Tier 1 Story Bible canon and tightly capped Tier 2 manuscript excerpts
 * used SYMMETRICALLY by both the Beat Writer and the Continuity Critic.
 * Supports re-querying on [R]etry / [F]ix by merging new feedback keywords.
 */
export async function retrieveBeatRagContext({
  baseQueryTerms = '',
  extraFeedbackTerms = '',
  existingTier1 = [],
  existingTier2 = [],
  embedder,
  vectorStore,
  reranker,
  isPaid = false,
  topKBible = 5,
  topKTier2 = 3
}) {
  const queryText = [baseQueryTerms, extraFeedbackTerms].filter(Boolean).join(' ').trim();
  if (!queryText || !embedder || !vectorStore || !reranker) {
    return { tier1: existingTier1, tier2: existingTier2 };
  }

  let tier1 = existingTier1;
  let tier2 = existingTier2;
  try {
    const queryVector = await embedder.embedQuery(queryText);
    const bibleCandidates = await vectorStore.hybridSearch({
      queryText,
      queryVector,
      vectorTopK: 15,
      bm25TopK: 15,
      sourceTypes: isPaid ? ['story-bible', 'story-bible-reference'] : ['story-bible'],
      authorityTiers: [1],
      isPaid
    });
    const rerankedBible = await reranker.rerank({
      queryText,
      candidates: bibleCandidates,
      topK: topKBible
    });
    const freshTier1 = rerankedBible.filter((c) => Number(c.authority_tier) === 1);
    tier1 = extraFeedbackTerms
      ? mergeUniqueChunks(existingTier1, freshTier1, topKBible)
      : freshTier1;

    const supplementalCandidates = await vectorStore.hybridSearch({
      queryText,
      queryVector,
      vectorTopK: 10,
      bm25TopK: 10,
      sourceTypes: ['chapter', 'chapter-summary', 'condensed-story-so-far', 'conversation'],
      authorityTiers: [2, 3],
      isPaid
    });
    if (supplementalCandidates && supplementalCandidates.length > 0) {
      const rerankedSupp = await reranker.rerank({
        queryText,
        candidates: supplementalCandidates,
        topK: topKTier2
      });
      const freshTier2 = rerankedSupp.filter((c) => Number(c.authority_tier) === 2);
      tier2 = extraFeedbackTerms
        ? mergeUniqueChunks(existingTier2, freshTier2, topKTier2)
        : freshTier2;
    }
  } catch {
    // Best-effort retrieval; fall back to existing chunks
  }

  return { tier1, tier2 };
}

export function formatRelatedTier2Excerpts(tier2Chunks = [], activeLastSnippet = '') {
  if (!Array.isArray(tier2Chunks) || tier2Chunks.length === 0) return '';
  const tailNorm = String(activeLastSnippet || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const filtered = tier2Chunks
    .filter((c) => {
      const txt = String(c.text || '').replace(/\s+/g, ' ').trim();
      if (!txt) return false;
      if (tailNorm && tailNorm.includes(txt.toLowerCase().slice(0, 80))) return false;
      return true;
    })
    .slice(0, 3);
  if (filtered.length === 0) return '';
  return filtered
    .map((c) => `[Source: ${c.source_path || 'Manuscript'} - Section: ${c.section_title || 'Excerpt'}]\n${String(c.text || '').trim()}`)
    .join('\n\n---\n\n');
}
