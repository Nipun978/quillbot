import { marked } from 'marked';
import { markedTerminal } from 'marked-terminal';
import chalk from 'chalk';
import ora from 'ora';

marked.use(
  markedTerminal({
    width: 90,
    reflowText: true,
    showSectionPrefix: false,
    tab: 2
  })
);

export function renderMarkdown(markdownText = '') {
  if (!markdownText) return '';
  try {
    return marked(markdownText);
  } catch {
    return markdownText;
  }
}

export function printMarkdown(markdownText = '') {
  const rendered = renderMarkdown(markdownText);
  console.log(rendered);
}

/**
 * Formats a single line of LLM output into clean, human-readable terminal text
 * without raw markdown symbols (#, **, backticks, etc.).
 */
export function formatReadableLine(line = '') {
  const trimmed = line.trim();
  if (/^```/.test(trimmed)) return '';
  if (/^[-*_]{3,}$/.test(trimmed)) return chalk.dim('  ────────────────────────────────────────');

  // Convert markdown headings (# Heading) to clean bold cyan headers
  const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/);
  if (headingMatch) {
    const cleanHeading = headingMatch[1]
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/__(.+?)__/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    return chalk.bold.cyan(cleanHeading);
  }

  let out = line;
  // Normalize markdown * or + list bullets to clean dashes
  out = out.replace(/^(\s*)[*+]\s+/, '$1- ');
  // Render **bold** and __bold__ cleanly using terminal bold without asterisks
  out = out.replace(/\*\*(.+?)\*\*/g, (_, inner) => chalk.bold(inner));
  out = out.replace(/__(.+?)__/g, (_, inner) => chalk.bold(inner));
  // Strip single-asterisk italics (*text*) while leaving list bullets intact
  out = out.replace(/(?<!\*)\*([^\s*][^*]*?)\*(?!\*)/g, '$1');
  // Strip inline code backticks
  out = out.replace(/`([^`]+)`/g, '$1');

  return out;
}

/**
 * Line-buffered stream printer that renders LLM responses incrementally
 * in clean, easy-to-read formatting as each line completes.
 */
export function createReadableStreamPrinter(writeFn = (str) => process.stdout.write(str)) {
  let buffer = '';
  return {
    push(delta = '') {
      if (!delta) return;
      buffer += delta;
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        writeFn(`${formatReadableLine(rawLine)}\n`);
      }
    },
    flush() {
      if (buffer.length > 0) {
        writeFn(formatReadableLine(buffer));
        buffer = '';
      }
    }
  };
}

export function printBanner() {
  console.log(chalk.bold.hex('#7C3AED')(`
   ___        _ _ _ _           _   
  / _ \\ _   _(_) | | |__   ___ | |_ 
 | | | | | | | | | | '_ \\ / _ \\| __|
 | |_| | |_| | | | | |_) | (_) | |_ 
  \\__\\_\\\\__,_|_|_|_|_.__/ \\___/ \\__|
`));
  console.log(chalk.cyan.bold('  Turn-Based Interactive Story Writing Agent'));
  console.log(chalk.dim('  Local Hybrid RAG (LanceDB + Ollama) & Groq Cloud Inference\n'));
}

export function printHelp() {
  console.log(chalk.bold.cyan('\n  Quillbot Interactive Command Reference:'));
  console.log(chalk.dim('  Press "/" at the prompt to open the command menu, or type any question directly to search all project files.\n'));
  const commands = [
    ['/write', 'Write or edit beats sequentially or targeted beat-by-beat'],
    ['/butterfly', 'Audit cross-chapter continuity ripples from a chapter & beat'],
    ['/plan', 'Plan or revise chapter beats, or add new beats'],
    ['/bible', 'Query Story Bible canon files, or create/edit/list/save lore'],
    ['/export', 'Export specific chapter, range (e.g. 1-3), or entire manuscript'],
    ['/status', 'View active chapter, beat, tracked files, and chunk counts'],
    ['/sync', 'Manually trigger incremental file sync to local hybrid index'],
    ['/config', 'Launch interactive onboarding & settings wizard'],
    ['/init', 'Seed Story Bible from a synopsis or story in a nutshell'],
    ['/new', 'Start fresh conversation session (auto-archives existing)'],
    ['/load', 'Restore an archived conversation session from dropdown'],
    ['/archive', 'Archive current conversation session to disk'],
    ['/help', 'Display this interactive command guide'],
    ['/exit', 'Gracefully save and exit Quillbot']
  ];

  for (const [cmd, desc] of commands) {
    console.log(`  ${chalk.cyan(cmd.padEnd(14))} ${chalk.white(desc)}`);
  }
  console.log('');
}

export function createSpinner(text) {
  return ora({
    text: chalk.dim(text),
    color: 'magenta',
    spinner: 'dots'
  });
}

export function renderQuotaDashboard(dashboardData) {
  if (!dashboardData) {
    return;
  }

  console.log(chalk.bold.cyan('  Daily Usage Status:'));
  const tierName = dashboardData.isPaid ? 'Developer Plan (Pay-As-You-Go)' : 'Free Plan';
  console.log(`  Account Tier:       ${chalk.green(tierName)}`);

  const pct = Number.isFinite(dashboardData.dailyRemainingPct) ? Math.max(0, Math.min(100, Math.round(dashboardData.dailyRemainingPct))) : 100;
  const barWidth = 20;
  const filled = Math.round((pct / 100) * barWidth);
  const bar = `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, barWidth - filled))}`;
  const colorFn = pct > 50 ? chalk.green : pct > 20 ? chalk.yellow : chalk.red;

  if (dashboardData.isUncapped || dashboardData.isPaid) {
    console.log(`  Daily Usage Left:   ${chalk.green(`[${bar}] ${pct}%`)} ${chalk.dim('(Pay-As-You-Go / Uncapped)')}\n`);
  } else {
    console.log(`  Daily Usage Left:   ${colorFn(`[${bar}] ${pct}%`)}\n`);
  }
}
