import fs from 'node:fs/promises';
import path from 'node:path';
import { loadState } from '../../config/stateManager.js';
import { resolveSafeWorkspacePath, assertRealPathInsideRoot } from '../../server/workspaceService.js';

export function resolveSafeBibleFile(bibleDir, rawName) {
  const root = path.resolve(bibleDir);
  let cleaned = String(rawName || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  cleaned = cleaned.replace(/^story-bible\//i, '');
  if (!cleaned || cleaned === '.') return null;
  if (!cleaned.endsWith('.md') && !cleaned.endsWith('.txt')) {
    cleaned += '.md';
  }
  const resolved = path.resolve(root, cleaned);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return {
    filePath: resolved,
    relName: path.relative(root, resolved).replace(/\\/g, '/')
  };
}

export async function listBibleFilesRecursive(dir, baseDir = dir) {
  let results = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = await listBibleFilesRecursive(fullPath, baseDir);
      results = results.concat(sub);
    } else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.txt'))) {
      results.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

export function isAllowedMentionedFilePath(relPath = '') {
  const cleaned = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  return /^project\/chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(cleaned);
}

export function filterMentionedChapterOrPlanFiles(paths = []) {
  if (!Array.isArray(paths)) return [];
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    const cleaned = String(p || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (cleaned && isAllowedMentionedFilePath(cleaned) && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.slice(0, 3);
}

export async function buildMentionedFilesContextXml(cwd, editorContext = null) {
  const allowed = filterMentionedChapterOrPlanFiles(editorContext?.mentionedFiles || []);
  if (allowed.length === 0) return '';
  const blocks = [];
  for (const rel of allowed) {
    try {
      const { fullPath } = resolveSafeWorkspacePath(cwd, rel);
      await assertRealPathInsideRoot(cwd, fullPath);
      const content = await fs.readFile(fullPath, 'utf8');
      if (content.trim()) {
        blocks.push(`### Attached File (${rel}):\n${content.slice(0, 12000)}`);
      }
    } catch {}
  }
  if (blocks.length === 0) return '';
  return `<attached_chapter_or_plan_files>\n${blocks.join('\n\n')}\n</attached_chapter_or_plan_files>`;
}

export async function buildEditorContextXml(cwd, editorContext = null) {
  if (!editorContext || typeof editorContext !== 'object') return '';
  const blocks = [];

  const safeReadExcerpt = async (relPath, maxChars = 3500) => {
    if (!relPath || typeof relPath !== 'string') return '';
    try {
      const { fullPath } = resolveSafeWorkspacePath(cwd, relPath);
      await assertRealPathInsideRoot(cwd, fullPath);
      const content = await fs.readFile(fullPath, 'utf8');
      return content.slice(0, maxChars);
    } catch {
      return '';
    }
  };

  if (editorContext.selection?.text?.trim()) {
    const src = editorContext.selection.filePath || editorContext.activeFile?.path || 'Active Editor';
    const range = editorContext.selection.startLine
      ? ` (lines ${editorContext.selection.startLine}-${editorContext.selection.endLine || editorContext.selection.startLine})`
      : '';
    blocks.push(`### Selected Excerpt from ${src}${range}:\n${editorContext.selection.text.slice(0, 3000)}`);
  }

  if (editorContext.activeFile?.path && editorContext.includeActiveFile !== false) {
    const fileText = typeof editorContext.activeFile.content === 'string'
      ? editorContext.activeFile.content.slice(0, 3500)
      : await safeReadExcerpt(editorContext.activeFile.path, 3500);
    if (fileText) {
      blocks.push(`### Active Open File (${editorContext.activeFile.path}):\n${fileText}`);
    }
  }

  const allowedMentions = filterMentionedChapterOrPlanFiles(editorContext.mentionedFiles || []);
  for (const rel of allowedMentions) {
    const excerpt = await safeReadExcerpt(rel, 12000);
    if (excerpt) {
      blocks.push(`### Attached @File (${rel}):\n${excerpt}`);
    }
  }

  if (blocks.length === 0) return '';
  return `<active_editor_context>\n${blocks.join('\n\n')}\n</active_editor_context>`;
}

export function isTrivialGreeting(text = '') {
  return /^(hi|hello|hey|yo|hiya|good\s+(morning|afternoon|evening)|thanks|thank\s+you|thx|ok|okay|cool|great|bye|goodbye)[!.,?\s]*$/i.test(
    String(text || '').trim()
  );
}

export function stripMarkdownForStorage(text = '') {
  return String(text || '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1')
    .trim();
}

export async function loadWrittenProgressSummary(cwd) {
  const parts = [];
  let hasWrittenContent = false;

  try {
    const storySoFarPath = path.join(cwd, '.condensed', 'story-so-far.md');
    const storySoFar = (await fs.readFile(storySoFarPath, 'utf8')).trim();
    if (storySoFar) {
      hasWrittenContent = true;
      parts.push(`Story So Far (.condensed/story-so-far.md):\n${storySoFar}`);
    }
  } catch {}

  try {
    const state = await loadState(cwd);
    if (state?.activeChapter) {
      parts.push(`Current Workspace Cursor: Chapter ${state.activeChapter}${state.activeBeat ? `, Beat ${state.activeBeat}` : ''}`);
    }
  } catch {}

  try {
    const projectDir = path.join(cwd, 'project');
    const entries = await fs.readdir(projectDir, { withFileTypes: true });
    const chapterDirs = entries
      .filter((e) => e.isDirectory() && /^chapter-\d+$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    const chapterStatuses = [];
    for (const dirName of chapterDirs) {
      const chDir = path.join(projectDir, dirName);
      let hasPlan = false;
      let writtenBeats = 0;
      let summaryText = '';

      try { await fs.access(path.join(chDir, 'plan.md')); hasPlan = true; } catch {}

      try {
        const chText = await fs.readFile(path.join(chDir, 'chapter.md'), 'utf8');
        const beatMatches = chText.match(/<!--\s*BEAT\s+\d+\s*-->/gi);
        writtenBeats = beatMatches ? beatMatches.length : (chText.trim() ? 1 : 0);
        if (writtenBeats > 0) hasWrittenContent = true;
      } catch {}

      try {
        summaryText = (await fs.readFile(path.join(chDir, 'summary.md'), 'utf8')).trim();
        if (summaryText) hasWrittenContent = true;
      } catch {}

      chapterStatuses.push(
        `- ${dirName}: planned=${hasPlan ? 'yes' : 'no'}, written_beats=${writtenBeats}, completed_summary=${summaryText ? 'yes' : 'no'}`
      );
      if (summaryText) {
        parts.push(`${dirName}/summary.md:\n${summaryText}`);
      }
    }

    if (chapterStatuses.length > 0) {
      parts.unshift(`Written Manuscript Status:\n${chapterStatuses.join('\n')}`);
    } else if (!hasWrittenContent) {
      parts.unshift('Written Manuscript Status: No chapters have been planned or written in project/ yet.');
    }
  } catch {
    if (!hasWrittenContent) {
      parts.push('Written Manuscript Status: No chapters have been written in project/ yet.');
    }
  }

  return {
    text: parts.join('\n\n'),
    hasWrittenContent
  };
}
