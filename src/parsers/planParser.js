import { extractInlineTags, extractLegacyWikiLinks, stripInlineTagSyntax } from './tagParser.js';

export function padChapter(num) {
  return String(num).padStart(2, '0');
}

export function stripCreativityComments(text = '') {
  return String(text || '')
    .replace(/<!--\s*(?:planning|beat)-creativity:[^>]*-->\s*\n?/gi, '')
    .trim();
}

export function parseChapterPlanHeader(planContent = '') {
  if (!planContent) {
    return {
      title: '',
      chapterSummary: '',
      chapterInstructions: '',
      authorOriginalNotes: '',
      planningCreativity: 'balanced'
    };
  }
  const cleanContent = stripCreativityComments(planContent);
  const titleMatch = cleanContent.match(/^#\s+(?:Chapter\s+\d+:\s*)?(.*?)$/m);
  const summaryMatch = cleanContent.match(/##\s+Chapter Summary\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  const instrMatch = cleanContent.match(/##\s+Chapter Instructions\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  const origNotesMatch = cleanContent.match(/##\s+Author's Original Notes\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  return {
    title: titleMatch ? titleMatch[1].trim() : '',
    chapterSummary: summaryMatch ? summaryMatch[1].trim() : '',
    chapterInstructions: instrMatch ? instrMatch[1].trim() : '',
    authorOriginalNotes: origNotesMatch ? origNotesMatch[1].trim() : '',
    planningCreativity: 'balanced'
  };
}

export function upsertChapterOriginalNotes(planContent = '', notesText = '') {
  const cleanNotes = String(notesText || '').trim();
  const stripped = String(planContent || '')
    .replace(/\n*##\s+Author's Original Notes\s*\n[\s\S]*?(?=\n##\s+|$)/i, '')
    .trim();

  if (!cleanNotes) {
    return stripped;
  }

  const block = `## Author's Original Notes\n${cleanNotes}`;
  const beatsHeadingMatch = stripped.match(/\n(##\s+Beats\b)/i);
  if (beatsHeadingMatch && beatsHeadingMatch.index !== undefined) {
    const before = stripped.slice(0, beatsHeadingMatch.index).trimEnd();
    const after = stripped.slice(beatsHeadingMatch.index).trimStart();
    return `${before}\n\n${block}\n\n${after}`;
  }
  return stripped ? `${stripped}\n\n${block}` : block;
}

export function upsertBeatOriginalNotes(beatBlock = '', notesText = '') {
  const cleanNotes = String(notesText || '').trim();
  const stripped = String(beatBlock || '')
    .replace(/\n?(?:[-*]\s*)?\*\*Author's Original Notes:\*\*[\s\S]*?(?=(?:\n(?:[-*]\s*)?\*\*(?:Characters|Setting|Location|Beat Outline|Action|Author's Notes|Author Notes|Goal\/Hook|Beat Instructions|Instructions):\*\*)|$)/i, '')
    .trim();

  if (!cleanNotes) {
    return stripped;
  }

  const formattedLine = cleanNotes.includes('\n')
    ? `- **Author's Original Notes:**\n${cleanNotes}`
    : `- **Author's Original Notes:** ${cleanNotes}`;

  return stripped ? `${stripped}\n${formattedLine}` : formattedLine;
}

/**
 * Tolerant beat parser supporting standard "### Beat N: Title", optional colons/dashes,
 * or "## Beat N: Title" while isolating "## Author Clarifications" postscripts.
 */
export function parseBeatsFromPlan(planContent) {
  if (!planContent) return [];
  const clarifyIdx = planContent.search(/\n##\s+(?:Author\s+Clarifications|Clarifications)/i);
  const beatsSection = clarifyIdx !== -1 ? planContent.slice(0, clarifyIdx) : planContent;

  const beatRegex = /^#{2,3}\s*Beat\s+(\d+)(?:\s*[:\-–—]\s*(.*))?$/gim;
  const indices = [];
  let match;

  while ((match = beatRegex.exec(beatsSection)) !== null) {
    indices.push({
      index: match.index,
      beatNum: parseInt(match[1], 10),
      title: (match[2] || '').trim()
    });
  }

  if (indices.length === 0) return [];

  const lastBeatStartIndex = indices[indices.length - 1].index;
  const afterLastBeat = beatsSection.slice(lastBeatStartIndex);
  let lastBeatEndIndex = beatsSection.length;
  const postSectionMatch = afterLastBeat.match(/\n(##\s+(?!Beat\s+\d+)[^\n]+[\s\S]*)$/);
  if (postSectionMatch) {
    lastBeatEndIndex = lastBeatStartIndex + postSectionMatch.index;
  }

  const beats = [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i].index;
    const end = i < indices.length - 1 ? indices[i + 1].index : lastBeatEndIndex;
    const fullBlock = beatsSection.slice(start, end).trim();
    const cleanBlock = stripCreativityComments(fullBlock);

    const charsMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*Characters:\*\*\s*([^\n\r]+)/i);
    const settingMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Setting|Location):\*\*\s*([^\n\r]+)/i);
    const outlineMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Beat Outline|Action):\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*(?:Author's Notes|Author Notes|Goal\/Hook|Beat Instructions|Instructions|Author's Original Notes):\*\*)|$)/i);
    const notesMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Author's Notes|Author Notes|Goal\/Hook):\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*(?:Beat Instructions|Instructions|Author's Original Notes):\*\*)|$)/i);
    const instrMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Beat Instructions|Instructions):\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*Author's Original Notes:\*\*)|$)/i);
    const origNotesMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*Author's Original Notes:\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*(?:Characters|Setting|Location|Beat Outline|Action|Author's Notes|Author Notes|Goal\/Hook|Beat Instructions|Instructions):\*\*)|$)/i);

    const setting = settingMatch ? settingMatch[1].trim() : '';
    const outline = outlineMatch ? outlineMatch[1].trim() : '';
    const authorNotes = notesMatch ? notesMatch[1].trim() : '';
    const instructions = instrMatch ? instrMatch[1].trim() : '';
    const authorOriginalNotes = origNotesMatch ? origNotesMatch[1].trim() : '';

    // Support Unicode character names, contractions, and optional list numbering without cross-line leakage
    const dialogueRegex = /^(?:\[)?([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})[ \t]+to[ \t]+([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})(?:[ \t]*\(([^)\n]+)\))?(?:\])?:[ \t]*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/iu;
    const bracketMidRegex = /\[([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})[ \t]+to[ \t]+([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})(?:[ \t]*\(([^)\n]+)\))?\]:[ \t]*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/giu;
    const dialogueTags = [];
    for (const rawLine of outline.split(/\r?\n/)) {
      const cleanedLine = stripInlineTagSyntax(rawLine.trim().replace(/^(?:\d+\.\s+|[-*]\s+)/, ''));
      if (!cleanedLine) continue;
      const lineMatch = cleanedLine.match(dialogueRegex);
      if (lineMatch) {
        const line = (lineMatch[4] ?? lineMatch[5] ?? lineMatch[6] ?? '').trim();
        dialogueTags.push({
          speaker: lineMatch[1].trim(),
          listener: lineMatch[2].trim(),
          delivery: (lineMatch[3] || '').trim(),
          line,
          fullTag: lineMatch[0]
        });
        continue;
      }
      let bMatch;
      bracketMidRegex.lastIndex = 0;
      while ((bMatch = bracketMidRegex.exec(cleanedLine)) !== null) {
        const line = (bMatch[4] ?? bMatch[5] ?? bMatch[6] ?? '').trim();
        dialogueTags.push({
          speaker: bMatch[1].trim(),
          listener: bMatch[2].trim(),
          delivery: (bMatch[3] || '').trim(),
          line,
          fullTag: bMatch[0]
        });
      }
    }

    const stepsRegex = /^\s*(\d+)\.\s+(.+)$/gm;
    const outlineSteps = [];
    let sMatch;
    while ((sMatch = stepsRegex.exec(outline)) !== null) {
      outlineSteps.push({
        stepNum: parseInt(sMatch[1], 10),
        text: sMatch[2].trim()
      });
    }

    const rawCharacters = charsMatch ? charsMatch[1].trim() : '';
    const charTags = extractInlineTags(rawCharacters, { includeStandaloneLines: false })
      .map((t) => (t.kind === 'entity' ? t.target : (t.heading || '')))
      .filter(Boolean);
    const locTags = extractInlineTags(setting, { includeStandaloneLines: false })
      .map((t) => (t.kind === 'entity' ? t.target : (t.heading || '')))
      .filter(Boolean);
    const linkedCharacters = Array.from(new Set([
      ...charTags,
      ...extractLegacyWikiLinks(rawCharacters).map((l) => l.target)
    ]));
    const linkedLocations = Array.from(new Set([
      ...locTags,
      ...extractLegacyWikiLinks(setting).map((l) => l.target)
    ]));

    beats.push({
      num: indices[i].beatNum,
      title: indices[i].title,
      planningCreativity: 'balanced',
      characters: stripInlineTagSyntax(rawCharacters),
      rawCharacters,
      linkedCharacters,
      location: stripInlineTagSyntax(setting),
      setting: stripInlineTagSyntax(setting),
      rawSetting: setting,
      linkedLocations,
      action: outline,
      beatOutline: outline,
      outlineSteps: outlineSteps.length > 0 ? outlineSteps : null,
      goalHook: authorNotes,
      authorNotes,
      authorOriginalNotes,
      instructions,
      dialogueTags,
      rawBlock: fullBlock
    });
  }

  return beats;
}

export function parseBeatClarifications(planContent = '', beatNum) {
  if (!planContent) return '';
  const clarifySectionMatch = planContent.match(/##\s+(?:Author\s+Clarifications[^\n]*|Clarifications[^\n]*)([\s\S]*)/i);
  if (!clarifySectionMatch) return '';
  const sectionBody = clarifySectionMatch[1];

  const beatRegex = new RegExp(`###?\\s*Beat\\s*${beatNum}[:\\s][^\\n]*([\\s\\S]*?)(?=(?:###?\\s*Beat\\s*\\d+)|$)`, 'i');
  const beatMatch = sectionBody.match(beatRegex);
  if (!beatMatch) return '';
  return beatMatch[1].trim();
}

export function parseChapterBeats(rawContent = '') {
  if (!rawContent || !rawContent.trim()) {
    return { header: '# Chapter Manuscript', beatsMap: new Map() };
  }

  const beatMarkerRegex = /<!--\s*BEAT\s+(\d+)\s*-->/gi;
  const matches = [...rawContent.matchAll(beatMarkerRegex)];

  if (matches.length === 0) {
    return { header: rawContent.trim(), beatsMap: new Map() };
  }

  const header = rawContent.slice(0, matches[0].index).trim();
  const beatsMap = new Map();

  for (let i = 0; i < matches.length; i++) {
    const num = parseInt(matches[i][1], 10);
    const startIdx = matches[i].index + matches[i][0].length;
    const endIdx = (i < matches.length - 1) ? matches[i + 1].index : rawContent.length;
    const prose = rawContent.slice(startIdx, endIdx).trim();
    if (beatsMap.has(num)) {
      const existing = beatsMap.get(num);
      console.warn(`[planParser] Duplicate <!-- BEAT ${num} --> marker detected; concatenating content to avoid silent loss.`);
      beatsMap.set(num, existing ? `${existing}\n\n${prose}` : prose);
    } else {
      beatsMap.set(num, prose);
    }
  }

  return { header, beatsMap };
}

export function serializeChapterBeats(header = '# Chapter Manuscript', beatsMap = new Map()) {
  const sortedNums = Array.from(beatsMap.keys()).sort((a, b) => a - b);
  const beatBlocks = sortedNums.map((num) => {
    return `<!-- BEAT ${num} -->\n${beatsMap.get(num).trim()}`;
  });

  const cleanHeader = (header || '# Chapter Manuscript').trim();
  if (beatBlocks.length === 0) {
    return cleanHeader ? `${cleanHeader}\n` : '';
  }

  return cleanHeader
    ? `${cleanHeader}\n\n${beatBlocks.join('\n\n')}\n`
    : `${beatBlocks.join('\n\n')}\n`;
}

export function updateBeatInPlan(planContent = '', targetBeatNum, newBeatBlock = '') {
  if (!planContent || !planContent.trim()) {
    return `# Chapter Plan\n\n## Beats\n\n${newBeatBlock.trim()}\n`;
  }

  // Isolate any trailing ## Author Clarifications / ## Clarifications postscript so
  // ### Beat N headers inside clarifications never collide with real beats in ## Beats.
  const clarifyIdx = planContent.search(/\n##\s+(?:Author\s+Clarifications|Clarifications)\b/i);
  const beatsRegion = clarifyIdx !== -1 ? planContent.slice(0, clarifyIdx) : planContent;
  const clarifyPostscript = clarifyIdx !== -1 ? planContent.slice(clarifyIdx).trim() : '';

  const beatRegex = /^#{2,3}\s*Beat\s+(\d+)(?:\s*[:\-–—]|$)/gim;
  const matches = [...beatsRegion.matchAll(beatRegex)];

  if (matches.length === 0) {
    const base = beatsRegion.includes('## Beats')
      ? `${beatsRegion.trim()}\n\n${newBeatBlock.trim()}`
      : `${beatsRegion.trim()}\n\n## Beats\n\n${newBeatBlock.trim()}`;
    return clarifyPostscript ? `${base}\n\n${clarifyPostscript}\n` : `${base}\n`;
  }

  const preamble = beatsRegion.slice(0, matches[0].index).trimEnd();
  const lastBeatStartIndex = matches[matches.length - 1].index;
  const afterLastBeat = beatsRegion.slice(lastBeatStartIndex);

  let innerPostscript = '';
  const postSectionMatch = afterLastBeat.match(/\n(##\s+(?!Beat\s+\d+)[^\n]+[\s\S]*)$/);
  let lastBeatEndIndex = beatsRegion.length;
  if (postSectionMatch) {
    innerPostscript = postSectionMatch[1].trim();
    lastBeatEndIndex = lastBeatStartIndex + postSectionMatch.index;
  }

  const beats = [];
  for (let i = 0; i < matches.length; i++) {
    const num = parseInt(matches[i][1], 10);
    const startIdx = matches[i].index;
    const endIdx = i < matches.length - 1 ? matches[i + 1].index : lastBeatEndIndex;
    const rawBlock = beatsRegion.slice(startIdx, endIdx).trim();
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
  const postParts = [innerPostscript, clarifyPostscript].filter(Boolean);
  return postParts.length > 0
    ? `${preamble}\n\n${beatsText}\n\n${postParts.join('\n\n')}\n`
    : `${preamble}\n\n${beatsText}\n`;
}

function parseOptionLine(rawLine = '') {
  const cleaned = String(rawLine || '')
    .trim()
    .replace(/^[-*]\s*/, '')
    .replace(/^\*{0,2}Option(?:\s+\d+)?(?:\s*\(Recommended\))?\s*:\*{0,2}\s*/i, (m) => (
      /\(recommended\)/i.test(m) ? '(Recommended) ' : ''
    ))
    .replace(/^\d+[.)]\s*/, '')
    .trim();
  if (!cleaned) return null;
  const recommended = /\(\s*recommended\s*\)/i.test(cleaned);
  const label = cleaned
    .replace(/\*{0,2}\(\s*recommended\s*\)\*{0,2}\s*:?\s*/ig, '')
    .replace(/^\*{1,2}|\*{1,2}$/g, '')
    .replace(/^[-–—:]\s*/, '')
    .trim();
  if (!label) return null;
  return { label, recommended };
}

function normalizeParsedOptions(rawOptions = []) {
  const out = [];
  const seen = new Set();
  for (const opt of rawOptions) {
    if (!opt || !opt.label) continue;
    const key = opt.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: opt.label, recommended: Boolean(opt.recommended) });
  }
  // Ensure at most one (Recommended) — if any exists, put it first; otherwise keep order
  const recIdx = out.findIndex((o) => o.recommended);
  if (recIdx > 0) {
    const [rec] = out.splice(recIdx, 1);
    out.unshift(rec);
  }
  for (let i = 1; i < out.length; i++) {
    out[i].recommended = false;
  }
  return out.slice(0, 4);
}

export function parseClarificationQuestions(markdown = '') {
  const text = String(markdown || '').trim();
  if (!text) return { header: '', items: [] };

  const beatHeadingRegex = /^###\s*Beat\s+(\d+)\s*(?::|\-|–|—)?\s*(.*)$/gim;
  const matches = [...text.matchAll(beatHeadingRegex)];
  if (matches.length === 0) {
    return { header: text, items: [] };
  }

  const header = text.slice(0, matches[0].index).trim();
  const items = [];

  for (let i = 0; i < matches.length; i++) {
    const beatNum = parseInt(matches[i][1], 10);
    const beatTitle = (matches[i][2] || `Beat ${beatNum}`).trim();
    const blockStart = matches[i].index + matches[i][0].length;
    const blockEnd = i < matches.length - 1 ? matches[i + 1].index : text.length;
    const body = text.slice(blockStart, blockEnd);

    const lines = body.split(/\r?\n/);
    let current = null;
    let inAnswer = false;
    let inOptions = false;

    const flushCurrent = () => {
      if (current && current.question) {
        current.answer = current.answer.trim();
        current.options = normalizeParsedOptions(current.options || []);
        items.push(current);
      }
      current = null;
      inAnswer = false;
      inOptions = false;
    };

    for (const line of lines) {
      const qMatch = line.match(/^\s*[-*]?\s*\*{0,2}(Q\d+)\s*:\*{0,2}\s*(.+)$/i);
      if (qMatch) {
        flushCurrent();
        current = {
          id: `b${beatNum}-${qMatch[1].trim().toLowerCase()}`,
          beatNum,
          beatTitle,
          qLabel: qMatch[1].trim(),
          question: qMatch[2].replace(/^\*{1,2}|\*{1,2}$/g, '').trim(),
          options: [],
          answer: ''
        };
        continue;
      }

      if (!current) continue;

      if (/^\s*[-*]?\s*\*{0,2}Options\s*:\*{0,2}\s*$/i.test(line)) {
        inOptions = true;
        inAnswer = false;
        continue;
      }

      const inlineOptMatch = line.match(/^\s*[-*]\s*\*{0,2}Option(?:\s+\d+)?(?:\s*\(Recommended\))?\s*:\*{0,2}\s*(.+)$/i);
      if (inlineOptMatch) {
        inOptions = true;
        inAnswer = false;
        const parsedOpt = parseOptionLine(line);
        if (parsedOpt) current.options.push(parsedOpt);
        continue;
      }

      const ansMatch = line.match(/^\s*\*{0,2}Answer\s*:\*{0,2}\s*(.*)$/i);
      if (ansMatch) {
        inAnswer = true;
        inOptions = false;
        const ansPart = ansMatch[1].replace(/^\*{1,2}/, '').trim();
        if (ansPart) {
          current.answer = current.answer ? `${current.answer}\n${ansPart}` : ansPart;
        }
        continue;
      }

      if (inOptions && /^\s*(?:[-*]|\d+[.)])\s+/.test(line)) {
        const parsedOpt = parseOptionLine(line);
        if (parsedOpt) current.options.push(parsedOpt);
        continue;
      }

      if (inAnswer && line.trim()) {
        current.answer = current.answer ? `${current.answer}\n${line.trim()}` : line.trim();
      }
    }
    flushCurrent();
  }

  return { header, items };
}

export function serializeClarificationQuestions(items = [], headerTitle = '') {
  if (!Array.isArray(items) || items.length === 0) return '';
  const byBeat = new Map();
  for (const item of items) {
    if (!item || !item.beatNum) continue;
    if (!byBeat.has(item.beatNum)) {
      byBeat.set(item.beatNum, {
        beatNum: item.beatNum,
        beatTitle: item.beatTitle || `Beat ${item.beatNum}`,
        questions: []
      });
    }
    byBeat.get(item.beatNum).questions.push(item);
  }

  const sortedBeats = Array.from(byBeat.values()).sort((a, b) => a.beatNum - b.beatNum);
  const sections = sortedBeats.map((b) => {
    const qLines = b.questions.map((q) => {
      const ans = String(q.answer || '').trim();
      return `- **${q.qLabel}:** ${q.question}\n  **Answer:** ${ans}`;
    });
    return `### Beat ${b.beatNum}: ${b.beatTitle}\n${qLines.join('\n')}`;
  });

  const titleLine = headerTitle ? `${headerTitle.trim()}\n\n` : '';
  return `${titleLine}${sections.join('\n\n')}\n`;
}

/**
 * Parses Story Bible /init clarification markdown emitted by GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT:
 * ### Question 1: [Short Title]
 * **Question:** [Text]
 * **Options:**
 * - (Recommended) [...]
 * **Author Answer:** [Optional answer]
 */
export function parseInitClarificationQuestions(markdown = '') {
  const text = String(markdown || '').trim();
  if (!text) return { header: '', items: [] };

  const qHeadingRegex = /^###\s*Question\s+(\d+)\s*(?::|\-|–|—)?\s*(.*)$/gim;
  const matches = [...text.matchAll(qHeadingRegex)];
  if (matches.length === 0) {
    return { header: text, items: [] };
  }

  const header = text.slice(0, matches[0].index).trim();
  const items = [];

  for (let i = 0; i < matches.length; i++) {
    const qNum = parseInt(matches[i][1], 10);
    const title = (matches[i][2] || `Question ${qNum}`).trim();
    const blockStart = matches[i].index + matches[i][0].length;
    const blockEnd = i < matches.length - 1 ? matches[i + 1].index : text.length;
    const body = text.slice(blockStart, blockEnd).trim();

    let question = '';
    let answer = '';
    const options = [];
    const lines = body.split(/\r?\n/);
    let mode = 'none';

    for (const line of lines) {
      const qMatch = line.match(/^\s*\*{0,2}Question\s*:\*{0,2}\s*(.*)$/i);
      if (qMatch) {
        mode = 'question';
        const rest = qMatch[1].replace(/^\*{1,2}/, '').trim();
        if (rest) question = question ? `${question}\n${rest}` : rest;
        continue;
      }
      if (/^\s*\*{0,2}Options\s*:\*{0,2}\s*$/i.test(line)) {
        mode = 'options';
        continue;
      }
      const aMatch = line.match(/^\s*\*{0,2}(?:Author\s+)?Answer\s*:\*{0,2}\s*(.*)$/i);
      if (aMatch) {
        mode = 'answer';
        const rest = aMatch[1].replace(/^\*{1,2}/, '').trim();
        if (rest) answer = answer ? `${answer}\n${rest}` : rest;
        continue;
      }
      if (line.trim()) {
        if (mode === 'options' && /^\s*(?:[-*]|\d+[.)])\s+/.test(line)) {
          const parsedOpt = parseOptionLine(line);
          if (parsedOpt) options.push(parsedOpt);
        } else if (mode === 'answer') {
          answer = answer ? `${answer}\n${line.trim()}` : line.trim();
        } else if (mode === 'question' || mode === 'none') {
          question = question ? `${question}\n${line.trim()}` : line.trim();
        }
      }
    }

    if (question) {
      items.push({
        id: `init-q${qNum}`,
        index: i,
        qNum,
        qLabel: `Q${qNum}`,
        title,
        question: question.trim(),
        options: normalizeParsedOptions(options),
        answer: answer.trim()
      });
    }
  }

  return { header, items };
}

export function serializeInitClarificationQuestions(items = [], headerTitle = '') {
  if (!Array.isArray(items) || items.length === 0) return '';
  const sections = items.map((item, idx) => {
    const qNum = item.qNum || idx + 1;
    const title = (item.title || `Question ${qNum}`).trim();
    const qText = String(item.question || '').trim();
    const aText = String(item.answer || '').trim();
    return `### Question ${qNum}: ${title}\n**Question:** ${qText}\n**Author Answer:** ${aText}`;
  });
  const titleLine = headerTitle ? `${headerTitle.trim()}\n\n` : '';
  return `${titleLine}${sections.join('\n\n')}\n`;
}
