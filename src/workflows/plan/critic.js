import fs from 'node:fs/promises';
import path from 'node:path';
import { PLAN_CRITIC_SYSTEM_PROMPT } from '../../llm/prompts.js';
import { parseBeatsFromPlan, stripCreativityComments } from '../../parsers/planParser.js';
import { parseBibleEntries } from '../../parsers/bibleParser.js';
import { parseLegacyOkfMetaLine, stripInlineTagSyntax } from '../../parsers/tagParser.js';
import { loadIgnoredEntities, isEntityIgnored, normalizeEntityKey } from '../../config/ignoredEntitiesManager.js';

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
    const entries = parseBibleEntries(raw);
    for (const entry of entries) {
      const cleaned = entry.name.replace(/\s*\(.*?\)\s*/g, '').replace(/\*/g, '').trim();
      if (!cleaned) continue;
      if (/^(characters|notes|overview|summary|minor|major|supporting)/i.test(cleaned)) continue;
      names.add(cleaned.toLowerCase());
      names.add(entry.name.toLowerCase().trim());
      for (const tok of cleaned.split(/\s+/)) {
        if (tok.length >= 2) names.add(tok.toLowerCase());
      }
      const meta = parseLegacyOkfMetaLine(entry.rawBlock);
      if (meta.id) names.add(meta.id.toLowerCase());
      for (const alias of meta.aliases || []) {
        const aLower = alias.toLowerCase().trim();
        if (aLower) {
          names.add(aLower);
          for (const tok of aLower.split(/\s+/)) {
            if (tok.length >= 3) names.add(tok);
          }
        }
      }
      const parenMatch = entry.name.match(/\(([^)]+)\)/);
      if (parenMatch) {
        const pLower = parenMatch[1].toLowerCase().trim();
        if (pLower) names.add(pLower);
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
    const unwrappedLine = stripInlineTagSyntax(trimmed);
    if (!taggedDialogueRegex.test(unwrappedLine)) {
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
const TIME_OF_DAY_PHRASES = /^(?:early\s+|late\s+|mid[- ]?)?(?:before\s+|after\s+|at\s+|near\s+|during\s+)?(?:dawn|sunrise|morning|noon|midday|afternoon|dusk|sunset|evening|night|midnight|twilight|winter|summer|spring|autumn|fall|day\s+\d+|the\s+next\s+(?:day|morning|night)|same\s+(?:day|evening|night)|present\s+day|flashback|unspecified|unknown|none|n\/a)$/i;

export async function loadKnownStoryBibleLocationNames(cwd) {
  const names = new Set();
  try {
    const raw = await fs.readFile(path.join(cwd, 'story-bible', 'locations.md'), 'utf8');
    const entries = parseBibleEntries(raw);
    for (const entry of entries) {
      const cleaned = entry.name.replace(/\s*\(.*?\)\s*/g, '').replace(/\*/g, '').trim();
      if (!cleaned) continue;
      if (/^(locations|notes|overview|summary|minor|major|settings|places)/i.test(cleaned)) continue;
      names.add(cleaned.toLowerCase());
      names.add(entry.name.toLowerCase().trim());
      const normKey = normalizeEntityKey(cleaned);
      if (normKey) names.add(normKey);
      const meta = parseLegacyOkfMetaLine(entry.rawBlock);
      if (meta.id) names.add(meta.id.toLowerCase());
      for (const alias of meta.aliases || []) {
        const aLower = alias.toLowerCase().trim();
        if (aLower) {
          names.add(aLower);
          const aKey = normalizeEntityKey(alias);
          if (aKey) names.add(aKey);
        }
      }
    }
  } catch {}
  return names;
}

function isNameKnownInSet(rawName = '', knownSet = new Set(), { allowPartialToken = false } = {}) {
  const norm = normalizeEntityKey(rawName);
  if (!norm) return true;
  if (knownSet.has(norm) || knownSet.has(rawName.toLowerCase().trim())) return true;
  if (allowPartialToken) {
    const tokens = norm.split(/\s+/).filter((t) => t.length >= 3);
    if (tokens.length > 0 && tokens.some((t) => knownSet.has(t))) return true;
  } else {
    // For locations: check if any known full location name appears as a phrase inside setting string
    for (const known of knownSet) {
      if (known.length >= 4 && norm.includes(known)) return true;
    }
  }
  return false;
}

/**
 * Filters a list of missing entities against live Story Bible names and ignored-entities.json
 * without calling any LLM or regenerating the beat plan.
 */
export function filterResolvedMissingEntities(
  missingEntities = [],
  { knownCharacterNames = new Set(), knownLocationNames = new Set(), ignoredEntities = null } = {}
) {
  if (!Array.isArray(missingEntities) || missingEntities.length === 0) return [];
  return missingEntities.filter((ent) => {
    if (!ent || !ent.name) return false;
    const kind = ent.kind === 'locations' ? 'locations' : 'characters';
    if (isEntityIgnored(ignoredEntities, kind, ent.name)) return false;
    if (kind === 'characters') {
      return !isNameKnownInSet(ent.name, knownCharacterNames, { allowPartialToken: true });
    }
    return !isNameKnownInSet(ent.name, knownLocationNames, { allowPartialToken: false });
  });
}

/**
 * Deterministic 0-token detection of ALL characters and locations mentioned in a beat plan
 * that are not yet present in story-bible/characters.md or story-bible/locations.md
 * (flags BOTH author-typed and AI-introduced names, excluding .quillbot/ignored-entities.json).
 */
export function detectMissingBibleEntities({
  beatPlanMarkdown = '',
  knownCharacterNames = new Set(),
  knownLocationNames = new Set(),
  ignoredEntities = null,
  llmMissingEntities = []
} = {}) {
  const cleanPlan = stripCreativityComments(beatPlanMarkdown);
  const parsedBeats = parseBeatsFromPlan(cleanPlan);
  const beat = parsedBeats[0] || {
    characters: '',
    setting: '',
    beatOutline: cleanPlan,
    dialogueTags: []
  };

  const results = [];
  const seen = new Set();
  const pushEntity = (kind, rawName, source, context = '', suggestedRole = '') => {
    const unwrapped = stripInlineTagSyntax(rawName);
    const clean = String(unwrapped || '')
      .replace(/^\s*(?:the|a|an)\s+/i, (m) => (kind === 'locations' ? '' : m))
      .replace(/\s*\([^)]*\)\s*/g, '')
      .replace(/^["'“”‘’]+|["'“”‘’.,:;!?]+$/g, '')
      .trim();
    if (!clean || clean.length < 2) return;
    if (COMMON_NON_NAMES.has(clean)) return;
    if (/^(unspecified|unknown|none|n\/a|specified in story bible|as specified|silent|non-verbal)/i.test(clean)) return;
    if (kind === 'locations' && TIME_OF_DAY_PHRASES.test(clean)) return;
    const key = `${kind}:${normalizeEntityKey(clean)}`;
    if (!key || key === `${kind}:` || seen.has(key)) return;
    if (isEntityIgnored(ignoredEntities, kind, clean)) return;

    const known = kind === 'characters'
      ? isNameKnownInSet(clean, knownCharacterNames, { allowPartialToken: true })
      : isNameKnownInSet(clean, knownLocationNames, { allowPartialToken: false });
    if (known) return;

    seen.add(key);
    results.push({
      kind,
      name: clean,
      source,
      context: String(context || '').trim().slice(0, 180),
      ...(suggestedRole ? { suggestedRole: String(suggestedRole).trim().slice(0, 100) } : {})
    });
  };

  // 1. Declared Characters field
  if (beat.characters) {
    for (const entry of String(beat.characters).split(/[,;&]+/)) {
      const roleMatch = entry.match(/\(([^)]+)\)/);
      const cleanName = entry.replace(/\([^)]*\)/g, '').trim();
      if (!cleanName) continue;
      if (/[A-Z]/.test(cleanName)) {
        pushEntity('characters', cleanName, 'deterministic', `Characters: ${beat.characters}`, roleMatch ? roleMatch[1] : '');
      }
    }
  }

  // 1b. Explicitly linked [[Entity]] tokens in Characters / Setting fields
  if (Array.isArray(beat.linkedCharacters)) {
    for (const lc of beat.linkedCharacters) {
      pushEntity('characters', lc, 'deterministic', `Characters: ${beat.rawCharacters || beat.characters}`);
    }
  }
  if (Array.isArray(beat.linkedLocations)) {
    for (const ll of beat.linkedLocations) {
      pushEntity('locations', ll, 'deterministic', `Setting: ${beat.rawSetting || beat.setting}`);
    }
  }

  // 2. Dialogue tag speakers & listeners
  if (Array.isArray(beat.dialogueTags)) {
    for (const tag of beat.dialogueTags) {
      if (tag.speaker && /[A-Z]/.test(tag.speaker)) {
        pushEntity('characters', tag.speaker, 'deterministic', tag.fullTag || `${tag.speaker} to ${tag.listener}`);
      }
      if (tag.listener && /[A-Z]/.test(tag.listener)) {
        pushEntity('characters', tag.listener, 'deterministic', tag.fullTag || `${tag.speaker} to ${tag.listener}`);
      }
    }
  }

  // 3. Declared Setting / Location field
  const rawSetting = String(beat.setting || beat.location || '').trim();
  if (rawSetting) {
    const parts = rawSetting.split(/[,;/|]+|\s+[–—-]\s+/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (TIME_OF_DAY_PHRASES.test(part)) continue;
      if (/^(?:before|after|during|at|near|just\s+before|just\s+after)\s+/i.test(part) && !/[A-Z][a-z]+/.test(part.replace(/^(?:before|after|during|at|near)\s+/i, ''))) {
        continue;
      }
      if (/[A-Z]/.test(part)) {
        pushEntity('locations', part, 'deterministic', `Setting: ${rawSetting}`);
      }
    }
  }

  // 4. Merge structured LLM missingEntities (catches mid-outline / lowercase / implicit entities)
  if (Array.isArray(llmMissingEntities)) {
    for (const le of llmMissingEntities) {
      if (!le || !le.name) continue;
      const k = String(le.kind || '').toLowerCase().includes('loc') ? 'locations' : 'characters';
      pushEntity(k, le.name, 'critic', le.context || '', le.suggestedRole || '');
    }
  }

  return results;
}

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
  const knownLocationNames = await loadKnownStoryBibleLocationNames(cwd);
  const ignoredEntities = await loadIgnoredEntities(cwd);
  const det = runDeterministicPlanChecks({
    beatPlanMarkdown,
    authorOriginalNotes,
    authorGuidance,
    knownCharacterNames,
    priorBeatsText
  });

  const checklist = { ...det.checklist };
  const issues = [...det.issues];
  let llmMissingEntities = [];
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

Audit speaker/listener alignment, zero-invention fidelity, and completeness. Do NOT flag items already mentioned in AUTHOR INPUT & GUIDANCE inside "issues" — list ANY character or location missing from Story Bible Canon inside "missingEntities" instead. Return raw JSON only.`;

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

      if (Array.isArray(llmRes?.missingEntities)) {
        llmMissingEntities = llmRes.missingEntities;
      }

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

  const missingEntities = detectMissingBibleEntities({
    beatPlanMarkdown,
    knownCharacterNames,
    knownLocationNames,
    ignoredEntities,
    llmMissingEntities
  });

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
    missingEntities,
    skipped,
    skipReason,
    kind: 'plan'
  };
}
