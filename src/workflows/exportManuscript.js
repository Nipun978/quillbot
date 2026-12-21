import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { ensureStdinRaw } from '../ui/ttyManager.js';
import { resolveUiAdapter, isEscapeBack } from '../ui/uiAdapter.js';

/**
 * Extracts chapter title from plan.md content or falls back to 'Chapter N'
 */
export function extractChapterTitle(planContent = '', chapterNum = 1) {
  if (!planContent) return `Chapter ${chapterNum}`;
  const match = planContent.match(/^#\s*Chapter\s+\d+\s*[:\-–—]\s*(.+)$/im);
  if (match && match[1].trim()) {
    return match[1].trim();
  }
  return `Chapter ${chapterNum}`;
}

/**
 * Cleans chapter.md prose by stripping beat comments, generic headers,
 * and normalizing paragraph spacing or inserting scene breaks.
 */
export function cleanChapterProse(rawContent = '', { useSceneBreaks = false } = {}) {
  if (!rawContent || !rawContent.trim()) return '';

  // 1. Strip generic placeholder or redundant chapter title headers at the top of chapter.md
  let cleaned = rawContent
    .replace(/^#\s+Chapter\s+(?:Manuscript|\d+(?:\s*:[^\n]*)?)\s*/im, '')
    .trim();

  // 2. Separate beats and clean spacing
  const beatParts = cleaned
    .split(/<!--\s*BEAT\s+\d+\s*-->/gi)
    .map((part) => part.trim())
    .filter(Boolean);

  if (beatParts.length === 0) {
    // If no beat markers were present, simply clean whatever prose exists
    cleaned = cleaned.replace(/<!--\s*BEAT\s+\d+\s*-->/gi, '').trim();
    return cleaned.replace(/\n{3,}/g, '\n\n');
  }

  const separator = useSceneBreaks ? '\n\n* * *\n\n' : '\n\n';
  return beatParts.join(separator).replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Computes word count of a given text
 */
export function countWords(text = '') {
  if (!text || !text.trim()) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Sanitizes project title for safe filesystem output
 */
export function sanitizeTitle(title = 'novel') {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'novel';
}

/**
 * Assembles full manuscript string in Markdown or Plain Text
 */
export function assembleManuscript({
  projectTitle = 'Untitled Novel',
  chapters = [],
  isTxt = false
}) {
  if (isTxt) {
    const separatorLine = '='.repeat(Math.max(projectTitle.length, 30));
    let doc = `${projectTitle.toUpperCase()}\n${separatorLine}\n\n`;

    const chapterBlocks = chapters.map((ch) => {
      const heading = `CHAPTER ${ch.num}: ${ch.title.toUpperCase()}`;
      const underLine = '-'.repeat(heading.length);
      return `${heading}\n${underLine}\n\n${ch.prose}`;
    });

    return doc + chapterBlocks.join('\n\n\n') + '\n';
  }

  // Markdown format
  let doc = `# ${projectTitle}\n\n---\n\n`;

  const chapterBlocks = chapters.map((ch) => {
    return `# Chapter ${ch.num}: ${ch.title}\n\n${ch.prose}`;
  });

  return doc + chapterBlocks.join('\n\n---\n\n') + '\n';
}

/**
 * Parses chapter numbers or ranges from an export argument string.
 * Examples:
 *   "1" -> [1]
 *   "1-3" -> [1, 2, 3]
 *   "2..4" -> [2, 3, 4]
 *   "1, 3, 5" -> [1, 3, 5]
 *   "chapter 2" -> [2]
 *   "" or "all" -> null (all chapters)
 */
export function parseChapterSelection(arg = '') {
  if (!arg || typeof arg !== 'string') return null;
  const clean = arg
    .replace(/--(?:txt|scene-breaks?)/gi, '')
    .replace(/\b(?:txt|md)\b/gi, '')
    .trim();

  if (!clean || clean.toLowerCase() === 'all') return null;

  // Check for range: e.g. "1-3", "1 to 3", "1..3", "chapter 1-3"
  const rangeMatch = clean.match(/(?:chapters?\s*)?(\d+)\s*(?:-|to|\.\.)\s*(\d+)/i);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    const min = Math.min(start, end);
    const max = Math.max(start, end);
    const nums = [];
    for (let i = min; i <= max; i++) {
      nums.push(i);
    }
    return nums;
  }

  // Check for comma or whitespace separated list of chapter numbers
  const numMatches = clean.match(/\b\d+\b/g);
  if (numMatches && numMatches.length > 0) {
    return [...new Set(numMatches.map((n) => parseInt(n, 10)))].sort((a, b) => a - b);
  }

  return null;
}

/**
 * Main export workflow: compiles all or selected chapter manuscripts into exports/
 */
export async function runExportWorkflow({
  arg,
  cwd = process.cwd(),
  config = {},
  ui = null
}) {
  const activeUi = resolveUiAdapter(ui);
  let currentArg = arg;

  // If no arguments provided at all and running interactively, prompt for chapter or range
  if (activeUi.isCli) {
    ensureStdinRaw();
  }
  if (currentArg === undefined && activeUi.isInteractive) {
    try {
      if (activeUi.isCli) {
        const { input } = await import('@inquirer/prompts');
        const selectedScope = await input({
          message: 'Chapter number or range to export (e.g. 1, 1-3, or press Enter for all):',
          default: ''
        });
        currentArg = selectedScope && selectedScope.trim() ? selectedScope.trim() : '';
      } else {
        const selectedScope = await activeUi.promptText({
          message: 'Chapter number or range to export (e.g. 1, 1-3, or leave empty for all):',
          defaultValue: ''
        });
        if (isEscapeBack(selectedScope)) return null;
        currentArg = selectedScope && selectedScope.trim() ? selectedScope.trim() : '';
      }
    } catch {}
  }
  if (currentArg === undefined) {
    currentArg = '';
  }

  const isTxt = Boolean(currentArg && /(?:^|\s)(?:--?)?txt(?:\s|$)/i.test(currentArg));
  const useSceneBreaks = Boolean(currentArg && /(?:^|\s)(?:--?)?scene-breaks?(?:\s|$)/i.test(currentArg));
  const targetChapterNums = parseChapterSelection(currentArg);

  const projectDir = path.join(cwd, 'project');
  let entries = [];
  try {
    entries = await fs.readdir(projectDir, { withFileTypes: true });
  } catch {
    activeUi.notify('warn', '\nNo "project/" directory found. Write some chapters first with /write.');
    return null;
  }

  // Scan and sort chapter directories numerically
  const chapterDirs = entries
    .filter((e) => e.isDirectory() && /^chapter-(\d+)$/i.test(e.name))
    .map((e) => {
      const match = e.name.match(/^chapter-(\d+)$/i);
      return {
        name: e.name,
        num: parseInt(match[1], 10),
        fullPath: path.join(projectDir, e.name)
      };
    })
    .sort((a, b) => a.num - b.num);

  if (chapterDirs.length === 0) {
    activeUi.notify('warn', '\nNo chapter directories found in project/. Plan and write chapters first with /plan and /write.');
    return null;
  }

  // Filter chapters if specific chapter or range was requested
  let activeChapterDirs = chapterDirs;
  if (targetChapterNums && targetChapterNums.length > 0) {
    activeChapterDirs = chapterDirs.filter((ch) => targetChapterNums.includes(ch.num));
    if (activeChapterDirs.length === 0) {
      activeUi.notify(
        'warn',
        `\nNo matching chapters found in project/ for selection '${currentArg}'. Available chapters: ${chapterDirs.map((ch) => ch.num).join(', ')}`
      );
      return null;
    }
  }

  const compiledChapters = [];

  for (const ch of activeChapterDirs) {
    const chapterFile = path.join(ch.fullPath, 'chapter.md');
    const planFile = path.join(ch.fullPath, 'plan.md');

    let chapterRaw = '';
    try {
      chapterRaw = await fs.readFile(chapterFile, 'utf8');
    } catch {
      continue;
    }

    if (!chapterRaw || !chapterRaw.trim()) {
      continue;
    }

    let planContent = '';
    try {
      planContent = await fs.readFile(planFile, 'utf8');
    } catch {}

    const title = extractChapterTitle(planContent, ch.num);
    const cleanProse = cleanChapterProse(chapterRaw, { useSceneBreaks });

    if (!cleanProse) continue;

    const words = countWords(cleanProse);
    compiledChapters.push({
      num: ch.num,
      title,
      prose: cleanProse,
      wordCount: words
    });
  }

  if (compiledChapters.length === 0) {
    activeUi.notify('warn', '\nNo written prose found in any chapter.md. Write beats using /write first.');
    return null;
  }

  const projectTitle = config?.projectTitle || 'Untitled Novel';
  const fullText = assembleManuscript({
    projectTitle,
    chapters: compiledChapters,
    isTxt
  });

  const exportDir = path.join(cwd, 'exports');
  await fs.mkdir(exportDir, { recursive: true });

  const sanitized = sanitizeTitle(projectTitle);
  const ext = isTxt ? 'txt' : 'md';
  let fileName = `${sanitized}-manuscript.${ext}`;
  if (targetChapterNums && targetChapterNums.length === 1) {
    fileName = `${sanitized}-chapter-${String(targetChapterNums[0]).padStart(2, '0')}.${ext}`;
  } else if (targetChapterNums && targetChapterNums.length > 1) {
    const sortedUnique = Array.from(new Set(targetChapterNums)).sort((a, b) => a - b);
    const isContiguous = sortedUnique.every((n, idx) => idx === 0 || n === sortedUnique[idx - 1] + 1);
    if (isContiguous) {
      const minCh = sortedUnique[0];
      const maxCh = sortedUnique[sortedUnique.length - 1];
      fileName = `${sanitized}-chapters-${String(minCh).padStart(2, '0')}-to-${String(maxCh).padStart(2, '0')}.${ext}`;
    } else if (sortedUnique.length <= 5) {
      fileName = `${sanitized}-chapters-${sortedUnique.map((n) => String(n).padStart(2, '0')).join('-')}.${ext}`;
    } else {
      fileName = `${sanitized}-chapters-selected-${sortedUnique.length}.${ext}`;
    }
  }
  const outputPath = path.join(exportDir, fileName);

  await fs.writeFile(outputPath, fullText, 'utf8');

  // Print Summary Report
  const totalWords = compiledChapters.reduce((sum, c) => sum + c.wordCount, 0);
  const chapterRange = compiledChapters.length === 1
    ? `Chapter ${compiledChapters[0].num}`
    : `Chapters ${compiledChapters[0].num}–${compiledChapters[compiledChapters.length - 1].num}`;

  const relOutputPath = path.relative(cwd, outputPath).replace(/\\/g, '/');
  activeUi.emitMeta('files_changed', { paths: [relOutputPath] });
  activeUi.notify('success', `\n✔ Clean manuscript successfully exported to ${relOutputPath} (${totalWords.toLocaleString()} words across ${compiledChapters.length} chapter${compiledChapters.length === 1 ? '' : 's'})!`);

  if (activeUi.isCli) {
    console.log(chalk.cyan(`  File:      ${path.relative(cwd, outputPath)}`));
    console.log(chalk.white(`  Scope:     ${chapterRange} (${compiledChapters.length} chapter${compiledChapters.length === 1 ? '' : 's'})`));
    console.log(chalk.white(`  Total:     ${totalWords.toLocaleString()} words\n`));
    console.log(chalk.bold('  Per-Chapter Word Counts:'));

    for (const c of compiledChapters) {
      console.log(`    • Chapter ${c.num}: ${c.title.padEnd(25)} — ${c.wordCount.toLocaleString()} words`);
    }
    console.log('');
  }

  return {
    outputPath,
    relativePath: relOutputPath,
    fileName,
    content: fullText,
    totalWords,
    chaptersExported: compiledChapters.length,
    chapterRange,
    chapters: compiledChapters.map((c) => ({ num: c.num, title: c.title, wordCount: c.wordCount }))
  };
}
