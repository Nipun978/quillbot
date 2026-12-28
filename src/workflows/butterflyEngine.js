import fs from 'node:fs/promises';
import path from 'node:path';
import { BUTTERFLY_AUDIT_SYSTEM_PROMPT } from '../llm/prompts.js';
import { parseCondensedBeats, getChapterSoFarPath, padChapter } from '../config/condensedManager.js';
import { computeCompactDiff } from '../config/tasteManager.js';
import { parseBeatsFromPlan, parseChapterBeats } from '../parsers/planParser.js';
import { enforceWorkflowCooldown } from '../llm/quotaManager.js';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'from', 'this', 'into', 'have', 'were',
  'when', 'what', 'will', 'your', 'then', 'than', 'them', 'they', 'their', 'there',
  'been', 'would', 'could', 'should', 'about', 'after', 'before', 'while', 'where',
  'which', 'who', 'whom', 'whose', 'only', 'just', 'like', 'some', 'more', 'most',
  'also', 'very', 'here', 'over', 'under', 'back', 'down', 'away', 'still', 'both',
  'each', 'other', 'such', 'does', 'did', 'done', 'had', 'has', 'was', 'are', 'not',
  'but', 'out', 'off', 'she', 'her', 'his', 'him', 'its', 'our', 'you', 'now',
  'beat', 'chapter', 'scene', 'plan', 'prose', 'facts', 'milestones', 'dialogue',
  'sensory', 'anchors', 'none', 'said', 'asked', 'replied', 'looked', 'turned', 'stood'
]);

function extractKeywordsAndEntities(text = '', knownCharacters = []) {
  const clean = String(text || '');
  const tokens = new Set();

  // Lowercase content words >= 4 chars
  const wordMatches = clean.match(/[\p{L}\p{N}'-]{4,}/gu) || [];
  for (const w of wordMatches) {
    const lower = w.toLowerCase();
    if (!STOP_WORDS.has(lower)) {
      tokens.add(lower);
    }
  }

  // Emphasized known characters matched inside edit text
  const lowerClean = clean.toLowerCase();
  const matchedChars = [];
  for (const ch of knownCharacters) {
    const chLower = ch.toLowerCase();
    if (chLower.length >= 2 && lowerClean.includes(chLower)) {
      matchedChars.push(ch);
      tokens.add(chLower);
    }
  }

  return { tokens, matchedChars };
}

async function loadKnownCharacterNames(cwd) {
  try {
    const raw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    const names = [];
    const headingRegex = /^##\s+(.+?)\s*$/gm;
    let m;
    while ((m = headingRegex.exec(raw)) !== null) {
      const name = m[1].replace(/\s*\(.*?\)\s*/g, '').trim();
      if (name && !/^(characters|notes|overview|summary|minor|major)/i.test(name)) {
        names.push(name);
        const firstToken = name.split(/\s+/)[0];
        if (firstToken && firstToken.length >= 3) names.push(firstToken);
      }
    }
    return [...new Set(names)];
  } catch {
    return [];
  }
}

async function loadChapterCondensedEntry(cwd, chapterNum) {
  const condensedPath = getChapterSoFarPath(chapterNum, cwd);
  const padded = padChapter(chapterNum);
  try {
    const raw = await fs.readFile(condensedPath, 'utf8');
    const beats = parseCondensedBeats(raw);
    return { chapterNum, source: 'condensed', beats, raw };
  } catch {
    // Fallback to compact plan/chapter summaries if chapter-so-far.md hasn't been created yet
    const chDir = path.join(cwd, 'project', `chapter-${padded}`);
    const fallbackBeats = [];
    try {
      const chRaw = await fs.readFile(path.join(chDir, 'chapter.md'), 'utf8');
      const { beatsMap } = parseChapterBeats(chRaw);
      for (const [bNum, prose] of [...beatsMap.entries()].sort((a, b) => a[0] - b[0])) {
        const snippet = prose.replace(/\s+/g, ' ').slice(0, 220);
        fallbackBeats.push({ num: bNum, title: `Beat ${bNum}`, text: snippet, rawBlock: `### Beat ${bNum}\n${snippet}` });
      }
    } catch {}
    if (fallbackBeats.length === 0) {
      try {
        const planRaw = await fs.readFile(path.join(chDir, 'plan.md'), 'utf8');
        for (const b of parseBeatsFromPlan(planRaw)) {
          const snippet = `${b.characters || ''} ${b.setting || ''} ${b.action || ''}`.replace(/\s+/g, ' ').slice(0, 220);
          fallbackBeats.push({ num: b.num, title: b.title || `Beat ${b.num}`, text: snippet, rawBlock: `### Beat ${b.num}: ${b.title}\n${snippet}` });
        }
      } catch {}
    }
    return {
      chapterNum,
      source: 'fallback',
      beats: fallbackBeats,
      raw: fallbackBeats.map((b) => b.rawBlock).join('\n\n')
    };
  }
}

async function listAllProjectChapters(cwd) {
  const nums = new Set();
  for (const base of [path.join(cwd, 'project'), path.join(cwd, '.condensed', 'chapters')]) {
    try {
      const entries = await fs.readdir(base, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const m = e.name.match(/^chapter-(\d+)$/i);
        if (m) nums.add(parseInt(m[1], 10));
      }
    } catch {}
  }
  return [...nums].sort((a, b) => a - b);
}

function scoreOverlap(text, tokens) {
  if (!text || tokens.size === 0) return 0;
  const lower = String(text).toLowerCase();
  let hits = 0;
  for (const t of tokens) {
    if (t.length >= 4 && lower.includes(t)) {
      hits++;
      if (hits >= 5) break;
    }
  }
  return hits;
}

function parseIssuesJson(parsed) {
  const rawList = Array.isArray(parsed?.issues) ? parsed.issues : [];
  return rawList
    .filter((i) => i && typeof i === 'object' && i.conflict && Number(i.chapterNum) > 0 && Number(i.beatNum) > 0)
    .map((i, idx) => ({
      id: String(i.id || `bf-${i.chapterNum}-${i.beatNum}-${idx + 1}`),
      chapterNum: parseInt(i.chapterNum, 10),
      beatNum: parseInt(i.beatNum, 10),
      direction: ['upstream', 'downstream', 'same_chapter'].includes(i.direction) ? i.direction : 'downstream',
      fileType: i.fileType === 'plan' ? 'plan' : 'chapter',
      severity: i.severity === 'major' ? 'major' : 'minor',
      conflict: String(i.conflict || '').trim(),
      evidence: String(i.evidence || '').trim(),
      suggestedFix: String(i.suggestedFix || '').trim(),
      fixPrompt: String(i.fixPrompt || i.suggestedFix || '').trim(),
      status: 'open'
    }));
}

export function buildButterflyWaves({
  editedChapter,
  editedBeat,
  chapterEntries = [],
  editTokens = new Set()
}) {
  const wave1 = []; // Same chapter, other beats
  const wave2 = []; // Adjacent chapters (N-1, N+1)
  const wave3 = []; // Distant chapters passing deterministic keyword/entity overlap filter
  const skippedChapters = [];

  for (const entry of chapterEntries) {
    const chNum = entry.chapterNum;
    const distance = Math.abs(chNum - editedChapter);

    if (chNum === editedChapter) {
      for (const beat of entry.beats) {
        if (beat.num !== editedBeat) {
          wave1.push({ chapterNum: chNum, beatNum: beat.num, title: beat.title || '', text: beat.text });
        }
      }
      continue;
    }

    if (distance === 1) {
      for (const beat of entry.beats) {
        wave2.push({ chapterNum: chNum, beatNum: beat.num, title: beat.title || '', text: beat.text });
      }
      continue;
    }

    // Distant chapter: deterministically skip chapters with zero entity/keyword overlap
    const overlap = scoreOverlap(entry.raw, editTokens);
    if (overlap > 0 || editTokens.size === 0) {
      for (const beat of entry.beats) {
        wave3.push({ chapterNum: chNum, beatNum: beat.num, title: beat.title || '', text: beat.text });
      }
    } else {
      skippedChapters.push(chNum);
    }
  }

  const waves = [];
  if (wave1.length > 0) waves.push({ name: 'Wave 1: Same Chapter', items: wave1 });
  if (wave2.length > 0) waves.push({ name: 'Wave 2: Adjacent Chapters', items: wave2 });
  if (wave3.length > 0) waves.push({ name: 'Wave 3: Distant Overlapping Chapters', items: wave3 });

  return { waves, skippedChapters };
}

export function formatButterflyMarkdownReport({
  editedChapter,
  editedBeat,
  fileType = 'chapter',
  issues = [],
  wavesScanned = 0,
  skippedChapters = []
}) {
  const lines = [
    `# Butterfly Engine Continuity Report`,
    `- **Source Edit:** Chapter ${editedChapter}, Beat ${editedBeat} (\`${fileType}.md\`)`,
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Waves Scanned:** ${wavesScanned}${skippedChapters.length > 0 ? ` (Skipped zero-overlap chapters: ${skippedChapters.join(', ')})` : ''}`,
    `- **Issues Found:** ${issues.length}`,
    ''
  ];

  if (issues.length === 0) {
    lines.push('No upstream, same-chapter, or downstream continuity ripple conflicts were detected.');
    return lines.join('\n') + '\n';
  }

  for (let i = 0; i < issues.length; i++) {
    const iss = issues[i];
    const dirLabel = iss.direction === 'upstream'
      ? 'Upstream (earlier)'
      : iss.direction === 'same_chapter'
        ? 'Same Chapter'
        : 'Downstream (later)';
    const padded = padChapter(iss.chapterNum);
    lines.push(
      `## ${i + 1}. Chapter ${iss.chapterNum}, Beat ${iss.beatNum} — ${iss.severity.toUpperCase()} (${dirLabel})`,
      `- **Target File:** \`project/chapter-${padded}/${iss.fileType}.md\``,
      `- **Conflict:** ${iss.conflict}`,
      ...(iss.evidence ? [`- **Evidence:** "${iss.evidence}"`] : []),
      ...(iss.suggestedFix ? [`- **Suggested Fix:** ${iss.suggestedFix}`] : []),
      `- **Manual CLI Command:** \`/${iss.fileType === 'plan' ? 'plan' : 'write'} ${iss.chapterNum} ${iss.beatNum}${iss.fixPrompt ? ` ${iss.fixPrompt}` : ''}\``,
      ''
    );
  }

  return lines.join('\n') + '\n';
}

export async function saveButterflyReport(cwd, reportParams) {
  const markdown = formatButterflyMarkdownReport(reportParams);
  const reportsDir = path.join(cwd, '.quillbot', 'reports');
  await fs.mkdir(reportsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = `butterfly-ch${padChapter(reportParams.editedChapter)}-b${reportParams.editedBeat}-${stamp}.md`;
  const relativePath = `.quillbot/reports/${fileName}`;
  await fs.writeFile(path.join(reportsDir, fileName), markdown, 'utf8');
  return { relativePath, fileName, markdown };
}

export function extractEditSignals(beforeContent = '', afterContent = '') {
  const before = String(beforeContent || '');
  const after = String(afterContent || '');

  const extractSet = (text, regex) => {
    const out = new Set();
    let m;
    while ((m = regex.exec(text)) !== null) {
      out.add((m[1] ?? m[0]).trim());
    }
    return out;
  };
  const diffAdded = (bSet, aSet) => [...aSet].filter((x) => !bSet.has(x));

  const numberWordsRe = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|hundred)\b/gi;
  const properNounRe = /\b([A-Z][a-zA-Z'-]{2,})\b/g;
  const ownershipRe = /\b(owned|own|owns|rented|rent|rents|hired|borrowed|bought|purchased|sold|married|widow|widower|single|dead|died|killed|blind|paralyzed|exiled|impure)\b/gi;
  const quoteRe = /"([^"\n]{3,140})"|“([^”\n]{3,140})”/g;
  const revealRe = /\b(?:my name is|i am|told (?:him|her) (?:his|her|she was|he was)|she was|he was)\s+([^.,;!\n]{2,60})/gi;

  const addedNumbers = diffAdded(
    extractSet(before.toLowerCase(), numberWordsRe),
    extractSet(after.toLowerCase(), numberWordsRe)
  ).slice(0, 12);
  const addedNames = diffAdded(
    extractSet(before, properNounRe),
    extractSet(after, properNounRe)
  ).filter((w) => !STOP_WORDS.has(w.toLowerCase())).slice(0, 12);
  const addedStates = diffAdded(
    extractSet(before.toLowerCase(), ownershipRe),
    extractSet(after.toLowerCase(), ownershipRe)
  ).slice(0, 12);
  const addedQuotes = diffAdded(
    extractSet(before, quoteRe),
    extractSet(after, quoteRe)
  ).slice(0, 6);
  const addedReveals = diffAdded(
    extractSet(before, revealRe),
    extractSet(after, revealRe)
  ).slice(0, 6);

  const lines = [];
  if (addedNumbers.length) lines.push(`- Added/changed numbers (note: day-to-day counts differ normally): ${addedNumbers.join(', ')}`);
  if (addedNames.length) lines.push(`- Newly introduced capitalized terms/names: ${addedNames.join(', ')}`);
  if (addedStates.length) lines.push(`- Added/changed ownership, status, or condition terms: ${addedStates.join(', ')}`);
  if (addedReveals.length) lines.push(`- Possible identity/backstory reveals added: ${addedReveals.map((r) => `"${r}"`).join('; ')}`);
  if (addedQuotes.length) lines.push(`- Added/changed dialogue quotes: ${addedQuotes.map((q) => `"${q}"`).join('; ')}`);

  return {
    addedNumbers,
    addedNames,
    addedStates,
    addedReveals,
    addedQuotes,
    formatted: lines.join('\n')
  };
}

async function loadDirectBibleFallback(cwd, editTokens = new Set()) {
  const sections = [];
  for (const fileName of ['characters.md', 'plot-overview.md']) {
    try {
      const raw = await fs.readFile(path.join(cwd, 'story-bible', fileName), 'utf8');
      const blocks = raw.split(/\n(?=##\s+)/).map((b) => b.trim()).filter(Boolean);
      const scored = blocks
        .map((b) => ({ b, score: scoreOverlap(b, editTokens) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 2);
      const picked = scored.length > 0 ? scored.map((x) => x.b) : blocks.slice(0, 1);
      if (picked.length > 0) {
        sections.push(`[story-bible/${fileName}]\n${picked.join('\n\n').slice(0, 900)}`);
      }
    } catch {}
  }
  return sections.join('\n\n').slice(0, 1800);
}

/**
 * Runs a batched outward-ripple Butterfly Engine continuity check using .condensed/ data.
 * Uses 1–3 small-model calls total and skips unrelated distant chapters deterministically.
 */
export async function runButterflyCheck({
  cwd = process.cwd(),
  editedChapter,
  editedBeat,
  fileType = 'chapter',
  beforeContent = '',
  afterContent = '',
  groqClient,
  config = {},
  vectorStore = null,
  embedder = null,
  signal = null,
  onProgress = null
}) {
  const chNum = parseInt(editedChapter, 10);
  const bNum = parseInt(editedBeat, 10);
  if (!Number.isFinite(chNum) || chNum < 1 || !Number.isFinite(bNum) || bNum < 1) {
    throw new Error('Valid chapter and beat numbers are required for Butterfly Check.');
  }

  const paddedEdited = padChapter(chNum);
  let targetAfter = String(afterContent || '').trim();
  if (!targetAfter) {
    const fileName = fileType === 'plan' ? 'plan.md' : 'chapter.md';
    try {
      const raw = await fs.readFile(path.join(cwd, 'project', `chapter-${paddedEdited}`, fileName), 'utf8');
      if (fileType === 'plan') {
        const matched = parseBeatsFromPlan(raw).find((b) => b.num === bNum);
        targetAfter = matched?.rawBlock || raw.slice(0, 1500);
      } else {
        const { beatsMap } = parseChapterBeats(raw);
        targetAfter = beatsMap.get(bNum) || raw.slice(0, 1500);
      }
    } catch {}
  }

  const { diffText } = beforeContent
    ? computeCompactDiff(beforeContent, targetAfter, 1400)
    : { diffText: '' };

  const editSummary = diffText
    ? `Edited Diff (Ch ${chNum} Beat ${bNum}, ${fileType}.md):\n${diffText}`
    : `Current Content (Ch ${chNum} Beat ${bNum}, ${fileType}.md):\n${targetAfter.slice(0, 1400)}`;

  const knownChars = await loadKnownCharacterNames(cwd);
  const { tokens: editTokens } = extractKeywordsAndEntities(`${diffText || ''}\n${targetAfter}`, knownChars);

  const allChapterNums = await listAllProjectChapters(cwd);
  const chapterEntries = [];
  for (const num of allChapterNums) {
    chapterEntries.push(await loadChapterCondensedEntry(cwd, num));
  }

  const { waves, skippedChapters } = buildButterflyWaves({
    editedChapter: chNum,
    editedBeat: bNum,
    chapterEntries,
    editTokens
  });

  if (waves.length === 0) {
    return {
      editedChapter: chNum,
      editedBeat: bNum,
      fileType,
      wavesScanned: 0,
      skippedChapters,
      issues: [],
      reportPath: null,
      skipped: false
    };
  }

  // Optional compact Story So Far context for distant ripples
  let storySoFar = '';
  try {
    storySoFar = (await fs.readFile(path.join(cwd, '.condensed', 'story-so-far.md'), 'utf8')).trim().slice(0, 1500);
  } catch {}

  // Optional compact Tier 1 Story Bible canon matching edited entities (with direct-file fallback)
  let bibleSnippet = '';
  if (vectorStore && embedder && typeof embedder.embedQuery === 'function' && typeof vectorStore.hybridSearch === 'function') {
    try {
      const qText = [...editTokens].slice(0, 18).join(' ');
      if (qText) {
        const isPaid = Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer');
        const vec = await embedder.embedQuery(qText);
        const hits = await vectorStore.hybridSearch({
          queryText: qText,
          queryVector: vec,
          vectorTopK: 6,
          bm25TopK: 6,
          sourceTypes: ['story-bible'],
          authorityTiers: [1],
          isPaid
        });
        bibleSnippet = hits.slice(0, 3).map((h) => `[${h.source_path}] ${String(h.text || '').slice(0, 350)}`).join('\n\n');
      }
    } catch {}
  }
  if (!bibleSnippet) {
    bibleSnippet = await loadDirectBibleFallback(cwd, editTokens);
  }

  const editSignals = beforeContent ? extractEditSignals(beforeContent, targetAfter) : { formatted: '' };

  const smallModel = groqClient?.resolveModel?.('small') || config?.models?.small || 'openai/gpt-oss-20b';
  const collected = [];
  let wavesScanned = 0;

  for (const wave of waves) {
    if (signal?.aborted) {
      const err = new Error('Butterfly Check cancelled.');
      err.name = 'AbortError';
      throw err;
    }

    onProgress?.({
      type: 'status',
      message: `Scanning ${wave.name} (${wave.items.length} beat${wave.items.length === 1 ? '' : 's'})...`
    });

    if (groqClient?.quotaManager?.enforceSmartRateLimit) {
      await groqClient.quotaManager.enforceSmartRateLimit({
        modelKey: 'small',
        resolvedModel: smallModel,
        cooldownSeconds: 0,
        isPaid: Boolean(config?.apiTier === 'paid' || config?.apiTier === 'developer'),
        estimatedTokens: 1200,
        signal,
        onWait: async (remaining, total, waitSignal) => {
          for (let s = remaining; s > 0; s--) {
            if (waitSignal?.aborted || signal?.aborted) {
              const err = new Error('Butterfly Check cancelled.');
              err.name = 'AbortError';
              throw err;
            }
            onProgress?.({ type: 'waiting', remaining: s, total, reason: 'tpm_buffer', message: `Free-tier TPM buffer — resuming ${wave.name} in ${s}s...` });
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        }
      });
    }

    const itemsBlock = wave.items
      .map((item) => {
        const dir = item.chapterNum < chNum
          ? 'upstream'
          : item.chapterNum > chNum
            ? 'downstream'
            : 'same_chapter';
        return `[Ch ${item.chapterNum} Beat ${item.beatNum} (${dir})${item.title ? ` — ${item.title}` : ''}]\n${item.text}`;
      })
      .join('\n\n');

    const userPrompt = `EDITED BEAT: Chapter ${chNum}, Beat ${bNum} (${fileType}.md)
${editSummary}

${editSignals.formatted ? `<structured_edit_signals>\n${editSignals.formatted}\n</structured_edit_signals>\n\n` : ''}${storySoFar ? `STORY SO FAR (Macro Context):\n${storySoFar}\n\n` : ''}${bibleSnippet ? `RELEVANT STORY BIBLE CANON:\n${bibleSnippet}\n\n` : ''}TARGET WAVE TO CHECK (${wave.name}):
${itemsBlock}

Identify ONLY genuine factual/causal/state ripple conflicts (premature reveals, ownership/status flips, backstory contradictions, injury/fate mismatches) caused by the edited beat against the target wave or Story Bible canon. Do NOT flag different counts on different days.`;

    try {
      const parsed = await groqClient.jsonCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: BUTTERFLY_AUDIT_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        maxTokens: 1536,
        reasoningEffort: 'low',
        signal,
        sessionId: `butterfly_ch${chNum}_b${bNum}`,
        workflow: 'BUTTERFLY_AUDIT',
        onRetryWait: (waitSec) => {
          onProgress?.({ type: 'waiting', remaining: waitSec, total: waitSec, reason: 'rate_limit_429', message: `Groq 429 rate limit — retrying ${wave.name} in ${waitSec}s...` });
        }
      });
      wavesScanned++;
      const waveIssues = parseIssuesJson(parsed).map((iss) => ({
        ...iss,
        direction: iss.chapterNum < chNum
          ? 'upstream'
          : iss.chapterNum > chNum
            ? 'downstream'
            : 'same_chapter'
      }));
      collected.push(...waveIssues);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      onProgress?.({
        type: 'status',
        message: `${wave.name} skipped due to API error: ${err.message}`
      });
    }
  }

  // Deduplicate & sort by severity then proximity to edited beat
  const seen = new Set();
  const deduped = [];
  for (const iss of collected) {
    const key = `${iss.chapterNum}:${iss.beatNum}:${iss.conflict.toLowerCase().slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      ...iss,
      id: `bf-${deduped.length + 1}-ch${iss.chapterNum}b${iss.beatNum}`
    });
  }

  deduped.sort((a, b) => {
    const sevA = a.severity === 'major' ? 0 : 1;
    const sevB = b.severity === 'major' ? 0 : 1;
    if (sevA !== sevB) return sevA - sevB;
    const distA = Math.abs(a.chapterNum - chNum) * 100 + Math.abs(a.beatNum - bNum);
    const distB = Math.abs(b.chapterNum - chNum) * 100 + Math.abs(b.beatNum - bNum);
    return distA - distB;
  });

  return {
    editedChapter: chNum,
    editedBeat: bNum,
    fileType,
    wavesScanned,
    skippedChapters,
    issues: deduped
  };
}
