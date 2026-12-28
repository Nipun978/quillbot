import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { input, password, select } from '@inquirer/prompts';
import chalk from 'chalk';
import { hasState, saveState, getDefaultState } from './stateManager.js';
import { probeApiKey } from '../llm/quotaManager.js';

dotenv.config();

const CONFIG_DIR = '.quillbot';
const CONFIG_FILE = 'config.json';
const INSTRUCTIONS_FILE = 'instructions.md';

export const REASONING_LEVELS = ['low', 'medium', 'high'];
export const PROSE_VOICE_TIERS = {
  literal: {
    temperature: 0.3,
    label: 'Literal (0.3) — Bare outline fidelity, minimal embellishment'
  },
  natural: {
    temperature: 0.55,
    label: 'Natural (0.55) — Grounded rhythm, banter, and lived-in texture'
  },
  literary: {
    temperature: 0.7,
    label: 'Literary (0.7) — Measured imagery, cadence, and deeper subtext'
  }
};
export const PROSE_VOICE_LEVELS = Object.keys(PROSE_VOICE_TIERS);

export function resolveProseVoice(voice = 'natural') {
  const key = String(voice || '').trim().toLowerCase();
  return PROSE_VOICE_LEVELS.includes(key) ? key : 'natural';
}

export function resolveProseTemperature(voice = 'natural') {
  return PROSE_VOICE_TIERS[resolveProseVoice(voice)].temperature;
}

export const INVARIANT_TEMPERATURES = {
  temperaturePlan: 0.1,
  temperatureWrite: PROSE_VOICE_TIERS.natural.temperature,
  temperatureSummaries: 0.1
};

export const PLANNING_CREATIVITY_TIERS = {
  balanced: { temperature: 0.1, label: 'balanced (0.1) — Deterministic, zero-hallucination scene planning' }
};

export const PLANNING_CREATIVITY_LEVELS = Object.keys(PLANNING_CREATIVITY_TIERS);

export function resolvePlanningTemperature() {
  return PLANNING_CREATIVITY_TIERS.balanced.temperature;
}

// Permanent Zero-Invention Engine: Creativity is locked to 'off' for all users
export const CREATIVITY_LEVELS = ['off'];
export function getCreativityTemperatures() {
  return { ...INVARIANT_TEMPERATURES };
}

export function getExecutionProfile(workflow = '', config = {}, overridePlanningCreativity = null, overrideProseVoice = null) {
  const isPaid = config.apiTier === 'paid' || config.apiTier === 'developer';
  let defaultEffort = String(config.generation?.defaultReasoningEffort || config.defaultReasoningEffort || 'medium').toLowerCase();
  if (!REASONING_LEVELS.includes(defaultEffort)) {
    defaultEffort = 'medium';
  }
  if (!isPaid && defaultEffort === 'high') {
    defaultEffort = 'medium';
  }
  const proseVoice = resolveProseVoice(
    overrideProseVoice || config.generation?.defaultProseVoice || config.defaultProseVoice || 'natural'
  );
  const proseTemp = resolveProseTemperature(proseVoice);

  // 1. Open Questions Workflows (120B model at high reasoning — allowed on both Free & Paid tier)
  if (workflow === 'INIT_QUESTIONS' || workflow === 'PLAN_BEAT_QUESTIONS') {
    return {
      reasoningEffort: 'high',
      maxTokens: 3072,
      ...INVARIANT_TEMPERATURES,
      proseVoice,
      temperatureWrite: proseTemp
    };
  }

  // 2. Scene Planning & Writing Workflows (Baseline reasoning minimum: medium to eliminate dialogue confusion)
  if (
    workflow === 'PLAN_BEAT' ||
    workflow === 'PLAN_CHAPTER_HEADER' ||
    workflow === 'PLAN_CHAPTER_BEAT' ||
    workflow === 'PLAN_CHAPTER' ||
    workflow === 'WRITE_BEAT' ||
    workflow === 'EDIT_BEAT' ||
    workflow === 'EDIT_CHAPTER'
  ) {
    const isPlanning = workflow.startsWith('PLAN_');
    const effort = (isPaid && defaultEffort === 'high') ? 'high' : 'medium';
    const planTemp = isPlanning ? resolvePlanningTemperature('balanced') : INVARIANT_TEMPERATURES.temperaturePlan;
    return {
      reasoningEffort: effort,
      maxTokens: 4096,
      ...INVARIANT_TEMPERATURES,
      proseVoice,
      temperatureWrite: proseTemp,
      ...(isPlanning ? { temperaturePlan: planTemp } : {})
    };
  }

  // 3. Utility / General REPL Workflows
  return {
    reasoningEffort: defaultEffort,
    maxTokens: 2048,
    ...INVARIANT_TEMPERATURES,
    proseVoice,
    temperatureWrite: proseTemp
  };
}

export function getCreativityExecutionProfile(creativity = 'off', isPaid = false) {
  return {
    creativity: 'off',
    reasoningEffort: isPaid ? 'high' : 'medium',
    maxTokens: 4096,
    ...INVARIANT_TEMPERATURES
  };
}

export const DEFAULT_INSTRUCTIONS = `# Quillbot Literary Prose Directives
- **POV & Tense:** Close Third-Person Limited, Past Tense (consistent throughout).
- **Precedence Hierarchy:** Author Original Notes > Learned Taste > AI Instructions; Beat Instructions > Chapter Instructions > Global Style; Past Chapter Progress > Story Bible Lore.
- **Scope:** One beat at a time from preceding tail.
- **Physicality:** Anchor subtext in action and sensory details.
- **Zero Hallucination:** Never invent characters, events, or backstory.
`;

export function buildInstructionsContent({ projectTitle = 'Untitled Novel', writingStyle = '', enhancedWritingStyle = '' } = {}) {
  let content = `# ${projectTitle} — Literary Prose & Pacing Instructions\n\n`;
  const combinedStyle = `${enhancedWritingStyle || ''}\n${writingStyle || ''}`.toLowerCase();

  let defaultInstructions = DEFAULT_INSTRUCTIONS;

  // Reconcile Point of View & Tense to prevent contradictory rules in <system_instructions>
  const specifiesFirstPerson = /\b(first-person|first person|1st-person|1st person)\b/i.test(combinedStyle);
  const specifiesPresentTense = /\b(present tense|present-tense)\b/i.test(combinedStyle);

  if (specifiesFirstPerson || specifiesPresentTense) {
    const povDirective = specifiesFirstPerson ? 'First-Person (matching Author Writing Style Preferences)' : 'Close Third-Person Limited';
    const tenseDirective = specifiesPresentTense ? 'Present Tense (consistent throughout)' : 'Past Tense (consistent throughout)';
    defaultInstructions = defaultInstructions.replace(
      /- \*\*POV & Tense:\*\*.*?$/m,
      `- **POV & Tense:** ${povDirective}, ${tenseDirective}.`
    );
  }

  if (enhancedWritingStyle) {
    content += `## Author Writing Style Preferences & Enhanced Prose Guide\n`;
    if (writingStyle && writingStyle.trim() !== enhancedWritingStyle.trim()) {
      content += `### Author Stated Preferences (Original Instructions — Higher Precedence):\n${writingStyle.trim()}\n\n`;
    }
    content += `### AI-Enhanced Literary Prose Specification (Global Stylized Instructions < 100 words):\n${enhancedWritingStyle.trim()}\n\n`;
  } else if (writingStyle) {
    content += `## Author Writing Style Preferences & Tone\n${writingStyle}\n\n`;
  }
  content += defaultInstructions;
  return content;
}

export function getConfigPath(cwd = process.cwd()) {
  return path.join(cwd, CONFIG_DIR, CONFIG_FILE);
}

export function getInstructionsPath(cwd = process.cwd()) {
  return path.join(cwd, CONFIG_DIR, INSTRUCTIONS_FILE);
}

export async function hasConfig(cwd = process.cwd()) {
  try {
    await fs.access(getConfigPath(cwd));
    return true;
  } catch {
    return false;
  }
}

export function getDefaultConfig() {
  const defaultEditor = process.platform === 'win32'
    ? 'notepad'
    : (process.env.EDITOR || 'nano');

  return {
    projectTitle: 'Untitled Novel',
    writingStyle: 'Third-person limited, atmospheric, psychologically nuanced, sensory-rich prose',
    enhancedWritingStyle: '',
    synopsis: '',
    groqApiKey: process.env.GROQ_API_KEY || '',
    apiTier: 'free',
    cooldownSeconds: 45,
    rateLimits: {},
    models: {
      small: 'openai/gpt-oss-20b',
      large: 'openai/gpt-oss-120b'
    },
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      embeddingModel: 'embeddinggemma',
      embeddingDimensions: 768
    },
    rag: {
      chunkSizeTokens: 400,
      chunkOverlapTokens: 60,
      vectorTopK: 15,
      bm25TopK: 15,
      rerankTopK: 5,
      rerankerModel: 'Xenova/ms-marco-MiniLM-L-6-v2',
      rrfK: 60
    },
    generation: {
      defaultReasoningEffort: 'medium',
      defaultPlanningCreativity: 'balanced',
      planningCreativity: 'balanced',
      temperaturePlan: INVARIANT_TEMPERATURES.temperaturePlan,
      temperatureWrite: INVARIANT_TEMPERATURES.temperatureWrite,
      temperatureSummaries: INVARIANT_TEMPERATURES.temperatureSummaries,
      maxTokensPlan: 4096,
      maxTokensWrite: 4096,
      continuityTailWords: 350,
      slidingChatWindowTurns: 8,
      enableContinuityCritic: true,
      enablePlanCritic: true,
      defaultWriteGranularity: 'full_beat',
      defaultProseVoice: 'natural',
      enableTasteLearning: true
    },
    defaultPlanningCreativity: 'balanced',
    editor: defaultEditor
  };
}

export async function loadConfig(cwd = process.cwd()) {
  const filePath = getConfigPath(cwd);
  const defaults = getDefaultConfig();
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const apiTier = parsed.apiTier || defaults.apiTier;
    const isPaid = apiTier === 'paid' || apiTier === 'developer';
    let resolvedReasoning = parsed.generation?.defaultReasoningEffort || parsed.generation?.reasoningEffort || parsed.defaultReasoningEffort || defaults.generation.defaultReasoningEffort;
    if (!REASONING_LEVELS.includes(resolvedReasoning)) {
      resolvedReasoning = 'medium';
    }
    if (!isPaid && resolvedReasoning === 'high') {
      console.warn(`[Config] Reasoning effort 'high' is restricted to paid plan users. Auto-clamping to 'medium'.`);
      resolvedReasoning = 'medium';
    }

    const resolvedPlanningCreativity = 'balanced';

    const config = {
      ...defaults,
      ...parsed,
      projectTitle: parsed.projectTitle || defaults.projectTitle,
      writingStyle: parsed.writingStyle || defaults.writingStyle,
      enhancedWritingStyle: parsed.enhancedWritingStyle || '',
      defaultPlanningCreativity: resolvedPlanningCreativity,
      apiTier,
      cooldownSeconds: parsed.cooldownSeconds !== undefined ? parsed.cooldownSeconds : defaults.cooldownSeconds,
      rateLimits: parsed.rateLimits || defaults.rateLimits,
      models: { ...defaults.models, ...(parsed.models || {}) },
      ollama: { ...defaults.ollama, ...(parsed.ollama || {}) },
      rag: { ...defaults.rag, ...(parsed.rag || {}) },
      generation: {
        ...defaults.generation,
        ...(parsed.generation || {}),
        temperaturePlan: resolvePlanningTemperature(resolvedPlanningCreativity),
        temperatureWrite: resolveProseTemperature(parsed.generation?.defaultProseVoice || parsed.defaultProseVoice || 'natural'),
        temperatureSummaries: INVARIANT_TEMPERATURES.temperatureSummaries,
        defaultReasoningEffort: resolvedReasoning,
        defaultPlanningCreativity: resolvedPlanningCreativity,
        planningCreativity: resolvedPlanningCreativity,
        creativity: 'off',
        enableTasteLearning: parsed.generation?.enableTasteLearning !== undefined
          ? Boolean(parsed.generation.enableTasteLearning)
          : defaults.generation.enableTasteLearning,
        enablePlanCritic: parsed.generation?.enablePlanCritic !== undefined
          ? Boolean(parsed.generation.enablePlanCritic)
          : defaults.generation.enablePlanCritic,
        defaultWriteGranularity: ['full_beat', 'step_by_step', 'skeleton_first'].includes(
          parsed.generation?.defaultWriteGranularity
        )
          ? parsed.generation.defaultWriteGranularity
          : defaults.generation.defaultWriteGranularity,
        defaultProseVoice: resolveProseVoice(parsed.generation?.defaultProseVoice || parsed.defaultProseVoice || defaults.generation.defaultProseVoice)
      }
    };
    if (!config.groqApiKey && process.env.GROQ_API_KEY) {
      config.groqApiKey = process.env.GROQ_API_KEY;
    }
    return config;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn(`[configManager] Failed to parse ${filePath} (${err?.message || err}); falling back to default config.`);
    }
    return defaults;
  }
}

export async function saveConfig(config, cwd = process.cwd()) {
  const dirPath = path.join(cwd, CONFIG_DIR);
  await fs.mkdir(dirPath, { recursive: true });
  const filePath = getConfigPath(cwd);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = JSON.stringify(config, null, 2);
  try {
    await fs.writeFile(tmpPath, serialized, 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch {
    try { await fs.unlink(tmpPath); } catch {}
    await fs.writeFile(filePath, serialized, 'utf8');
  }
  return config;
}

export async function ensureProjectDirectories(cwd = process.cwd(), config = null) {
  const dirs = [
    path.join(cwd, CONFIG_DIR),
    path.join(cwd, CONFIG_DIR, 'index'),
    path.join(cwd, CONFIG_DIR, 'backups'),
    path.join(cwd, '.condensed'),
    path.join(cwd, '.condensed', 'chapters'),
    path.join(cwd, 'story-bible'),
    path.join(cwd, 'conversations', 'archive'),
    path.join(cwd, 'project'),
    path.join(cwd, 'logs')
  ];
  for (const dir of dirs) {
    await fs.mkdir(dir, { recursive: true });
  }

  const instrPath = getInstructionsPath(cwd);
  try {
    await fs.access(instrPath);
  } catch {
    const title = config?.projectTitle || 'Untitled Novel';
    const style = config?.writingStyle || '';
    const enhanced = config?.enhancedWritingStyle || '';
    await fs.writeFile(instrPath, buildInstructionsContent({ projectTitle: title, writingStyle: style, enhancedWritingStyle: enhanced }), 'utf8');
  }

  if (!(await hasState(cwd))) {
    await saveState(getDefaultState(), cwd);
  }
}

export async function loadInstructions(cwd = process.cwd()) {
  const instrPath = getInstructionsPath(cwd);
  try {
    return await fs.readFile(instrPath, 'utf8');
  } catch {
    return DEFAULT_INSTRUCTIONS;
  }
}

export async function updateInstructionsFile(cwd = process.cwd(), { projectTitle, writingStyle, enhancedWritingStyle = '' }) {
  const instrPath = getInstructionsPath(cwd);
  const content = buildInstructionsContent({ projectTitle, writingStyle, enhancedWritingStyle });
  await fs.writeFile(instrPath, content, 'utf8');
  return content;
}

export function truncateAtSentenceBoundary(text = '', maxWords = 100) {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length <= maxWords) {
    return trimmed;
  }

  // Split into sentences preserving punctuation (. ! ?)
  const sentences = trimmed.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) || [trimmed];
  const accumulated = [];
  let currentWordCount = 0;

  for (const sentence of sentences) {
    const sTrimmed = sentence.trim();
    if (!sTrimmed) continue;
    const sWords = sTrimmed.split(/\s+/).filter(Boolean).length;
    if (currentWordCount + sWords <= maxWords) {
      accumulated.push(sTrimmed);
      currentWordCount += sWords;
    } else {
      break;
    }
  }

  if (accumulated.length > 0) {
    return accumulated.join(' ');
  }

  // Fallback: If even the first sentence is over maxWords, split cleanly at maxWords and end with period
  const targetWords = words.slice(0, maxWords);
  const truncatedText = targetWords.join(' ');
  const lastClause = truncatedText.match(/^(.*[,;—–-])\s+[^\s,;—–-]+$/);
  if (lastClause && lastClause[1].length > truncatedText.length * 0.6) {
    return lastClause[1].replace(/[,;—–-]+$/, '').trim() + '.';
  }
  return truncatedText.replace(/[^\w\s]+$/, '').trim() + '.';
}

export async function enhanceWritingStyleWithAi({
  projectTitle = 'Untitled Novel',
  writingStyle = '',
  groqApiKey = '',
  model = 'openai/gpt-oss-20b',
  baseUrl = undefined
} = {}) {
  const trimmed = (writingStyle || '').trim();
  if (!trimmed || !groqApiKey) {
    return trimmed;
  }

  try {
    const { Groq } = await import('groq-sdk');
    const client = new Groq({
      apiKey: groqApiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {})
    });

    const systemPrompt = `You are an elite literary prose editor and novelist consultant.
The author is writing a novel titled "${projectTitle}".
The author has provided writing style preferences. Your task is to sharpen and clarify these preferences into disciplined, high-impact global writing instructions strictly UNDER 100 WORDS.

CRITICAL RULES:
1. STRICT FIDELITY TO AUTHOR'S VOICE: Enhance how the author pictures the prose without inventing an opposite or artificial style. Preserve the author's requested emotional distance, diction, and cultural rhythm.
2. BAN PURPLE PROSE & CLICHÉS: Strictly forbid flowery clichés, decorative sensory checklists (e.g. do not invent lists of ambient smells or weather tropes), and psychological over-explanation. Prioritize grounded realism and restraint.
3. PRESERVE POV & TENSE: Adhere strictly to the novel's default Past Tense and Third-Person POV unless the author explicitly requested otherwise. Never switch to Present Tense.
4. STRICT LENGTH LIMIT: Keep the entire response strictly UNDER 100 WORDS.
5. FORMAT: Output ONLY the concise instructions text. Do not include titles, markdown headings, bullet headers, pleasantries, or preamble.`;

    const resolvedModel = model || 'openai/gpt-oss-20b';
    const isReasoning = /gpt-oss|deepseek-r1|qwq|reasoning/i.test(resolvedModel);

    const response = await client.chat.completions.create({
      model: resolvedModel,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: `Author's Core Writing Style Preferences for "${projectTitle}":\n"${trimmed}"\n\nStylize into actionable global writing instructions strictly under 100 words.`
        }
      ],
      temperature: 0.4,
      max_tokens: 1024,
      ...(isReasoning ? { reasoning_effort: 'low' } : {})
    });

    let raw = response.choices[0]?.message?.content?.trim() || '';
    if (raw.includes('</think>')) {
      raw = raw.slice(raw.indexOf('</think>') + 8).trim();
    }
    let enhanced = raw || trimmed;
    // Enforce under 100 words guardrail cleanly at sentence boundary
    enhanced = truncateAtSentenceBoundary(enhanced, 100);
    return enhanced || trimmed;
  } catch (err) {
    // If enhancement fails (e.g. offline or network issue), fallback gracefully to original
    return trimmed;
  }
}

export async function runOnboardingWizard(cwd = process.cwd()) {
  console.log(chalk.bold.cyan('\n  Quillbot Novel Workspace Setup Wizard'));
  console.log(chalk.dim('  Configure your Groq Cloud and Local Ollama / RAG pipeline.\n'));

  const defaults = getDefaultConfig();
  const envKey = process.env.GROQ_API_KEY || '';

  // 1. Pipeline configuration details FIRST with immediate probe validation loop
  let validKey = false;
  let finalGroqKey = '';
  let probeInfo = null;

  while (!validKey) {
    const groqApiKey = await password({
      message: 'Enter your Groq API Key' + (envKey ? ' (press Enter to use GROQ_API_KEY from environment)' : '') + ':',
      mask: '*'
    });

    const candidateKey = (groqApiKey && groqApiKey.trim()) || envKey;
    if (!candidateKey) {
      console.log(chalk.red('  Groq API Key is required. Please paste a valid key.\n'));
      continue;
    }

    const { createSpinner } = await import('../ui/renderer.js');
    const probeSpinner = createSpinner('Validating Groq API Key & probing official quotas...').start();
    const probeResult = await probeApiKey({ apiKey: candidateKey, model: defaults.models.small });

    if (!probeResult.valid) {
      probeSpinner.fail(chalk.red(`Groq API Key rejected (${probeResult.status ? `HTTP ${probeResult.status}` : 'HTTP 401'}). Please paste again.`));
      if (probeResult.error) {
        console.log(chalk.dim(`  Details: ${probeResult.error}\n`));
      }
      continue;
    }

    probeSpinner.succeed(chalk.green('Groq API Key verified successfully!'));
    validKey = true;
    finalGroqKey = candidateKey;
    probeInfo = probeResult;

    // Display Official Quota Profile Callout
    console.log(chalk.bold.cyan('\n  Official Groq Quota Profile:'));
    console.log(`  Plan Tier:          ${chalk.green(probeInfo.tier === 'developer' ? 'Developer Plan (Pay-As-You-Go)' : 'Free Plan')}`);
    console.log(`  Model:              ${chalk.white(defaults.models.small)}`);
    console.log(`  TPM (Tokens/Min):   ${chalk.green(probeInfo.limits.tpm.toLocaleString())} (Remaining: ${probeInfo.remaining.tpm.toLocaleString()})`);
    console.log(`  RPD (Requests/Day): ${chalk.green(probeInfo.limits.rpd === Infinity ? 'Uncapped' : probeInfo.limits.rpd.toLocaleString())} (Remaining: ${probeInfo.remaining.rpd === Infinity ? 'Uncapped' : probeInfo.remaining.rpd.toLocaleString()})`);
    console.log(`  RPM (Requests/Min): ${chalk.green(probeInfo.limits.rpm.toLocaleString())}`);
    console.log(`  TPD (Tokens/Day):   ${chalk.green(probeInfo.limits.tpd === Infinity ? 'Pay-As-You-Go' : probeInfo.limits.tpd.toLocaleString())}\n`);
  }

  const smallModel = await input({
    message: 'Small Fast Model ID (routing, summaries, compression):',
    default: defaults.models.small
  });

  const largeModel = await input({
    message: 'Large Model ID (planning & beat prose generation):',
    default: defaults.models.large
  });

  const ollamaUrl = await input({
    message: 'Ollama Base URL:',
    default: defaults.ollama.baseUrl
  });

  const embeddingModel = await input({
    message: 'Ollama Gemma Embedding Model Tag:',
    default: defaults.ollama.embeddingModel
  });

  const editorChoice = await input({
    message: 'Preferred Text Editor (for [E]dit review mode):',
    default: defaults.editor
  });

  // 2. Ask project title and writing style ONCE after configured details
  console.log(chalk.bold.cyan('\n  Novel & Writing Style Setup'));
  const projectTitle = await input({
    message: 'Project / Novel Title:',
    default: defaults.projectTitle || 'Untitled Novel'
  });

  const writingStyle = await input({
    message: 'Writing Style Preferences (e.g. POV, tone, pacing, prose style):',
    default: defaults.writingStyle
  });

  // 3. Enhance writing style preferences with AI
  let enhancedWritingStyle = '';
  const finalStyle = writingStyle.trim() || defaults.writingStyle;
  if (finalGroqKey) {
    const { createSpinner } = await import('../ui/renderer.js');
    const spinner = createSpinner('Enhancing writing style preferences with AI...').start();
    try {
      enhancedWritingStyle = await enhanceWritingStyleWithAi({
        projectTitle: projectTitle.trim() || 'Untitled Novel',
        writingStyle: finalStyle,
        groqApiKey: finalGroqKey.trim(),
        model: smallModel.trim() || defaults.models.small
      });
      spinner.succeed('AI-enhanced writing style guide generated.');
    } catch {
      spinner.warn('Could not reach AI model; using raw writing style preferences.');
      enhancedWritingStyle = finalStyle;
    }
  } else {
    enhancedWritingStyle = finalStyle;
  }

  // 4. Select Default Reasoning Effort (Paid Tier Gated)
  const isPaidTier = probeInfo?.tier === 'developer';
  let defaultReasoningEffort = 'medium';

  const choices = [
    {
      name: `${chalk.bold('medium')} — Balanced Reasoning (Recommended: deep analytical reasoning & sharp dialogue clarity)`,
      value: 'medium'
    },
    {
      name: `${chalk.bold('low')}    — Fast Reasoning (Lightweight analysis, lowest latency)`,
      value: 'low'
    }
  ];

  if (isPaidTier) {
    choices.push({
      name: `${chalk.bold('high')}   — Deep Reasoning (Maximal thinking tokens, comprehensive multi-step analysis)`,
      value: 'high'
    });
  } else {
    choices.push({
      name: `${chalk.dim('high [Paid Only]')} — Deep Reasoning (Requires Developer / Paid Plan)`,
      value: 'high',
      disabled: '(Requires Developer / Paid Plan)'
    });
  }

  if (process.stdin.isTTY) {
    try {
      defaultReasoningEffort = await select({
        message: 'Default Reasoning Effort:',
        choices,
        default: 'medium'
      });
    } catch {
      defaultReasoningEffort = 'medium';
    }
  }

  // Planning Mode is permanently locked to Balanced (0.1)
  const defaultPlanningCreativity = 'balanced';
  let defaultProseVoice = 'natural';
  if (process.stdin.isTTY) {
    try {
      defaultProseVoice = await select({
        message: 'Default Prose Voice (/write):',
        choices: [
          { name: `${chalk.bold('natural')}  — Natural (0.55, Recommended): Grounded rhythm, banter, and lived-in texture`, value: 'natural' },
          { name: `${chalk.bold('literal')}  — Literal (0.30): Bare outline fidelity, minimal embellishment`, value: 'literal' },
          { name: `${chalk.bold('literary')} — Literary (0.70): Measured imagery, lyrical cadence, and deeper subtext`, value: 'literary' }
        ],
        default: 'natural'
      });
    } catch {
      defaultProseVoice = 'natural';
    }
  }

  const newConfig = {
    ...defaults,
    apiTier: isPaidTier ? 'paid' : 'free',
    rateLimits: probeInfo?.limits || defaults.rateLimits,
    cooldownSeconds: isPaidTier ? 0 : 45,
    projectTitle: projectTitle.trim() || 'Untitled Novel',
    writingStyle: finalStyle,
    enhancedWritingStyle,
    defaultPlanningCreativity,
    groqApiKey: finalGroqKey.trim(),
    models: {
      small: smallModel.trim(),
      large: largeModel.trim()
    },
    ollama: {
      ...defaults.ollama,
      baseUrl: ollamaUrl.trim(),
      embeddingModel: embeddingModel.trim()
    },
    editor: editorChoice.trim(),
    generation: {
      ...defaults.generation,
      defaultReasoningEffort,
      defaultPlanningCreativity,
      planningCreativity: defaultPlanningCreativity,
      defaultProseVoice: resolveProseVoice(defaultProseVoice),
      temperaturePlan: resolvePlanningTemperature(defaultPlanningCreativity),
      temperatureWrite: resolveProseTemperature(defaultProseVoice),
      temperatureSummaries: INVARIANT_TEMPERATURES.temperatureSummaries,
      creativity: 'off'
    }
  };

  await ensureProjectDirectories(cwd, newConfig);
  await saveConfig(newConfig, cwd);
  await updateInstructionsFile(cwd, {
    projectTitle: newConfig.projectTitle,
    writingStyle: newConfig.writingStyle,
    enhancedWritingStyle: newConfig.enhancedWritingStyle
  });

  console.log(chalk.green('Setup complete! Configuration saved to .quillbot/config.json\n'));
  return newConfig;
}

/**
 * Returns a copy of config with the raw Groq API key masked for safe UI consumption.
 */
export function maskConfigForUi(config = {}) {
  const rawKey = String(config?.groqApiKey || '');
  let groqApiKeyMasked = '';
  if (rawKey.length > 8) {
    groqApiKeyMasked = `${rawKey.slice(0, 4)}••••${rawKey.slice(-4)}`;
  } else if (rawKey.length > 0) {
    groqApiKeyMasked = '••••';
  }
  const { groqApiKey: _omitted, ...safeConfig } = config || {};
  return {
    ...safeConfig,
    hasGroqApiKey: Boolean(rawKey.trim()),
    groqApiKeyMasked
  };
}

/**
 * Validates, probes (if key changed), and persists configuration updates from the Web IDE.
 */
export async function validateAndSaveConfigUpdate(cwd = process.cwd(), updates = {}) {
  const existing = (await hasConfig(cwd)) ? await loadConfig(cwd) : getDefaultConfig();
  const defaults = getDefaultConfig();

  const candidateKey = typeof updates.groqApiKey === 'string' && updates.groqApiKey.trim()
    ? updates.groqApiKey.trim()
    : existing.groqApiKey;

  if (!candidateKey) {
    throw new Error('Groq API Key is required.');
  }

  const prevTier = existing.apiTier || 'free';
  let probeResult = null;
  let apiTier = updates.apiTier || existing.apiTier || 'free';
  let rateLimits = existing.rateLimits || defaults.rateLimits;
  let cooldownSeconds = updates.cooldownSeconds !== undefined
    ? Number(updates.cooldownSeconds)
    : existing.cooldownSeconds;

  const smallModel = (updates.models?.small || existing.models?.small || defaults.models.small).trim();
  const largeModel = (updates.models?.large || existing.models?.large || defaults.models.large).trim();

  const keyChanged = typeof updates.groqApiKey === 'string' && updates.groqApiKey.trim() && updates.groqApiKey.trim() !== existing.groqApiKey;
  if (!updates.skipProbe && (keyChanged || updates.reprobe)) {
    probeResult = await probeApiKey({
      apiKey: candidateKey,
      model: smallModel,
      baseUrl: updates.groqBaseUrl || existing.groqBaseUrl || existing.baseUrl
    });
    if (!probeResult.valid) {
      throw new Error(probeResult.error || `Groq API Key rejected (HTTP ${probeResult.status || 401}).`);
    }
    apiTier = probeResult.tier === 'developer' ? 'paid' : 'free';
    rateLimits = probeResult.limits || rateLimits;
  }

  if (prevTier !== apiTier && (updates.cooldownSeconds === undefined || Number(updates.cooldownSeconds) === Number(existing.cooldownSeconds))) {
    cooldownSeconds = (apiTier === 'paid' || apiTier === 'developer') ? 0 : 45;
  }

  const isPaid = apiTier === 'paid' || apiTier === 'developer';
  const projectTitle = (updates.projectTitle !== undefined ? String(updates.projectTitle) : existing.projectTitle).trim() || 'Untitled Novel';
  const writingStyle = (updates.writingStyle !== undefined ? String(updates.writingStyle) : existing.writingStyle).trim() || defaults.writingStyle;

  let enhancedWritingStyle = existing.enhancedWritingStyle || '';
  const styleChanged = writingStyle !== existing.writingStyle;
  if (typeof updates.enhancedWritingStyle === 'string' && updates.enhancedWritingStyle.trim() && !updates.reEnhanceStyle) {
    enhancedWritingStyle = updates.enhancedWritingStyle.trim();
  } else if (updates.reEnhanceStyle || (styleChanged && updates.autoEnhanceStyle !== false) || (!enhancedWritingStyle && updates.autoEnhanceStyle)) {
    enhancedWritingStyle = await enhanceWritingStyleWithAi({
      projectTitle,
      writingStyle,
      groqApiKey: candidateKey,
      model: smallModel,
      baseUrl: updates.groqBaseUrl || existing.groqBaseUrl || existing.baseUrl
    });
  }

  let requestedEffort = String(
    updates.generation?.defaultReasoningEffort ||
    updates.defaultReasoningEffort ||
    existing.generation?.defaultReasoningEffort ||
    'medium'
  ).toLowerCase();
  if (!REASONING_LEVELS.includes(requestedEffort)) requestedEffort = 'medium';
  if (!isPaid && requestedEffort === 'high') requestedEffort = 'medium';

  const planningCreativity = 'balanced';
  const nextProseVoice = resolveProseVoice(
    updates.generation?.defaultProseVoice ||
    updates.defaultProseVoice ||
    existing.generation?.defaultProseVoice ||
    defaults.generation.defaultProseVoice
  );

  const nextConfig = {
    ...defaults,
    ...existing,
    ...(updates.groqBaseUrl !== undefined ? { groqBaseUrl: updates.groqBaseUrl } : {}),
    projectTitle,
    writingStyle,
    enhancedWritingStyle,
    synopsis: updates.synopsis !== undefined ? String(updates.synopsis || '').trim() : (existing.synopsis || ''),
    groqApiKey: candidateKey,
    apiTier,
    cooldownSeconds: Number.isFinite(cooldownSeconds) ? Math.max(0, cooldownSeconds) : (isPaid ? 0 : 45),
    rateLimits,
    defaultPlanningCreativity: planningCreativity,
    editor: (updates.editor !== undefined ? String(updates.editor) : existing.editor || defaults.editor).trim(),
    models: {
      small: smallModel,
      large: largeModel
    },
    ollama: {
      ...defaults.ollama,
      ...(existing.ollama || {}),
      ...(updates.ollama || {})
    },
    rag: {
      ...defaults.rag,
      ...(existing.rag || {}),
      ...(updates.rag || {})
    },
    generation: {
      ...defaults.generation,
      ...(existing.generation || {}),
      ...(updates.generation || {}),
      defaultReasoningEffort: requestedEffort,
      defaultPlanningCreativity: planningCreativity,
      planningCreativity,
      defaultProseVoice: nextProseVoice,
      temperaturePlan: resolvePlanningTemperature(planningCreativity),
      temperatureWrite: resolveProseTemperature(nextProseVoice),
      temperatureSummaries: INVARIANT_TEMPERATURES.temperatureSummaries,
      creativity: 'off'
    }
  };

  await ensureProjectDirectories(cwd, nextConfig);
  await saveConfig(nextConfig, cwd);
  await updateInstructionsFile(cwd, {
    projectTitle: nextConfig.projectTitle,
    writingStyle: nextConfig.writingStyle,
    enhancedWritingStyle: nextConfig.enhancedWritingStyle
  });

  return {
    config: nextConfig,
    maskedConfig: maskConfigForUi(nextConfig),
    probeResult
  };
}
