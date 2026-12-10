export function padChapter(num) {
  return String(num).padStart(2, '0');
}

export function stripCreativityComments(text = '') {
  return String(text || '')
    .replace(/<!--\s*(?:planning|beat)-creativity:[^>]*-->\s*\n?/gi, '')
    .trim();
}

export function parseChapterPlanHeader(planContent = '') {
  if (!planContent) return { title: '', chapterSummary: '', chapterInstructions: '', planningCreativity: '' };
  const creatMatch = planContent.match(/<!--\s*planning-creativity:\s*([a-z\s-]+?)\s*-->/i);
  const cleanContent = stripCreativityComments(planContent);
  const titleMatch = cleanContent.match(/^#\s+(?:Chapter\s+\d+:\s*)?(.*?)$/m);
  const summaryMatch = cleanContent.match(/##\s+Chapter Summary\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  const instrMatch = cleanContent.match(/##\s+Chapter Instructions\s*\n([\s\S]*?)(?=\n##\s+|$)/i);
  return {
    title: titleMatch ? titleMatch[1].trim() : '',
    chapterSummary: summaryMatch ? summaryMatch[1].trim() : '',
    chapterInstructions: instrMatch ? instrMatch[1].trim() : '',
    planningCreativity: creatMatch ? creatMatch[1].toLowerCase().trim() : ''
  };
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
    const beatCreatMatch = fullBlock.match(/<!--\s*beat-creativity:\s*([a-z\s-]+?)\s*-->/i);
    const cleanBlock = stripCreativityComments(fullBlock);

    const charsMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*Characters:\*\*\s*([^\n\r]+)/i);
    const settingMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Setting|Location):\*\*\s*([^\n\r]+)/i);
    const outlineMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Beat Outline|Action):\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*(?:Author's Notes|Author Notes|Goal\/Hook|Beat Instructions|Instructions):\*\*)|$)/i);
    const notesMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Author's Notes|Author Notes|Goal\/Hook):\*\*\s*([\s\S]*?)(?=(?:(?:[-*]\s*)?\*\*(?:Beat Instructions|Instructions):\*\*)|$)/i);
    const instrMatch = cleanBlock.match(/(?:[-*]\s*)?\*\*(?:Beat Instructions|Instructions):\*\*\s*([\s\S]*?)$/i);

    const setting = settingMatch ? settingMatch[1].trim() : '';
    const outline = outlineMatch ? outlineMatch[1].trim() : '';
    const authorNotes = notesMatch ? notesMatch[1].trim() : '';
    const instructions = instrMatch ? instrMatch[1].trim() : '';

    // Support Unicode character names, contractions, and optional list numbering without cross-line leakage
    const dialogueRegex = /^(?:\[)?([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})[ \t]+to[ \t]+([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})(?:[ \t]*\(([^)\n]+)\))?(?:\])?:[ \t]*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/iu;
    const bracketMidRegex = /\[([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})[ \t]+to[ \t]+([\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4})(?:[ \t]*\(([^)\n]+)\))?\]:[ \t]*(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)')/giu;
    const dialogueTags = [];
    for (const rawLine of outline.split(/\r?\n/)) {
      const cleanedLine = rawLine.trim().replace(/^(?:\d+\.\s+|[-*]\s+)/, '');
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

    beats.push({
      num: indices[i].beatNum,
      title: indices[i].title,
      planningCreativity: beatCreatMatch ? beatCreatMatch[1].toLowerCase().trim() : '',
      characters: charsMatch ? charsMatch[1].trim() : '',
      location: setting,
      setting,
      action: outline,
      beatOutline: outline,
      outlineSteps: outlineSteps.length > 0 ? outlineSteps : null,
      goalHook: authorNotes,
      authorNotes,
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
    beatsMap.set(num, prose);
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

  const beatRegex = /^#{2,3}\s*Beat\s+(\d+)(?:\s*[:\-–—]|$)/gim;
  const matches = [...planContent.matchAll(beatRegex)];

  if (matches.length === 0) {
    if (planContent.includes('## Beats')) {
      return `${planContent.trim()}\n\n${newBeatBlock.trim()}\n`;
    }
    return `${planContent.trim()}\n\n## Beats\n\n${newBeatBlock.trim()}\n`;
  }

  const preamble = planContent.slice(0, matches[0].index).trimEnd();
  const lastBeatStartIndex = matches[matches.length - 1].index;
  const afterLastBeat = planContent.slice(lastBeatStartIndex);

  let postscript = '';
  const postSectionMatch = afterLastBeat.match(/\n(##\s+(?!Beat\s+\d+)[^\n]+[\s\S]*)$/);
  let lastBeatEndIndex = planContent.length;
  if (postSectionMatch) {
    postscript = postSectionMatch[1].trim();
    lastBeatEndIndex = lastBeatStartIndex + postSectionMatch.index;
  }

  const beats = [];
  for (let i = 0; i < matches.length; i++) {
    const num = parseInt(matches[i][1], 10);
    const startIdx = matches[i].index;
    const endIdx = i < matches.length - 1 ? matches[i + 1].index : lastBeatEndIndex;
    const rawBlock = planContent.slice(startIdx, endIdx).trim();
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
  return postscript
    ? `${preamble}\n\n${beatsText}\n\n${postscript}\n`
    : `${preamble}\n\n${beatsText}\n`;
}
