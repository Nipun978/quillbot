import readline from 'node:readline/promises';
import { select, input as promptInput } from '@inquirer/prompts';
import { createPrompt, useState, useKeypress, isEnterKey } from '@inquirer/core';
import chalk from 'chalk';
import { printHelp, printBanner, createSpinner, renderQuotaDashboard } from './renderer.js';
import { loadState } from '../config/stateManager.js';
import { runInitProjectWorkflow } from '../workflows/initProject.js';
import { runBibleQuery } from '../workflows/chatBible.js';
import { runPlanChapterWorkflow } from '../workflows/planChapter.js';
import { runWriteChapterWorkflow } from '../workflows/writeChapter.js';
import { runExportWorkflow } from '../workflows/exportManuscript.js';
import { runAutonomousAgent } from '../workflows/autonomousAgent.js';
import { runButterflyCheck, saveButterflyReport, formatButterflyMarkdownReport } from '../workflows/butterflyEngine.js';
import { syncAllFiles, getTrackedFiles } from '../rag/fileSync.js';
import { maskSecret } from '../config/keyVault.js';
import { getEffectiveTierPolicy, TIER_SIMULATION_MODES } from '../llm/tierPolicy.js';
import { validateAndSaveConfigUpdate } from '../config/configManager.js';
import { enableStdinProtection, ensureStdinRaw } from './ttyManager.js';
import { navInput, navSelect, isEscapeBack, isEscapeKey, ESCAPE_BACK } from './navPrompt.js';

export const SLASH_COMMANDS = [
  '/init',
  '/bible',
  '/plan',
  '/write',
  '/butterfly',
  '/export',
  '/archive',
  '/load',
  '/new',
  '/sync',
  '/config',
  '/status',
  '/help',
  '/exit'
];

export function completer(line) {
  if (line.startsWith('/')) {
    const hits = SLASH_COMMANDS.filter((c) => c.startsWith(line));
    return [hits.length ? hits : SLASH_COMMANDS, line];
  }
  return [[], line];
}

export async function showSlashCommandMenu() {
  ensureStdinRaw();

  const choices = [
    { name: `${chalk.bold.cyan('/write')}    ${chalk.dim('—')} Write or edit chapter beat-by-beat`, value: '/write' },
    { name: `${chalk.bold.cyan('/butterfly')} ${chalk.dim('—')} Audit cross-chapter ripple conflicts via .condensed/`, value: '/butterfly' },
    { name: `${chalk.bold.cyan('/plan')}     ${chalk.dim('—')} Plan or edit chapter beats (full chapter or single beat)`, value: '/plan' },
    { name: `${chalk.bold.cyan('/bible')}    ${chalk.dim('—')} Story Bible canon (query, create, edit, list, save)`, value: '/bible' },
    { name: `${chalk.bold.cyan('/export')}   ${chalk.dim('—')} Export chapter, range (e.g. 1-3), or manuscript`, value: '/export' },
    { name: `${chalk.bold.cyan('/status')}   ${chalk.dim('—')} View active chapter, beat, and novel statistics`, value: '/status' },
    { name: `${chalk.bold.cyan('/sync')}     ${chalk.dim('—')} Manually trigger incremental sync to LanceDB`, value: '/sync' },
    { name: `${chalk.bold.cyan('/config')}   ${chalk.dim('—')} View or update Quillbot configuration wizard`, value: '/config' },
    { name: `${chalk.bold.cyan('/init')}     ${chalk.dim('—')} Seed Story Bible from a synopsis`, value: '/init' },
    { name: `${chalk.bold.cyan('/new')}      ${chalk.dim('—')} Start fresh session (auto-archives existing)`, value: '/new' },
    { name: `${chalk.bold.cyan('/load')}     ${chalk.dim('—')} Restore an archived conversation session`, value: '/load' },
    { name: `${chalk.bold.cyan('/archive')}  ${chalk.dim('—')} Archive active conversation & empty current.json`, value: '/archive' },
    { name: `${chalk.bold.cyan('/help')}     ${chalk.dim('—')} Display command reference & dropdown guide`, value: '/help' },
    { name: `${chalk.bold.red('/exit')}     ${chalk.dim('—')} Exit Quillbot`, value: '/exit' },
    { name: chalk.dim('← Cancel / Back to conversation'), value: '__cancel__' }
  ];

  try {
    const res = await navSelect({
      message: 'Choose a command from the menu:',
      choices
    });
    if (isEscapeBack(res) || res === '__cancel__') {
      return '__cancel__';
    }
    return res;
  } catch (err) {
    if (err.name === 'ExitPromptError') {
      return '__cancel__';
    }
    throw err;
  }
}

export async function resolveCommandArguments(selected, cwd) {
  ensureStdinRaw();

  if (selected === '/plan') {
    const state = await loadState(cwd);
    let ch = String(state.activeChapter || 1);
    let beat = '';
    let step = 0;
    let chEdited = false;

    while (step >= 0 && step <= 1) {
      if (step === 0) {
        if (!process.stdin.isTTY) {
          step++;
          continue;
        }
        const ans = await navInput({
          message: 'Enter chapter number to plan:',
          default: ch,
          prefill: chEdited ? 'editable' : 'tab'
        });
        if (isEscapeBack(ans)) {
          return '__cancel__';
        }
        ch = (ans || ch).trim();
        chEdited = true;
        step++;
      } else if (step === 1) {
        if (!process.stdin.isTTY) {
          break;
        }
        const ans = await navInput({
          message: 'Target Beat number (press Enter to plan/edit whole chapter, or enter beat number e.g. 1, 2, or "add"):',
          default: beat,
          prefill: beat ? 'editable' : 'tab'
        });
        if (isEscapeBack(ans)) {
          step--;
          continue;
        }
        beat = (ans || '').trim();
        break;
      }
    }

    if (beat) {
      return `/plan ${ch.trim()} ${beat.trim()}`;
    }
    return `/plan ${ch.trim()}`;
  } else if (selected === '/write') {
    const state = await loadState(cwd);
    let ch = String(state.activeChapter || 1);
    let beat = '';
    let step = 0;
    let chEdited = false;

    while (step >= 0 && step <= 1) {
      if (step === 0) {
        if (!process.stdin.isTTY) {
          step++;
          continue;
        }
        const ans = await navInput({
          message: 'Enter chapter number to write:',
          default: ch,
          prefill: chEdited ? 'editable' : 'tab'
        });
        if (isEscapeBack(ans)) {
          return '__cancel__';
        }
        ch = (ans || ch).trim();
        chEdited = true;
        step++;
      } else if (step === 1) {
        if (!process.stdin.isTTY) {
          break;
        }
        const ans = await navInput({
          message: 'Target Beat number (press Enter to write in sequence / auto-resume, or enter beat number e.g. 1 to edit):',
          default: beat,
          prefill: beat ? 'editable' : 'tab'
        });
        if (isEscapeBack(ans)) {
          step--;
          continue;
        }
        beat = (ans || '').trim();
        break;
      }
    }

    if (beat) {
      return `/write ${ch.trim()} ${beat.trim()}`;
    }
    return `/write ${ch.trim()}`;
  } else if (selected === '/export') {
    let scope = '';
    let format = 'md';
    let sceneBreaks = false;
    let step = 0;

    while (step >= 0 && step <= 2) {
      if (step === 0) {
        if (!process.stdin.isTTY) {
          break;
        }
        const ans = await navInput({
          message: 'Enter chapter number or range to export (e.g. 1, 1-3, or press Enter for all):',
          default: scope,
          prefill: scope ? 'editable' : 'tab'
        });
        if (isEscapeBack(ans)) {
          return '__cancel__';
        }
        scope = (ans || '').trim();
        step++;
      } else if (step === 1) {
        if (!process.stdin.isTTY) {
          break;
        }
        const ans = await navSelect({
          message: 'Select export format:',
          choices: [
            { name: 'Markdown (.md) — Complete formatted manuscript', value: 'md' },
            { name: 'Plain Text (.txt) — Clean plain text manuscript', value: 'txt' }
          ],
          default: format
        });
        if (isEscapeBack(ans)) {
          step--;
          continue;
        }
        format = ans || 'md';
        step++;
      } else if (step === 2) {
        if (!process.stdin.isTTY) {
          break;
        }
        const ans = await navSelect({
          message: 'Insert * * * scene breaks between beats?',
          choices: [
            { name: 'No — continuous prose paragraphs', value: 'no' },
            { name: 'Yes — insert * * * scene breaks between beats', value: 'yes' }
          ],
          default: sceneBreaks ? 'yes' : 'no'
        });
        if (isEscapeBack(ans)) {
          step--;
          continue;
        }
        sceneBreaks = ans === 'yes';
        break;
      }
    }

    const scopePart = scope && scope.trim() ? scope.trim() : 'all';
    const formatFlag = format === 'txt' ? ' txt' : '';
    const breaksFlag = sceneBreaks ? ' --scene-breaks' : '';
    return `/export ${scopePart}${formatFlag}${breaksFlag}`;
  } else if (selected === '/bible') {
    return '/bible';
  }

  return selected;
}

export const replInputPrompt = createPrompt((config, done) => {
  const [value, setValue] = useState('');

  useKeypress((key, rl) => {
    // Esc handling: clear line if has text, otherwise no-op
    if (isEscapeKey(key)) {
      const currentBuf = rl.line !== undefined ? rl.line : value;
      if (currentBuf && currentBuf.length > 0) {
        rl.clearLine(0);
        setValue('');
      }
      return;
    }

    const currentBuf = rl.line !== undefined ? rl.line : value;
    const isSlash = currentBuf.startsWith('/') || (value === '' && (key.sequence?.startsWith('/') || key.name === 'slash'));
    // Trigger command dropdown menu only when '/' starts the command input (not mid-sentence like 'and/or')
    if (isSlash) {
      done({ isSlashMenu: true });
      return;
    }

    if (isEnterKey(key)) {
      const finalInput = (rl.line !== undefined && rl.line !== '') ? rl.line : value;
      // If user submitted an input starting with '/', intercept and trigger command dropdown menu
      if (finalInput.trim().startsWith('/')) {
        done({ isSlashMenu: true });
        return;
      }
      done({ input: finalInput.trim() });
      return;
    }

    if (key.name === 'backspace') {
      setValue(rl.line !== undefined ? rl.line : value.slice(0, -1));
    } else if (key.sequence && key.sequence.length === 1 && !key.ctrl && !key.meta) {
      setValue(rl.line !== undefined ? rl.line : (value + key.sequence));
    } else if (rl.line !== undefined) {
      setValue(rl.line);
    }
  });

  const promptPrefix = chalk.bold.hex('#7C3AED')('quillbot') + chalk.dim(' > ');
  return `${promptPrefix}${value}`;
});

export async function readReplInput(promptText) {
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      completer
    });
    return rl.question(promptText).then((ans) => {
      rl.close();
      return { input: ans };
    });
  }

  ensureStdinRaw();

  try {
    return await replInputPrompt({});
  } catch (err) {
    if (err.name === 'ExitPromptError') {
      console.log(chalk.cyan('\nExiting Quillbot. Happy writing!'));
      process.exit(0);
    }
    throw err;
  }
}


export async function startRepl({
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  watcher
}) {
  enableStdinProtection();
  printBanner();
  console.log(chalk.dim('Press ') + chalk.bold.cyan('/') + chalk.dim(' anytime for commands, or ask any question directly to search all project files.\n'));

  let running = true;

  while (running) {
    try {
      ensureStdinRaw();

      const promptText = chalk.bold.hex('#7C3AED')('quillbot') + chalk.dim(' > ');
      const readResult = await readReplInput(promptText);

      let input = '';
      const rawTrimmed = (readResult.input || '').trim();

      // Whenever slash is entered (or input starts with '/'), ALWAYS route to dropdown menu
      if (readResult.isSlashMenu || rawTrimmed.startsWith('/')) {
        const selected = await showSlashCommandMenu();
        if (selected === '__cancel__') {
          continue;
        }
        input = await resolveCommandArguments(selected, cwd);
        if (input === '__cancel__') {
          continue;
        }
      } else {
        input = rawTrimmed;
      }

      if (!input) continue;

      // Handle Exit
      if (input === '/exit' || input.toLowerCase() === 'exit' || input === '/quit' || input.toLowerCase() === 'quit') {
        console.log(chalk.cyan('\nExiting Quillbot. Happy writing!'));
        running = false;
        break;
      }

      // Handle Help
      if (input === '/help') {
        printHelp();
        continue;
      }

      // Handle deprecated /chat
      if (input === '/chat' || input.startsWith('/chat ')) {
        console.log(chalk.yellow('\n/chat has been deprecated. Type your question directly without a slash command to search all project sources, or use /bible to query Story Bible files.\n'));
        continue;
      }

      // Handle Status
      if (input === '/status') {
        const state = await loadState(cwd);
        const tracked = await getTrackedFiles(cwd, config);
        let rowCount = 0;
        try {
          if (vectorStore.table) {
            rowCount = await vectorStore.table.countRows();
          }
        } catch {}

        console.log(chalk.bold.cyan('\n  Quillbot Novel Status:'));
        console.log(`  Project Title:      ${chalk.green(config.projectTitle || 'Untitled Novel')}`);
        console.log(`  Writing Style:      ${chalk.green(config.writingStyle || 'Default')}`);
        if (config.enhancedWritingStyle) {
          console.log(`  Enhanced Style:     ${chalk.green('Active (AI-Enhanced Guide incorporated)')}`);
        }
        const reasoningEffort = config.generation?.defaultReasoningEffort || 'medium';
        console.log(`  Reasoning Effort:   ${chalk.green(reasoningEffort.toUpperCase())}`);
        console.log(`  Planning Mode:      ${chalk.green('balanced (0.1)')} (Write Fidelity: STRICT ZERO-INVENTION | Write temp: 0.3)`);
        console.log(`  Active Chapter:     ${chalk.green(state.activeChapter || 1)}`);
        console.log(`  Active Beat:        ${chalk.green(state.activeBeat || 1)}`);
        console.log(`  Active Session:     ${chalk.green(conversationMgr.current?.id || 'none')}`);
        console.log(`  Tracked Files:      ${chalk.green(tracked.length)}`);
        console.log(`  LanceDB Chunks:     ${chalk.green(rowCount)}`);
        console.log(`  Ollama Model:       ${chalk.green(config.ollama?.embeddingModel)}`);
        console.log(`  Groq Model (Small): ${chalk.green(config.models?.small)}`);
        console.log(`  Groq Model (Large): ${chalk.green(config.models?.large)}\n`);
        if (groqClient?.quotaManager) {
          const dashboardData = await groqClient.quotaManager.getDashboardData(cwd);
          renderQuotaDashboard(dashboardData);
        }
        continue;
      }

      // Handle Sync
      if (input === '/sync') {
        const spinner = createSpinner('Running incremental sync to LanceDB...').start();
        try {
          const res = await syncAllFiles({ cwd, vectorStore, embedder, config });
          if (res.omittedCount > 0) {
            spinner.succeed(`Sync complete. Indexed ${res.indexedCount} chunks, removed ${res.deletedCount} deleted, omitted ${res.omittedCount} non-free file(s).`);
            console.log(chalk.yellow(`\n[Free Tier] Omitted ${res.omittedCount} file(s) not intended for free tier (references/external notes):`));
            for (const f of res.omittedFiles) {
              console.log(chalk.dim(`  - ${f}`));
            }
            console.log(chalk.dim('Upgrade to paid tier to index external references and custom lore.\n'));
          } else {
            spinner.succeed(`Sync complete. Indexed ${res.indexedCount} chunks, removed ${res.deletedCount} deleted.`);
          }
        } catch (err) {
          spinner.fail(`Sync error: ${err.message}`);
        }
        continue;
      }

      // Handle Tier Simulation Switch (/tier [off|free|paid])
      if (input === '/tier' || input.startsWith('/tier ')) {
        const arg = input.slice(5).trim().toLowerCase();
        if (!arg) {
          const policy = getEffectiveTierPolicy(config);
          console.log(chalk.bold.cyan(`\n  Tier Simulation: ${policy.mode} (${policy.label})`));
          console.log(chalk.dim('  Usage: /tier off | /tier free | /tier paid\n'));
        } else if (!TIER_SIMULATION_MODES.includes(arg)) {
          console.log(chalk.yellow(`  Invalid mode "${arg}". Expected: off, free, or paid.`));
        } else {
          const saved = await validateAndSaveConfigUpdate(cwd, { tierSimulation: arg, skipProbe: true, allowNoKeys: true });
          Object.assign(config, saved.config);
          groqClient.updateConfig(config);
          vectorStore?.updateConfig?.(config);
          console.log(chalk.green(`  Tier Simulation switched to: ${arg} (${getEffectiveTierPolicy(config).label})`));
        }
        continue;
      }

      // Handle Cost / Usage Summary (/cost)
      if (input === '/cost' || input === '/usage') {
        const ledger = groqClient?.usageLedger;
        if (ledger) {
          const summary = await ledger.getSummary(config, cwd);
          const fmt = (n) => `$${(Number(n) || 0).toFixed(4)}`;
          console.log(chalk.bold.cyan('\n  Estimated Usage Cost:'));
          console.log(`  Session:       ${chalk.green(fmt(summary.session.costUsd))} (${summary.session.totalTokens.toLocaleString()} tokens, ${summary.session.requests} req)`);
          console.log(`  Today (${summary.todayKey}): ${chalk.green(fmt(summary.today.costUsd))} (${summary.today.totalTokens.toLocaleString()} tokens, ${summary.today.requests} req)`);
          console.log(`  Project Total: ${chalk.green(fmt(summary.totals.costUsd))} (${summary.totals.totalTokens.toLocaleString()} tokens, ${summary.totals.requests} req)\n`);
        } else {
          console.log(chalk.dim('  Usage ledger not initialized.'));
        }
        continue;
      }

      // Handle Config
      if (input === '/config') {
        const maskedConfig = {
          ...config,
          groqApiKey: maskSecret(config?.groqApiKey || '')
        };
        console.log(chalk.bold.cyan('\nCurrent Configuration:'));
        console.log(JSON.stringify(maskedConfig, null, 2));
        const { runOnboardingWizard } = await import('../config/configManager.js');
        const updated = await runOnboardingWizard(cwd);
        Object.assign(config, updated);
        groqClient.updateConfig(config);
        embedder.updateConfig(config);
        vectorStore?.updateConfig?.(config);
        reranker?.updateConfig?.(config);
        continue;
      }

      // Handle Archive Session
      if (input === '/archive') {
        await conversationMgr.archiveCurrentAndReset();
        continue;
      }

      // Handle Load Session
      if (input === '/load') {
        await conversationMgr.loadSessionPrompt();
        continue;
      }

      // Handle New Session
      if (input === '/new') {
        await conversationMgr.startNewSession();
        continue;
      }

      // Handle Init
      if (input.startsWith('/init')) {
        await runInitProjectWorkflow({ cwd, groqClient, vectorStore, embedder, config });
        continue;
      }

      // Handle Bible (strictly Story Bible files & management)
      if (input.startsWith('/bible')) {
        const query = input.slice(6).trim();
        await runBibleQuery({
          query,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config
        });
        continue;
      }

      // Handle Plan
      if (input.startsWith('/plan')) {
        const arg = input.slice(5).trim();
        await runPlanChapterWorkflow({
          chapterArg: arg,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config
        });
        continue;
      }

      // Handle Write
      if (input.startsWith('/write')) {
        const arg = input.slice(6).trim();
        await runWriteChapterWorkflow({
          chapterArg: arg,
          cwd,
          groqClient,
          vectorStore,
          embedder,
          reranker,
          conversationMgr,
          config
        });
        continue;
      }

      // Handle Butterfly Engine
      if (input.startsWith('/butterfly')) {
        const arg = input.slice(10).trim();
        const parts = arg.split(/\s+/).filter(Boolean);
        const state = await loadState(cwd);
        const ch = parseInt(parts[0], 10) || state.activeChapter || 1;
        const b = parseInt(parts[1], 10) || state.activeBeat || 1;
        const fileType = parts.includes('plan') ? 'plan' : 'chapter';
        const spin = createSpinner(`Running Butterfly Check from Ch ${ch} Beat ${b} (${fileType})...`).start();
        try {
          const res = await runButterflyCheck({
            cwd,
            editedChapter: ch,
            editedBeat: b,
            fileType,
            groqClient,
            config,
            vectorStore,
            embedder,
            onProgress: (evt) => {
              if (evt.message) spin.text = evt.message;
            }
          });
          spin.succeed(`Butterfly Check complete: ${res.issues.length} issue(s) across ${res.wavesScanned} wave(s).`);
          console.log(formatButterflyMarkdownReport(res));
          if (res.issues.length > 0) {
            const saved = await saveButterflyReport(cwd, res);
            console.log(chalk.dim(`Saved report to ${saved.relativePath}\n`));
          }
        } catch (err) {
          spin.fail(`Butterfly Check failed: ${err.message}`);
        }
        continue;
      }

      // Handle Export
      if (input.startsWith('/export')) {
        const arg = input.slice(7).trim();
        await runExportWorkflow({
          arg,
          cwd,
          config
        });
        continue;
      }

      // Default free text (no slash command) -> autonomous agent (Plan -> Verify -> Execute or Hybrid RAG Q&A)
      await runAutonomousAgent({
        message: input,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        conversationMgr,
        config
      });
    } catch (err) {
      if (err.name === 'ExitPromptError') {
        // User pressed Ctrl+C inside inquirer prompt
        console.log('\n');
        continue;
      }
      console.error(chalk.red(`\nCommand error: ${err.message || err}\n`));
    }
  }

  if (watcher) {
    try {
      await watcher.close();
    } catch {}
  }
}
