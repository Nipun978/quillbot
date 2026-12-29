import fs from 'node:fs/promises';
import path from 'node:path';
import { input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import {
  INIT_OVERVIEW_SYSTEM_PROMPT,
  INIT_CHARACTERS_SYSTEM_PROMPT,
  INIT_LOCATIONS_SYSTEM_PROMPT,
  INIT_WORLD_LORE_SYSTEM_PROMPT,
  GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT,
  INIT_CONSISTENCY_AUDIT_SYSTEM_PROMPT,
  buildCreativityDirective
} from '../llm/prompts.js';
import { createSpinner, printMarkdown } from '../ui/renderer.js';
import { openInEditor, hotkeySelect } from '../ui/reviewPrompt.js';
import { syncAllFiles } from '../rag/fileSync.js';
import { saveConfig, updateInstructionsFile, enhanceWritingStyleWithAi, getExecutionProfile } from '../config/configManager.js';
import { createBackup } from '../config/backupManager.js';
import { ensureCondensedDirectories } from '../config/condensedManager.js';
import { ensureStdinRaw, suspendStdinProtection } from '../ui/ttyManager.js';
import { resolveUiAdapter, isEscapeBack } from '../ui/uiAdapter.js';
import {
  parseInitClarificationQuestions,
  serializeInitClarificationQuestions
} from '../parsers/planParser.js';
import {
  buildEntityTagIndex,
  normalizeAndAutoTagText
} from '../parsers/tagParser.js';

async function generateCondensedSummary(text, label, groqClient, temperature = 0.2) {
  if (!text || !groqClient) {
    return text ? text.slice(0, 250).replace(/\n+/g, ' ') : '';
  }
  try {
    const res = await groqClient.chatCompletion({
      model: 'small', // Requirement 6: Use 20b model
      messages: [
        {
          role: 'system',
          content: `You are a concise story archivist. Summarize the provided ${label} document into 3 to 5 compact bullet pointers strictly under 100 words total. Do not include headings.`
        },
        { role: 'user', content: text.slice(0, 4000) }
      ],
      temperature,
      maxTokens: 1024,
      reasoningEffort: 'low',
      sessionId: 'init_condense',
      workflow: 'INIT_CONDENSE'
    });
    const trimmed = (res || '').trim();
    if (!trimmed) {
      throw new Error('Empty condensed summary response');
    }
    return trimmed;
  } catch {
    return text.slice(0, 250).replace(/\n+/g, ' ');
  }
}

export async function loadReferenceMaterialsContext(cwd = process.cwd(), config = {}) {
  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';
  if (!isPaid) return '';

  const refDir = path.join(cwd, 'story-bible', 'references');
  try {
    const files = await fs.readdir(refDir);
    const mdFiles = files.filter((f) => f.endsWith('.md') || f.endsWith('.txt'));
    if (mdFiles.length === 0) return '';
    const docs = [];
    for (const file of mdFiles) {
      try {
        const text = await fs.readFile(path.join(refDir, file), 'utf8');
        if (text && text.trim()) {
          docs.push(`### Reference: ${file}\n${text.trim()}`);
        }
      } catch {}
    }
    return docs.join('\n\n');
  } catch {
    return '';
  }
}

export async function promptAndIngestReferenceMaterials({
  cwd = process.cwd(),
  vectorStore,
  embedder,
  config = {},
  ui = null
}) {
  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';
  if (!isPaid) {
    return [];
  }
  if (ui && typeof ui.promptReferenceMaterials === 'function') {
    return ui.promptReferenceMaterials({ cwd, vectorStore, embedder, config });
  }

  const refDir = path.join(cwd, 'story-bible', 'references');
  await fs.mkdir(refDir, { recursive: true });

  let addMore = true;
  let firstPrompt = true;
  const ingestedFiles = [];

  while (addMore) {
    ensureStdinRaw();
    const answer = await hotkeySelect({
      message: firstPrompt
        ? 'Do you have any other reference materials or source notes to include?'
        : 'Add another reference material?',
      choices: [
        { key: 'n', keys: ['n', 'a', 'c'], name: '[N]o  - Continue to Story Bible generation', value: 'n' },
        { key: 'y', name: '[Y]es - Add reference material (file / paste / editor)', value: 'y' }
      ],
      cooldownSeconds: 0,
      isPaid: true
    });

    if (answer !== 'y') {
      addMore = false;
      break;
    }

    firstPrompt = false;

    // 3 choices: file, paste, editor
    ensureStdinRaw();
    const mode = await select({
      message: 'How would you like to provide this reference material?',
      choices: [
        { name: '1. Choose an existing file (path from disk)', value: 'file' },
        { name: '2. Paste directly in terminal', value: 'paste' },
        { name: '3. Open in configured editor to paste/type', value: 'editor' }
      ]
    });

    let refContent = '';
    let suggestedName = '';

    if (mode === 'file') {
      ensureStdinRaw();
      const filePath = await input({
        message: 'Enter the path to your reference file (.md, .txt, etc.):'
      });
      const trimmed = filePath.trim().replace(/^['"]|['"]$/g, '');
      const resolvedPath = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
      try {
        refContent = await fs.readFile(resolvedPath, 'utf8');
        suggestedName = path.basename(resolvedPath, path.extname(resolvedPath));
      } catch (err) {
        console.log(chalk.red(`Could not read file at "${resolvedPath}": ${err.message}`));
        continue;
      }
    } else if (mode === 'paste') {
      if (process.stdin.isTTY) {
        console.log(chalk.cyan('Type or paste your reference text. Type END on a new line and press Enter when finished:'));
        const lines = [];
        const resumeProtection = suspendStdinProtection();
        const rl = (await import('node:readline')).createInterface({
          input: process.stdin,
          output: process.stdout
        });
        try {
          for await (const line of rl) {
            if (line.trim() === 'END') break;
            lines.push(line);
          }
        } finally {
          rl.close();
          resumeProtection();
        }
        refContent = lines.join('\n').trim();
      } else {
        ensureStdinRaw();
        const rawText = await input({
          message: 'Paste your reference text:'
        });
        refContent = rawText ? rawText.trim() : '';
      }
    } else if (mode === 'editor') {
      const template = `# Reference Notes\n\nPaste or type your reference material here. Save and close the editor when finished.\n`;
      try {
        const edited = await openInEditor(template, config.editor);
        if (edited && edited.trim() && edited.trim() !== template.trim()) {
          refContent = edited.trim();
        } else {
          console.log(chalk.yellow('No reference material entered in editor.'));
          continue;
        }
      } catch (err) {
        console.log(chalk.red(`Failed to open editor: ${err.message}`));
        continue;
      }
    }

    if (!refContent || !refContent.trim()) {
      console.log(chalk.yellow('Reference content was empty. Skipping.'));
      continue;
    }

    // Name the reference file
    ensureStdinRaw();
    const titlePrompt = await input({
      message: 'Enter a short title/name for this reference document:',
      default: suggestedName || `reference-${ingestedFiles.length + 1}`
    });
    const sanitizedTitle = (titlePrompt || `reference-${ingestedFiles.length + 1}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || `reference-${Date.now()}`;
    const targetPath = path.join(refDir, `${sanitizedTitle}.md`);

    await fs.writeFile(targetPath, refContent.trim() + '\n', 'utf8');
    ingestedFiles.push(targetPath);
    console.log(chalk.green(`✓ Saved reference material to story-bible/references/${sanitizedTitle}.md`));
  }

  // If any references were ingested, sync them immediately to LanceDB Hybrid RAG
  if (ingestedFiles.length > 0 && vectorStore && embedder) {
    const syncSpinner = createSpinner(`Chunking and indexing ${ingestedFiles.length} reference document(s) with Hybrid RAG...`).start();
    try {
      await syncAllFiles({ cwd, vectorStore, embedder, config });
      syncSpinner.succeed(`Indexed ${ingestedFiles.length} reference document(s) into LanceDB (Authority Tier 1).`);
    } catch (err) {
      syncSpinner.warn(`LanceDB indexing warning: ${err.message}`);
    }
  }

  return ingestedFiles;
}

async function generateAndReviewBibleDoc({
  activeUi,
  stepLabel,
  spinnerText,
  successText,
  failPrefix,
  previewHeader,
  itemLabel,
  targetPath,
  fileName,
  systemPrompt,
  buildUserPrompt,
  defaultFeedback,
  planTemp,
  sessionId,
  workflow,
  groqClient,
  config,
  cwd
}) {
  activeUi.notify('cyan', `\n  ${stepLabel}`);
  let content = '';
  let accepted = false;
  let feedback = '';
  const largeModel = config.models?.large || 'openai/gpt-oss-120b';
  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';

  while (!accepted) {
    const spinner = activeUi.spinner(spinnerText).start();
    try {
      const userPrompt = buildUserPrompt(feedback);

      if (groqClient?.quotaManager) {
        const cd = config?.cooldownSeconds !== undefined ? config.cooldownSeconds : (activeUi.isInteractive ? 45 : 0);
        await groqClient.quotaManager.enforceGenerationCooldown({
          cooldownSeconds: cd,
          isPaid,
          onWait: activeUi.createCooldownHandler?.({ isPaid, model: largeModel, reason: 'cooldown' }),
          signal: activeUi.signal
        });
      }

      content = await groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: planTemp,
        sessionId,
        workflow
      });

      spinner.succeed(successText);
      if (groqClient?.quotaManager) {
        groqClient.quotaManager.recordGenerationEnd();
      }
    } catch (err) {
      spinner.fail(`${failPrefix}: ${err.message}`);
      return { aborted: true, content: '' };
    }

    activeUi.printPreview(previewHeader, content);

    const review = await activeUi.reviewDraft({
      draftContent: content,
      targetPath: `story-bible/${fileName}`,
      itemLabel,
      allowPause: !activeUi.isCli,
      preferredEditor: config.editor,
      quotaManager: groqClient?.quotaManager,
      config,
      model: largeModel
    });

    if (review.action === 'accept') {
      content = review.content.trim();
      accepted = true;
      await createBackup(targetPath, cwd);
      await fs.writeFile(targetPath, content, 'utf8');
      activeUi.notify('success', `✓ Saved story-bible/${fileName}`);
      activeUi.emitMeta('files_changed', { paths: [`story-bible/${fileName}`] });
    } else if (review.action === 'retry') {
      feedback = review.feedback || defaultFeedback;
    } else if (review.action === 'back' || review.action === 'pause' || review.action === 'cancel') {
      activeUi.notify('warn', `\nPaused / cancelled during story-bible/${fileName}.`);
      return { aborted: true, content: '' };
    }
  }

  return { aborted: false, content };
}

export async function runInitProjectWorkflow({
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  config,
  synopsis: initialSynopsis = '',
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  activeUi.notify('cyan', '\n  /init: Step-by-Step Story Bible Generator');
  activeUi.notify('dim', `  Project: ${config.projectTitle || 'Untitled Novel'}`);
  activeUi.notify('dim', '  Quillbot will generate each Story Bible file sequentially with human-in-the-loop review.\n');

  // 1. Setup Title & Writing Style if needed
  if (!config.projectTitle || !config.writingStyle) {
    const projectTitle = activeUi.isCli
      ? await (async () => {
          ensureStdinRaw();
          return input({
            message: 'Project / Novel Title:',
            default: config.projectTitle || 'Untitled Novel'
          });
        })()
      : await activeUi.promptText({
          message: 'Project / Novel Title:',
          defaultValue: config.projectTitle || 'Untitled Novel',
          allowBack: false
        });
    if (isEscapeBack(projectTitle)) return;

    const writingStyle = activeUi.isCli
      ? await input({
          message: 'Writing Style Preferences (e.g. POV, tone, pacing, prose style):',
          default: config.writingStyle || 'Third-person limited, atmospheric, psychologically nuanced, sensory-rich prose'
        })
      : await activeUi.promptText({
          message: 'Writing Style Preferences (e.g. POV, tone, pacing, prose style):',
          defaultValue: config.writingStyle || 'Third-person limited, atmospheric, psychologically nuanced, sensory-rich prose',
          multiline: true,
          allowBack: false
        });
    if (isEscapeBack(writingStyle)) return;

    config.projectTitle = String(projectTitle || '').trim() || 'Untitled Novel';
    config.writingStyle = String(writingStyle || '').trim() || config.writingStyle;

    // Requirement 1: Stylize user writing instructions using 20B model under 100 words
    if (config.groqApiKey) {
      const styleSpinner = activeUi.spinner('Stylizing global writing instructions with 20B model (< 100 words)...').start();
      try {
        config.enhancedWritingStyle = await enhanceWritingStyleWithAi({
          projectTitle: config.projectTitle,
          writingStyle: config.writingStyle,
          groqApiKey: config.groqApiKey,
          model: config.models?.small || 'openai/gpt-oss-20b',
          baseUrl: config.groqBaseUrl || config.baseUrl
        });
        styleSpinner.succeed('Global stylized writing instructions created.');
      } catch {
        styleSpinner.warn('Using raw writing style preferences.');
        config.enhancedWritingStyle = config.writingStyle;
      }
    }

    await saveConfig(config, cwd);
    await updateInstructionsFile(cwd, {
      projectTitle: config.projectTitle,
      writingStyle: config.writingStyle,
      enhancedWritingStyle: config.enhancedWritingStyle
    });
  } else if (
    config.groqApiKey &&
    config.writingStyle &&
    (!config.enhancedWritingStyle || config.enhancedWritingStyle.trim() === config.writingStyle.trim())
  ) {
    const styleSpinner = activeUi.spinner('Stylizing global writing instructions with 20B model (< 100 words)...').start();
    try {
      const enhanced = await enhanceWritingStyleWithAi({
        projectTitle: config.projectTitle,
        writingStyle: config.writingStyle,
        groqApiKey: config.groqApiKey,
        model: config.models?.small || 'openai/gpt-oss-20b',
        baseUrl: config.groqBaseUrl || config.baseUrl
      });
      if (enhanced && enhanced.trim() && enhanced.trim() !== config.writingStyle.trim()) {
        config.enhancedWritingStyle = enhanced;
        await saveConfig(config, cwd);
        await updateInstructionsFile(cwd, {
          projectTitle: config.projectTitle,
          writingStyle: config.writingStyle,
          enhancedWritingStyle: config.enhancedWritingStyle
        });
        styleSpinner.succeed('Global stylized writing instructions created.');
      } else {
        styleSpinner.stop();
      }
    } catch {
      styleSpinner.stop();
    }
  }

  let synopsis = initialSynopsis;
  const savedSynopsis = String(config.synopsis || '').trim();
  if (!synopsis) {
    if (activeUi.isCli) {
      ensureStdinRaw();
      synopsis = await input({
        message: 'Paste or type your story premise / synopsis:',
        default: savedSynopsis || undefined
      });
    } else {
      synopsis = await activeUi.promptText({
        message: savedSynopsis
          ? 'Review or edit your saved story synopsis before initializing Story Bible:'
          : 'Paste or describe your story premise / synopsis:',
        defaultValue: savedSynopsis,
        multiline: true,
        placeholder: 'Describe your protagonist, setting, core conflict, and key turning points...'
      });
      if (isEscapeBack(synopsis)) return;
    }
  }

  if (!synopsis || !synopsis.trim()) {
    activeUi.notify('warn', 'No synopsis provided. Aborting /init.');
    return;
  }

  const normalizedSynopsis = synopsis.trim();
  if (normalizedSynopsis !== savedSynopsis) {
    config.synopsis = normalizedSynopsis;
    await saveConfig(config, cwd).catch(() => {});
  }

  // Step 0: Generate open clarifying questions using 120B model at high reasoning before Bible generation
  let authorClarifications = '';
  if (config.groqApiKey) {
    activeUi.notify('cyan', '\n  Analyzing synopsis and formulating clarifying questions (120B model)...');
    const questionsProfile = getExecutionProfile('INIT_QUESTIONS', config);
    const qSpinner = activeUi.spinner('Generating targeted open questions on premise & stakes...').start();
    let questionsDraft = '';
    try {
      const qPrompt = `Project Title: ${config.projectTitle || 'Untitled Novel'}
Thematic Tone & Setting Palette:
${config.writingStyle || 'Atmospheric, grounded, psychologically nuanced'}

Story Synopsis:
${synopsis.trim()}`;

      questionsDraft = await groqClient.chatCompletion({
        model: 'large',
        messages: [
          { role: 'system', content: GENERATE_INIT_QUESTIONS_SYSTEM_PROMPT },
          { role: 'user', content: qPrompt }
        ],
        temperature: questionsProfile.temperaturePlan,
        maxTokens: questionsProfile.maxTokens,
        reasoningEffort: questionsProfile.reasoningEffort,
        sessionId: 'init_questions',
        workflow: 'INIT_QUESTIONS'
      });
      qSpinner.succeed('Clarifying questions generated.');
    } catch (err) {
      qSpinner.warn(`Skipping open questions generation: ${err.message}`);
    }

    if (questionsDraft && questionsDraft.trim()) {
      const parsedQuestions = parseInitClarificationQuestions(questionsDraft);

      if (
        parsedQuestions.items.length > 0 &&
        activeUi.isInteractive &&
        typeof activeUi.promptClarificationStep === 'function'
      ) {
        let openedInEditor = false;
        for (let i = 0; i < parsedQuestions.items.length; i++) {
          const item = parsedQuestions.items[i];
          const stepRes = await activeUi.promptClarificationStep({
            index: i,
            total: parsedQuestions.items.length,
            scope: 'init',
            badgeLabel: 'Story Question',
            beatTitle: item.title,
            qLabel: item.qLabel,
            question: item.question,
            options: item.options || []
          });

          if (stepRes?.openInEditor) {
            openedInEditor = true;
            const prefilledMarkdown = serializeInitClarificationQuestions(
              parsedQuestions.items,
              parsedQuestions.header || `# Story Clarifications: ${config.projectTitle || 'Novel'}\nPlease provide your answers below each question. When finished, submit or save and close.`
            );
            try {
              const editRes = await activeUi.editDocument({
                kind: 'clarifications',
                title: `Story Clarifications: ${config.projectTitle || 'Novel'}`,
                content: prefilledMarkdown,
                preferredEditor: config.editor,
                helpText: 'Answer below each **Author Answer:** line, then click Submit & Continue (or Skip).'
              });
              if (editRes.submitted && editRes.content && editRes.content.trim()) {
                const reparsed = parseInitClarificationQuestions(editRes.content);
                const answered = reparsed.items.filter((q) => q.answer && q.answer.trim());
                if (answered.length > 0) {
                  authorClarifications = serializeInitClarificationQuestions(answered).trim();
                  activeUi.notify('success', `✓ Saved ${answered.length} clarification answer(s). Incorporating into Story Bible generation.`);
                } else if (editRes.content.trim() !== questionsDraft.trim()) {
                  authorClarifications = editRes.content.trim();
                  activeUi.notify('success', '✓ Author clarifications saved. Incorporating into Story Bible generation.');
                }
              }
            } catch (err) {
              activeUi.notify('warn', `Could not open editor (${err.message}). Continuing with original synopsis.`);
            }
            break;
          }

          if (stepRes?.skipAll) {
            break;
          }
          if (!stepRes?.skip && stepRes?.answer && stepRes.answer.trim()) {
            parsedQuestions.items[i].answer = stepRes.answer.trim();
          }
        }

        if (!openedInEditor) {
          const answeredItems = parsedQuestions.items.filter((q) => q.answer && q.answer.trim());
          if (answeredItems.length > 0) {
            authorClarifications = serializeInitClarificationQuestions(answeredItems).trim();
            activeUi.notify('success', `✓ Recorded ${answeredItems.length} clarification answer(s). Incorporating into Story Bible generation.`);
          } else {
            activeUi.notify('dim', 'No additional clarifications entered. Continuing with original synopsis.');
          }
        }
      } else {
        activeUi.notify('cyan', activeUi.isCli
          ? 'Opening questions in your editor for clarifications. Answer what you wish, then save and close.'
          : 'Clarifying questions opened in the Center Editor. Answer what you wish and click Submit (or Skip).');
        try {
          const editRes = await activeUi.editDocument({
            kind: 'clarifications',
            title: `Story Clarifications: ${config.projectTitle || 'Novel'}`,
            content: questionsDraft,
            preferredEditor: config.editor,
            helpText: 'Answer below each **Author Answer:** line, then click Submit & Continue (or Skip).'
          });
          if (editRes.submitted && editRes.content && editRes.content.trim() && editRes.content.trim() !== questionsDraft.trim()) {
            authorClarifications = editRes.content.trim();
            activeUi.notify('success', '✓ Author clarifications saved. Incorporating into Story Bible generation.');
          } else {
            activeUi.notify('dim', 'No additional clarifications entered. Continuing with original synopsis.');
          }
        } catch (err) {
          activeUi.notify('warn', `Could not open editor (${err.message}). Continuing with original synopsis.`);
        }
      }
    }
  }

  const bibleDir = path.join(cwd, 'story-bible');
  await fs.mkdir(bibleDir, { recursive: true });
  await ensureCondensedDirectories(cwd);

  // Step 0b: Reference Materials (Paid Tier Only)
  const isPaid = config?.apiTier === 'paid' || config?.apiTier === 'developer';
  if (isPaid) {
    await promptAndIngestReferenceMaterials({
      cwd,
      vectorStore,
      embedder,
      config,
      ui: activeUi
    });
  }

  const referenceContext = await loadReferenceMaterialsContext(cwd, config);
  if (referenceContext && isPaid) {
    activeUi.notify('cyan', 'Incorporating author reference material(s) into Story Bible generation.');
  }

  const fidelityDirective = (isPaid && referenceContext)
    ? '(Fidelity Directive: Strict zero-hallucination. Record ONLY events, factions, and constraints explicitly present in the synopsis, author clarifications, or author reference materials. For omitted categories, state "Not specified by author".)'
    : '(Fidelity Directive: Strict zero-hallucination. Record ONLY events, factions, and constraints explicitly present in the synopsis or author clarifications. For omitted categories, state "Not specified by author".)';

  const creativity = config?.generation?.creativity || config?.creativity || 'off';
  const creativityDirective = buildCreativityDirective(creativity);
  const execProfile = getExecutionProfile('INIT_OVERVIEW', config);
  const planTemp = execProfile.temperaturePlan;
  const summaryTemp = execProfile.temperatureSummaries;

  const basePromptHeader = `Project Title: ${config.projectTitle}
Thematic Tone & Setting Palette:
${config.writingStyle || 'Atmospheric, grounded, psychologically nuanced'}
(Format Directive: Maintain strictly objective, third-person archival prose. Do NOT write in first-person 'I'.)
${fidelityDirective}

Story Synopsis:
${synopsis.trim()}
${authorClarifications ? `\n<author_clarifications>\n${authorClarifications}\n</author_clarifications>` : ''}${isPaid && referenceContext ? `\n<author_reference_materials>\n${referenceContext}\n</author_reference_materials>` : ''}`;

  // STEP 1: plot-overview.md
  const overviewRes = await generateAndReviewBibleDoc({
    activeUi,
    stepLabel: '[1/4] Generating Plot Overview (story-bible/plot-overview.md)...',
    spinnerText: 'Drafting plot overview in paragraph format...',
    successText: 'Plot Overview generated.',
    failPrefix: 'Failed to generate plot overview',
    previewHeader: '--- Plot Overview Preview ---',
    itemLabel: 'Plot Overview (plot-overview.md)',
    targetPath: path.join(bibleDir, 'plot-overview.md'),
    fileName: 'plot-overview.md',
    systemPrompt: INIT_OVERVIEW_SYSTEM_PROMPT,
    buildUserPrompt: (fb) => `${basePromptHeader}\n\n${creativityDirective}${fb ? `\nRevision Feedback from author:\n${fb}` : ''}`,
    defaultFeedback: 'Please deepen the central conflict and timeline milestones.',
    planTemp,
    sessionId: 'init_overview',
    workflow: 'INIT_OVERVIEW',
    groqClient,
    config,
    cwd
  });
  if (overviewRes.aborted) return;

  const condensedOverview = await generateCondensedSummary(overviewRes.content, 'Plot Overview', groqClient, summaryTemp);

  // STEP 2: characters.md
  const charactersRes = await generateAndReviewBibleDoc({
    activeUi,
    stepLabel: '[2/4] Generating Characters (story-bible/characters.md)...',
    spinnerText: 'Drafting character profiles in paragraph format...',
    successText: 'Character profiles generated.',
    failPrefix: 'Failed to generate characters',
    previewHeader: '--- Characters Preview ---',
    itemLabel: 'Characters (characters.md)',
    targetPath: path.join(bibleDir, 'characters.md'),
    fileName: 'characters.md',
    systemPrompt: INIT_CHARACTERS_SYSTEM_PROMPT,
    buildUserPrompt: (fb) => `${basePromptHeader}\n\n<condensed_plot_overview>\n${condensedOverview}\n</condensed_plot_overview>\n\n${creativityDirective}${fb ? `\nRevision Feedback from author:\n${fb}` : ''}`,
    defaultFeedback: 'Please sharpen motivations and character voices.',
    planTemp,
    sessionId: 'init_characters',
    workflow: 'INIT_CHARACTERS',
    groqClient,
    config,
    cwd
  });
  if (charactersRes.aborted) return;

  const condensedCharacters = await generateCondensedSummary(charactersRes.content, 'Character Cast', groqClient, summaryTemp);

  // STEP 3: locations.md
  const locationsRes = await generateAndReviewBibleDoc({
    activeUi,
    stepLabel: '[3/4] Generating Locations (story-bible/locations.md)...',
    spinnerText: 'Drafting setting and location descriptions in paragraph format...',
    successText: 'Locations generated.',
    failPrefix: 'Failed to generate locations',
    previewHeader: '--- Locations Preview ---',
    itemLabel: 'Locations (locations.md)',
    targetPath: path.join(bibleDir, 'locations.md'),
    fileName: 'locations.md',
    systemPrompt: INIT_LOCATIONS_SYSTEM_PROMPT,
    buildUserPrompt: (fb) => `${basePromptHeader}\n\n<condensed_narrative_context>\n${condensedOverview}\n</condensed_narrative_context>\n\n<key_character_roster>\n${condensedCharacters}\n</key_character_roster>\n\n${creativityDirective}${fb ? `\nRevision Feedback from author:\n${fb}` : ''}`,
    defaultFeedback: 'Please enhance sensory texture and atmospheric tone.',
    planTemp,
    sessionId: 'init_locations',
    workflow: 'INIT_LOCATIONS',
    groqClient,
    config,
    cwd
  });
  if (locationsRes.aborted) return;

  const condensedLocations = await generateCondensedSummary(locationsRes.content, 'Locations', groqClient, summaryTemp);

  // STEP 4: world-and-lore.md
  const worldRes = await generateAndReviewBibleDoc({
    activeUi,
    stepLabel: '[4/4] Generating World & Lore (story-bible/world-and-lore.md)...',
    spinnerText: 'Drafting world rules, magic/tech, and historical lore in paragraph format...',
    successText: 'World & Lore generated.',
    failPrefix: 'Failed to generate world and lore',
    previewHeader: '--- World & Lore Preview ---',
    itemLabel: 'World & Lore (world-and-lore.md)',
    targetPath: path.join(bibleDir, 'world-and-lore.md'),
    fileName: 'world-and-lore.md',
    systemPrompt: INIT_WORLD_LORE_SYSTEM_PROMPT,
    buildUserPrompt: (fb) => `${basePromptHeader}\n\n<condensed_narrative_context>\n${condensedOverview}\n</condensed_narrative_context>\n\n<key_locations_summary>\n${condensedLocations}\n</key_locations_summary>\n\n${creativityDirective}${fb ? `\nRevision Feedback from author:\n${fb}` : ''}`,
    defaultFeedback: 'Please clarify canon rules and societal dynamics.',
    planTemp,
    sessionId: 'init_world_lore',
    workflow: 'INIT_WORLD_LORE',
    groqClient,
    config,
    cwd
  });
  if (worldRes.aborted) return;

  // STEP 4b: Lightweight cross-file Story Bible consistency audit
  if (config.groqApiKey && typeof groqClient?.jsonCompletion === 'function') {
    const auditSpinner = activeUi.spinner('Auditing cross-file Story Bible consistency...').start();
    try {
      const auditRes = await groqClient.jsonCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: INIT_CONSISTENCY_AUDIT_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `AUTHOR SYNOPSIS:\n${synopsis.trim()}\n\n--- plot-overview.md ---\n${overviewRes.content.slice(0, 2600)}\n\n--- characters.md ---\n${charactersRes.content.slice(0, 2600)}\n\n--- locations.md ---\n${locationsRes.content.slice(0, 1800)}\n\n--- world-and-lore.md ---\n${worldRes.content.slice(0, 2400)}`
          }
        ],
        temperature: 0.1,
        maxTokens: 1024,
        reasoningEffort: 'low',
        sessionId: 'init_consistency_audit',
        workflow: 'INIT_CONSISTENCY_AUDIT'
      });
      const auditIssues = Array.isArray(auditRes?.issues) ? auditRes.issues.filter((i) => i && i.description) : [];
      if (auditIssues.length === 0) {
        auditSpinner.succeed('Cross-file Story Bible consistency check passed.');
      } else {
        auditSpinner.warn(`Cross-file audit flagged ${auditIssues.length} potential contradiction(s).`);
        activeUi.emitMeta('critic_report', {
          kind: 'bible_consistency',
          passed: false,
          severity: auditIssues.some((i) => i.severity === 'major') ? 'major' : 'minor',
          issues: auditIssues
        });
        const formatted = auditIssues
          .map((iss, i) => `  ${i + 1}. [${(iss.severity || 'minor').toUpperCase()}] (${(iss.files || []).join(', ')}) ${iss.description}${iss.fixSuggestion ? ` → Fix: ${iss.fixSuggestion}` : ''}`)
          .join('\n');
        activeUi.notify('warn', `\n⚠ Story Bible cross-file consistency warnings:\n${formatted}\n  Review or edit the flagged files in story-bible/ before planning Chapter 1.\n`);
      }
    } catch (err) {
      auditSpinner.warn(`Cross-file consistency audit skipped: ${err.message}`);
    }
  }

  // STEP 4c: Deterministically cross-tag all 4 Story Bible files with exact canonical @tags (0 tokens)
  try {
    const coreRecords = [
      { filePath: 'story-bible/plot-overview.md', abs: path.join(bibleDir, 'plot-overview.md'), content: overviewRes.content },
      { filePath: 'story-bible/characters.md', abs: path.join(bibleDir, 'characters.md'), content: charactersRes.content },
      { filePath: 'story-bible/locations.md', abs: path.join(bibleDir, 'locations.md'), content: locationsRes.content },
      { filePath: 'story-bible/world-and-lore.md', abs: path.join(bibleDir, 'world-and-lore.md'), content: worldRes.content }
    ];
    const index = buildEntityTagIndex(coreRecords.map((r) => ({ filePath: r.filePath, content: r.content })));
    for (const rec of coreRecords) {
      const tagged = normalizeAndAutoTagText(rec.content, index, {
        filePath: rec.filePath,
        removeLegacyBoilerplate: true,
        stripUnresolvedTags: true
      });
      if (tagged.changed) {
        await createBackup(rec.abs, cwd);
        await fs.writeFile(rec.abs, `${tagged.text.trim()}\n`, 'utf8');
      }
    }
  } catch {}

  // STEP 5: Finalize and Index
  const storySoFarPath = path.join(cwd, '.condensed', 'story-so-far.md');
  try {
    await fs.writeFile(storySoFarPath, '# Story So Far\n\n(No chapters written yet.)\n', { flag: 'wx' });
  } catch {}

  activeUi.notify('success', '\n  🎉 Successfully initialized all 4 Story Bible files in story-bible/!');

  const syncSpinner = activeUi.spinner('Indexing Story Bible into LanceDB...').start();
  try {
    const syncRes = await syncAllFiles({ cwd, vectorStore, embedder, config });
    syncSpinner.succeed(`Indexed ${syncRes.indexedCount} chunks into local hybrid RAG.`);
    activeUi.emitMeta('files_changed', {
      paths: [
        'story-bible/plot-overview.md',
        'story-bible/characters.md',
        'story-bible/locations.md',
        'story-bible/world-and-lore.md',
        '.condensed/story-so-far.md'
      ]
    });
  } catch (err) {
    syncSpinner.fail(`Failed to index: ${err.message}`);
  }
}
