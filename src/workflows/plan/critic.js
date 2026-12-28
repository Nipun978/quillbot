import fs from 'node:fs/promises';
import path from 'node:path';
import { PLAN_CRITIC_SYSTEM_PROMPT } from '../../llm/prompts.js';
import { parseBeatsFromPlan, stripCreativityComments } from '../../parsers/planParser.js';

const COMMON_NON_NAMES = new Set([
  'The', 'And', 'But', 'For', 'Nor', 'Yet', 'When', 'Where', 'While', 'What', 'Who',
  'Why', 'How', 'Then', 'Than', 'This', 'That', 'These', 'Those', 'There', 'Here',
  'She', 'Her', 'Him', 'His', 'They', 'Them', 'Their', 'Our', 'You', 'Your', 'Yes',
  'No', 'Not', 'Now', 'Just', 'Still', 'After', 'Before', 'Under', 'Over', 'Into',
  'From', 'With', 'Without', 'About', 'Against', 'Between', 'Through', 'During',
  'Beat', 'Chapter', 'Scene', 'Non', 'Silent', 'Author', 'Setting', 'Characters',
  'Outline', 'Notes', 'Instructions', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
  'Friday', 'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'May',
  'June', 'July', 'August', 'September', 'October', 'November', 'December',
  'North', 'South', 'East', 'West', 'Dawn', 'Dusk', 'Night', 'Morning', 'Evening',
  'Afternoon', 'Noon', 'Midnight', 'Voice', 'Someone', 'Nobody', 'Everyone', 'Speaker',
  'Listener', 'Mother', 'Father', 'Brother', 'Sister', 'Captain', 'Warden', 'Lord', 'Lady'
]);

function normalizeQuote(str = '') {
  return String(str || '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractQuotedLines(text = '') {
  const quotes = [];
  const regex = /"([^"\n]{2,})"|“([^”\n]{2,})”/g;
  let m;
  while ((m = regex.exec(String(text || ''))) !== null) {
    const q = (m[1] ?? m[2] ?? '').trim();
    if (q) quotes.push(q);
  }
  return quotes;
}

export async function loadKnownStoryBibleCharacterNames(cwd) {
  const names = new Set();
  try {
    const raw = await fs.readFile(path.join(cwd, 'story-bible', 'characters.md'), 'utf8');
    const headingRegex = /^#{2,3}\s+(.+?)\s*$/gm;
    let m;
    while ((m = headingRegex.exec(raw)) !== null) {
      const cleaned = m[1].replace(/\s*\(.*?\)\s*/g, '').replace(/\*/g, '').trim();
      if (!cleaned) continue;
      if (/^(characters|notes|overview|summary|minor|major|supporting)/i.test(cleaned)) continue;
      names.add(cleaned.toLowerCase());
      for (const tok of cleaned.split(/\s+/)) {
        if (tok.length >= 2) names.add(tok.toLowerCase());
      }
    }
  } catch {}
  return names;
}

function extractKnownNamesFromText(text = '') {
  const names = new Set();
  const str = String(text || '');
  const matches = str.match(/\b[\p{L}][\p{L}'-]{2,}\b/gu) || [];
  for (const w of matches) {
    names.add(w.toLowerCase());
  }
  return names;
}

function normalizeTagPair(text = '') {
  const m = String(text || '').match(/([\p{L}][\p{L}\s'.-]{0,30}?)\s+to\s+([\p{L}][\p{L}\s'.-]{0,30}?)(?:\s*\(|:)/iu);
  if (!m) return '';
  return `${m[1].trim().toLowerCase()}->${m[2].trim().toLowerCase()}`;
}

function isSelfIdenticalSpeakerFix(issue = {}) {
  if (!issue || (issue.type !== 'speaker_mismatch' && issue.category !== 'speaker_aligned')) {
    return false;
  }
  const qPair = normalizeTagPair(issue.quote);
  const fPair = normalizeTagPair(issue.fixSuggestion);
  return Boolean(qPair && fPair && qPair === fPair);
}

/**
 * Deterministic 0-token Plan Critic checks run before beat plan review.
 */
export function runDeterministicPlanChecks({
  beatPlanMarkdown = '',
  authorOriginalNotes = '',
  authorGuidance = '',
  knownCharacterNames = new Set(),
  priorBeatsText = ''
}) {
  const cleanPlan = stripCreativityComments(beatPlanMarkdown);
  const parsedBeats = parseBeatsFromPlan(cleanPlan);
  const beat = parsedBeats[0] || {
    characters: '',
    setting: '',
    beatOutline: cleanPlan,
    authorNotes: '',
    instructions: ''
  };

  const issues = [];
  const checklist = {
    quotesPreserved: true,
    dialogueTagged: true,
    noInventions: true,
    speakerAligned: true
  };

  // 1. Check required schema fields
  const outline = String(beat.beatOutline || '').trim();
  if (!outline) {
    checklist.dialogueTagged = false;
    issues.push({
      type: 'schema_missing',
      category: 'dialogue_tagged',
      description: 'Beat plan is missing a **Beat Outline:** section with numbered chronological steps.',
      quote: cleanPlan.slice(0, 80),
      fixSuggestion: 'Add a numbered **Beat Outline:** section describing every moment in sequence.'
    });
  }

  // 2. Every quoted line from Author's Original Notes appears verbatim in Beat Outline
  const sourceNotes = `${authorOriginalNotes || ''}`;
  const requiredQuotes = extractQuotedLines(sourceNotes);
  const normOutline = normalizeQuote(outline);
  for (const reqQuote of requiredQuotes) {
    const normReq = normalizeQuote(reqQuote);
    if (normReq.length < 3) continue;
    if (!normOutline.includes(normReq)) {
      checklist.quotesPreserved = false;
      issues.push({
        type: 'quote_missing',
        category: 'quotes_preserved',
        description: `Verbatim quoted line from Author's Original Notes is missing or altered in Beat Outline: "${reqQuote}".`,
        quote: reqQuote,
        fixSuggestion: `Include "${reqQuote}" verbatim inside a properly tagged line in **Beat Outline:**.`
      });
    }
  }

  // 3. Every spoken dialogue line in Beat Outline matches `Speaker to Listener (cue): "..."` format
  const taggedDialogueRegex = /^(?:\d+\.\s+|[-*]\s+)?(?:\[)?[\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4}[ \t]+to[ \t]+[\p{L}][\p{L}\p{N}_'.-]*(?:[ \t]+[\p{L}\p{N}_'.-]+){0,4}(?:[ \t]*\([^)\n]+\))?(?:\])?:[ \t]*["“']/iu;
  const silentRegex = /^(?:\d+\.\s+|[-*]\s+)?(?:\[)?Non-verbal\s*\/\s*silent interaction\b/iu;

  for (const rawLine of outline.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const hasQuote = /"[^"\n]+"|“[^”\n]+”/.test(trimmed);
    if (!hasQuote) continue;
    if (silentRegex.test(trimmed)) continue;
    if (!taggedDialogueRegex.test(trimmed)) {
      checklist.dialogueTagged = false;
      issues.push({
        type: 'dialogue_tag_format',
        category: 'dialogue_tagged',
        description: 'Spoken dialogue line is missing inline `Speaker to Listener (cue): "..."` attribution.',
        quote: trimmed.slice(0, 120),
        fixSuggestion: 'Format as: Speaker to Listener (delivery cue): "Verbatim line"'
      });
    }
  }

  // 4. Flag unknown capitalized character names declared in **Characters:** or dialogue Speaker/Listener
  const allowedNames = new Set(knownCharacterNames);
  for (const extra of extractKnownNamesFromText(`${authorOriginalNotes}\n${authorGuidance}\n${priorBeatsText}`)) {
    allowedNames.add(extra);
  }

  if (allowedNames.size > 0) {
    const declaredCandidates = [];
    if (beat.characters) {
      for (const entry of beat.characters.split(/[,;&]+/)) {
        const cleaned = entry.replace(/\([^)]*\)/g, '').trim();
        if (cleaned) declaredCandidates.push(cleaned);
      }
    }
    if (Array.isArray(beat.dialogueTags)) {
      for (const tag of beat.dialogueTags) {
        if (tag.speaker) declaredCandidates.push(tag.speaker);
        if (tag.listener) declaredCandidates.push(tag.listener);
      }
    }

    const flaggedUnknown = new Set();
    for (const candidate of declaredCandidates) {
      const tokens = candidate.match(/\b[A-Z][a-zA-Z'-]{1,}\b/g) || [];
      for (const tok of tokens) {
        if (COMMON_NON_NAMES.has(tok)) continue;
        const lower = tok.toLowerCase();
        if (!allowedNames.has(lower) && !flaggedUnknown.has(lower)) {
          flaggedUnknown.add(lower);
          checklist.noInventions = false;
          issues.push({
            type: 'potential_invention',
            category: 'no_inventions',
            description: `Character "${tok}" is not listed in story-bible/characters.md, prior beats, or your input.`,
            quote: candidate,
            fixSuggestion: `Remove "${tok}" if invented, or confirm/add "${tok}" in story-bible/characters.md first.`
          });
        }
      }
    }
  }

  const passed = Object.values(checklist).every(Boolean) && issues.length === 0;
  const severity = issues.some((i) => i.type === 'quote_missing' || i.type === 'potential_invention')
    ? 'major'
    : issues.length > 0
      ? 'minor'
      : 'none';

  return { passed, checklist, severity, issues };
}

/**
 * Runs Plan Critic: deterministic 0-token checks first, then optional lightweight 20B LLM audit.
 */
export async function runPlanCritic({
  beatPlanMarkdown = '',
  authorOriginalNotes = '',
  authorGuidance = '',
  chapterSummary = '',
  priorBeatsText = '',
  tier1Chunks = [],
  cwd = process.cwd(),
  groqClient = null,
  config = {},
  signal = null,
  sessionId = 'plan_critic'
}) {
  const knownCharacterNames = await loadKnownStoryBibleCharacterNames(cwd);
  const det = runDeterministicPlanChecks({
    beatPlanMarkdown,
    authorOriginalNotes,
    authorGuidance,
    knownCharacterNames,
    priorBeatsText
  });

  const checklist = { ...det.checklist };
  const issues = [...det.issues];
  let skipped = false;
  let skipReason = '';

  const llmEnabled = config?.generation?.enablePlanCritic !== false;
  if (llmEnabled && groqClient && typeof groqClient.jsonCompletion === 'function') {
    const bibleBlock = tier1Chunks.length > 0
      ? tier1Chunks.map((c) => `[${c.source_path}] ${String(c.text || '').slice(0, 400)}`).join('\n\n')
      : '(No Story Bible chunks retrieved)';

    const userPrompt = `STORY BIBLE CANON:\n${bibleBlock}

${chapterSummary ? `CHAPTER SUMMARY:\n${chapterSummary}\n\n` : ''}${priorBeatsText ? `PRIOR BEATS:\n${priorBeatsText.slice(0, 800)}\n\n` : ''}AUTHOR INPUT & GUIDANCE (Authoritative — props, events, and names written here are NOT inventions even if lowercase):\n${authorGuidance || '(None)'}

AUTHOR'S ORIGINAL NOTES:\n${authorOriginalNotes || '(None)'}

BEAT PLAN DRAFT TO AUDIT:\n${stripCreativityComments(beatPlanMarkdown)}

Audit speaker/listener alignment, zero-invention fidelity, and completeness. Do NOT flag items already mentioned in AUTHOR INPUT & GUIDANCE. Return raw JSON only.`;

    try {
      const llmRes = await groqClient.jsonCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: PLAN_CRITIC_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.1,
        maxTokens: 1024,
        reasoningEffort: 'low',
        signal,
        sessionId,
        workflow: 'PLAN_CRITIC'
      });

      const llmIssues = Array.isArray(llmRes?.issues) ? llmRes.issues : [];
      for (const li of llmIssues) {
        if (!li || !li.description) continue;
        if (isSelfIdenticalSpeakerFix(li)) continue;
        // Avoid duplicates with deterministic checks
        const dup = issues.some((ex) => ex.description.toLowerCase() === String(li.description).toLowerCase());
        if (!dup) {
          issues.push({
            type: li.type || 'speaker_mismatch',
            category: li.category || 'speaker_aligned',
            description: String(li.description).trim(),
            quote: li.quote ? String(li.quote).trim() : '',
            fixSuggestion: li.fixSuggestion ? String(li.fixSuggestion).trim() : ''
          });
        }
      }
      if (llmRes?.checklist && typeof llmRes.checklist === 'object') {
        if (llmRes.checklist.quotesPreserved === false) checklist.quotesPreserved = false;
        if (llmRes.checklist.dialogueTagged === false) checklist.dialogueTagged = false;
        if (llmRes.checklist.noInventions === false) checklist.noInventions = false;
        if (llmRes.checklist.speakerAligned === false) checklist.speakerAligned = false;
      }
      if (llmIssues.some((i) => i.category === 'speaker_aligned' || i.type === 'speaker_mismatch')) {
        checklist.speakerAligned = false;
      }
      if (llmIssues.some((i) => i.category === 'no_inventions' || i.type === 'potential_invention')) {
        checklist.noInventions = false;
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      skipped = true;
      skipReason = err?.message || 'Plan Critic LLM check unavailable';
    }
  }

  const allOk = Object.values(checklist).every(Boolean);
  const passed = allOk && issues.length === 0;
  const severity = passed
    ? 'none'
    : issues.some((i) => i.type === 'quote_missing' || i.type === 'speaker_mismatch' || i.type === 'potential_invention')
      ? 'major'
      : 'minor';

  return {
    passed,
    checklist,
    severity,
    issues,
    skipped,
    skipReason,
    kind: 'plan'
  };
}
