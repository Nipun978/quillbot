import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AGENT_INTENT_ROUTER_SYSTEM_PROMPT } from '../llm/prompts.js';
import { loadState } from '../config/stateManager.js';
import { resolveUiAdapter, isEscapeBack } from '../ui/uiAdapter.js';
import {
  isTrivialGreeting,
  runGeneralQuery,
  runBibleQuery,
  handleBibleCreate,
  handleBibleEdit,
  filterMentionedChapterOrPlanFiles
} from './chatBible.js';
import { runPlanChapterWorkflow } from './planChapter.js';
import { runWriteChapterWorkflow } from './writeChapter.js';
import { runExportWorkflow } from './exportManuscript.js';
import { runInitProjectWorkflow } from './initProject.js';
import { padChapter } from '../parsers/planParser.js';

async function listBibleFiles(cwd) {
  const bibleDir = path.join(cwd, 'story-bible');
  const results = [];
  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
        results.push(path.relative(bibleDir, full).replace(/\\/g, '/'));
      }
    }
  }
  await walk(bibleDir);
  return results.sort((a, b) => a.localeCompare(b));
}

export async function gatherProjectContextSummary(cwd) {
  const state = await loadState(cwd).catch(() => ({ activeChapter: 1, activeBeat: 1 }));
  const bibleFiles = await listBibleFiles(cwd);

  const chapters = [];
  try {
    const projectDir = path.join(cwd, 'project');
    const entries = await fs.readdir(projectDir, { withFileTypes: true });
    const chDirs = entries
      .filter((e) => e.isDirectory() && /^chapter-\d+$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    for (const dir of chDirs) {
      const m = dir.name.match(/^chapter-(\d+)$/i);
      const num = parseInt(m[1], 10);
      const fullDir = path.join(projectDir, dir.name);
      const hasPlan = await fs.access(path.join(fullDir, 'plan.md')).then(() => true).catch(() => false);
      const hasProse = await fs.access(path.join(fullDir, 'chapter.md')).then(() => true).catch(() => false);
      const hasSummary = await fs.access(path.join(fullDir, 'summary.md')).then(() => true).catch(() => false);
      chapters.push({ num, hasPlan, hasProse, hasSummary });
    }
  } catch {}

  const maxChapterNum = chapters.reduce((acc, c) => Math.max(acc, c.num), 0);
  const activeCh = Number(state?.activeChapter) || 1;
  const activeInfo = chapters.find((c) => c.num === activeCh);
  let nextNewChapterNum = activeCh;
  if (activeInfo && (activeInfo.hasPlan || activeInfo.hasProse || activeInfo.hasSummary)) {
    nextNewChapterNum = Math.max(activeCh + 1, maxChapterNum + 1);
  }

  return {
    activeChapter: activeCh,
    activeBeat: Number(state?.activeBeat) || 1,
    nextNewChapterNum,
    bibleFiles,
    chapters
  };
}

function pickDefaultBibleFile(instruction = '', bibleFiles = []) {
  const lower = String(instruction || '').toLowerCase();
  if (/location|city|town|tavern|building|place|realm|kingdom|setting|map/i.test(lower)) {
    return bibleFiles.find((f) => /location/i.test(f)) || 'locations.md';
  }
  if (/plot|arc|outline|ending|act\s+\d|synopsis|timeline/i.test(lower)) {
    return bibleFiles.find((f) => /plot/i.test(f)) || 'plot-overview.md';
  }
  if (/world|lore|magic|system|faction|religion|history|rule/i.test(lower)) {
    return bibleFiles.find((f) => /world|lore/i.test(f)) || 'world-and-lore.md';
  }
  return bibleFiles.find((f) => /character/i.test(f)) || 'characters.md';
}

function resolveInlineAndContextMentions(message = '', editorContext = null) {
  const rawMentions = Array.isArray(editorContext?.mentionedFiles) ? [...editorContext.mentionedFiles] : [];
  const inlineMatches = String(message || '').matchAll(/(?:^|\s)@([^\s,;:!?]+)/g);
  for (const m of inlineMatches) {
    let candidate = m[1].replace(/\\/g, '/').replace(/^\/+/, '');
    if (/^chapter-\d+\/(chapter|plan)\.(md|txt)$/i.test(candidate)) {
      candidate = `project/${candidate}`;
    }
    rawMentions.push(candidate);
  }
  const filteredMentions = filterMentionedChapterOrPlanFiles(rawMentions);
  if (!editorContext && filteredMentions.length === 0) {
    return null;
  }
  return {
    ...(editorContext || {}),
    mentionedFiles: filteredMentions
  };
}

async function checkPlanExists(cwd, chapterNum) {
  const padded = padChapter(chapterNum);
  const planFile = path.join(cwd, 'project', `chapter-${padded}`, 'plan.md');
  try {
    const raw = await fs.readFile(planFile, 'utf8');
    return Boolean(raw && raw.trim());
  } catch {
    return false;
  }
}

class AgentPlanTracker {
  constructor({ ui, title, intent, summary = '', steps = [] }) {
    this.ui = ui;
    this.planId = crypto.randomUUID();
    this.title = title;
    this.intent = intent;
    this.summary = summary;
    this.steps = steps.map((s) => ({
      id: s.id,
      label: s.label,
      status: s.status || 'pending',
      detail: s.detail || ''
    }));
    this._emit();
  }

  _emit() {
    const payload = {
      planId: this.planId,
      title: this.title,
      intent: this.intent,
      summary: this.summary,
      steps: this.steps.map((s) => ({ ...s }))
    };
    if (typeof this.ui?.emitAgentPlan === 'function') {
      this.ui.emitAgentPlan(payload);
    } else if (typeof this.ui?.emitMeta === 'function') {
      this.ui.emitMeta('agent_plan', payload);
    }
  }

  setStep(id, status, detail = undefined) {
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    step.status = status;
    if (detail !== undefined) step.detail = detail;
    this._emit();
  }
}

function normalizeAutofill(rawAutofill, fallbackGuidance = '') {
  if (!rawAutofill || typeof rawAutofill !== 'object') {
    if (!fallbackGuidance) return null;
    return {
      chapterEvents: fallbackGuidance,
      chapterNotes: '',
      beats: []
    };
  }
  const beats = Array.isArray(rawAutofill.beats)
    ? rawAutofill.beats
        .filter((b) => b && (b.events || b.notes))
        .map((b) => ({
          events: String(b.events || '').trim(),
          notes: String(b.notes || '').trim()
        }))
    : [];
  const chapterEvents = String(rawAutofill.chapterEvents || fallbackGuidance || '').trim();
  const chapterNotes = String(rawAutofill.chapterNotes || '').trim();
  if (!chapterEvents && !chapterNotes && beats.length === 0) return null;
  return { chapterEvents, chapterNotes, beats };
}

export async function classifyAgentIntent({
  message,
  projectSummary,
  groqClient,
  editorContext = null,
  signal = null
}) {
  const ctxLines = [
    `Active Cursor: Chapter ${projectSummary.activeChapter}, Beat ${projectSummary.activeBeat}`,
    `Suggested Next New Chapter: Chapter ${projectSummary.nextNewChapterNum}`,
    `Existing Chapters: ${projectSummary.chapters.length > 0
      ? projectSummary.chapters.map((c) => `Ch ${c.num} (plan=${c.hasPlan}, prose=${c.hasProse})`).join(', ')
      : '(none yet)'}`,
    `Story Bible Files: ${projectSummary.bibleFiles.length > 0 ? projectSummary.bibleFiles.join(', ') : '(none yet)'}`
  ];
  if (editorContext?.activeFile?.path) {
    ctxLines.push(`Active Open Editor File: ${editorContext.activeFile.path}`);
  }
  if (editorContext?.selection?.text?.trim()) {
    ctxLines.push(`Selected Text File: ${editorContext.selection.filePath || editorContext.activeFile?.path || 'editor'}`);
  }
  if (Array.isArray(editorContext?.mentionedFiles) && editorContext.mentionedFiles.length > 0) {
    ctxLines.push(`Attached @Files: ${editorContext.mentionedFiles.join(', ')}`);
  }

  const parsed = await groqClient.jsonCompletion({
    model: 'small',
    messages: [
      { role: 'system', content: AGENT_INTENT_ROUTER_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `Workspace State:\n${ctxLines.join('\n')}\n\nAuthor Message:\n${message}`
      }
    ],
    temperature: 0.1,
    maxTokens: 768,
    reasoningEffort: 'low',
    signal,
    sessionId: 'agent_router',
    workflow: 'AGENT_INTENT_ROUTER'
  });

  return {
    intent: parsed?.intent || 'story_question',
    chapterNum: Number.isInteger(parsed?.chapterNum) && parsed.chapterNum > 0
      ? parsed.chapterNum
      : (parsed?.chapterNum ? parseInt(parsed.chapterNum, 10) || null : null),
    beatNum: Number.isInteger(parsed?.beatNum) && parsed.beatNum > 0
      ? parsed.beatNum
      : (parsed?.beatNum ? parseInt(parsed.beatNum, 10) || null : null),
    beatMode: parsed?.beatMode || null,
    bibleFile: parsed?.bibleFile || null,
    bibleInstruction: parsed?.bibleInstruction || null,
    guidance: parsed?.guidance || null,
    autofill: parsed?.autofill || null,
    exportArg: parsed?.exportArg || null,
    synopsis: parsed?.synopsis || null,
    confidence: typeof parsed?.confidence === 'number' ? parsed.confidence : 0.7,
    summary: parsed?.summary || ''
  };
}

/**
 * Runs Quillbot's autonomous Plan -> Verify -> Execute agent loop strictly beat-by-beat with human review.
 */
export async function runAutonomousAgent({
  message,
  cwd = process.cwd(),
  groqClient,
  vectorStore,
  embedder,
  reranker,
  conversationMgr,
  config,
  ui = null,
  editorContext = null,
  intentOverride = null
}) {
  const activeUi = resolveUiAdapter(ui);
  const trimmed = String(message || '').trim();
  if (!trimmed) return null;

  const scopedEditorContext = resolveInlineAndContextMentions(trimmed, editorContext);

  // Fast-path trivial greetings directly to conversational response
  if (
    !intentOverride &&
    isTrivialGreeting(trimmed) &&
    !scopedEditorContext?.selection?.text?.trim() &&
    !(scopedEditorContext?.mentionedFiles?.length > 0)
  ) {
    return runGeneralQuery({
      query: trimmed,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      ui: activeUi,
      editorContext: scopedEditorContext
    });
  }

  const projectSummary = await gatherProjectContextSummary(cwd);

  let routed = intentOverride;
  if (!routed) {
    const routeSpinner = activeUi.spinner('Understanding request and planning execution...').start();
    try {
      routed = await classifyAgentIntent({
        message: trimmed,
        projectSummary,
        groqClient,
        editorContext: scopedEditorContext,
        signal: activeUi.signal
      });
      routeSpinner.succeed(routed.summary || `Intent: ${routed.intent}`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      routeSpinner.stop();
      routed = {
        intent: 'story_question',
        chapterNum: null,
        beatNum: null,
        beatMode: null,
        bibleFile: null,
        bibleInstruction: null,
        guidance: null,
        autofill: null,
        exportArg: null,
        synopsis: null,
        confidence: 0.5,
        summary: 'Answer story question via Hybrid RAG'
      };
    }
  }

  const intent = routed.intent;

  // 1. Write Chapter (or Plan & Write Chapter): beat-by-beat planning first if plan.md is missing, then beat-by-beat writing
  if (intent === 'plan_and_write_chapter' || intent === 'write_chapter') {
    const targetChapter = routed.chapterNum ||
      (intent === 'plan_and_write_chapter'
        ? (projectSummary.nextNewChapterNum || projectSummary.activeChapter || 1)
        : (projectSummary.activeChapter || 1));

    const planExists = await checkPlanExists(cwd, targetChapter);
    const needsPlanning = !planExists || (intent === 'plan_and_write_chapter' && Boolean(routed.guidance));
    const guidance = String(routed.guidance || '').trim();
    const autofill = normalizeAutofill(routed.autofill, guidance);

    if (needsPlanning) {
      const tracker = new AgentPlanTracker({
        ui: activeUi,
        title: `Chapter ${targetChapter}: Beat-by-Beat Plan & Write`,
        intent,
        summary: routed.summary || `Plan and write Chapter ${targetChapter} beat-by-beat with human review`,
        steps: [
          { id: 'plan', label: `Plan Chapter ${targetChapter} beat-by-beat (with per-beat clarifications & review)`, status: 'in_progress' },
          { id: 'write', label: `Write Chapter ${targetChapter} beat-by-beat (with per-beat review)`, status: 'pending' },
          { id: 'finalize', label: 'Generate chapter summary & sync LanceDB', status: 'pending' }
        ]
      });

      const planResult = await runPlanChapterWorkflow({
        chapterArg: String(targetChapter),
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        conversationMgr,
        config,
        ui: activeUi,
        oneShotAutonomous: false,
        autonomousGuidance: guidance,
        autofill,
        autoStartWrite: true,
        deferWriteToCaller: true,
        onProgress: (evt) => {
          if (evt.phase === 'planning_beat') {
            tracker.setStep('plan', 'in_progress', `Planning Beat ${evt.beatNum}`);
          } else if (evt.phase === 'clarifications_input') {
            tracker.setStep('plan', 'waiting_approval', `Beat ${evt.beatNum || ''} clarifications`);
          }
        }
      });

      if (!planResult?.completed) {
        tracker.setStep('plan', planResult?.paused ? 'waiting_approval' : 'failed', planResult?.paused ? 'Paused' : 'Cancelled');
        return { intent, chapterNum: targetChapter, completed: false };
      }

      tracker.setStep('plan', 'done', `${planResult.beatCount || 0} beat(s) planned`);

      if (!planResult.shouldStartWriting) {
        tracker.setStep('write', 'skipped', 'Stopped after planning');
        tracker.setStep('finalize', 'skipped');
        return { intent, chapterNum: targetChapter, completed: true };
      }

      tracker.setStep('write', 'in_progress', 'Writing beat-by-beat...');
      const writeResult = await runWriteChapterWorkflow({
        chapterArg: String(targetChapter),
        cwd,
        groqClient,
        vectorStore,
        embedder,
        reranker,
        conversationMgr,
        config,
        ui: activeUi,
        autonomousAutoCommit: false,
        onProgress: (evt) => {
          if (evt.phase === 'beat_needs_review') {
            tracker.setStep('write', 'waiting_approval', `Review Beat ${evt.beatNum}/${evt.totalBeats}`);
          } else if (evt.phase === 'beat_committed') {
            tracker.setStep('write', 'in_progress', `Committed Beat ${evt.beatNum}/${evt.totalBeats}`);
          }
        }
      });

      if (writeResult?.completed) {
        tracker.setStep('write', 'done');
        tracker.setStep('finalize', 'done', `Chapter ${targetChapter} complete`);
      } else {
        tracker.setStep('write', 'waiting_approval', 'Paused or waiting for review');
      }

      return { intent, chapterNum: targetChapter, completed: Boolean(writeResult?.completed) };
    }

    // Plan already exists & intent is write_chapter -> beat-by-beat writing only (always human review per beat)
    const isTargetedBeat = Boolean(routed.beatNum);
    const chapterArg = isTargetedBeat
      ? `${targetChapter} ${routed.beatNum}${guidance ? ` ${guidance}` : ''}`
      : String(targetChapter);

    const tracker = new AgentPlanTracker({
      ui: activeUi,
      title: isTargetedBeat ? `Write Chapter ${targetChapter} Beat ${routed.beatNum}` : `Write Chapter ${targetChapter} Beat-by-Beat`,
      intent,
      summary: routed.summary || `Write Chapter ${targetChapter} beat-by-beat`,
      steps: [
        { id: 'write', label: `Write Chapter ${targetChapter} beat-by-beat (with Continuity Critic & human review)`, status: 'in_progress' },
        { id: 'finalize', label: 'Update chapter summary & sync LanceDB', status: 'pending' }
      ]
    });

    const writeRes = await runWriteChapterWorkflow({
      chapterArg,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      ui: activeUi,
      autonomousAutoCommit: false,
      onProgress: (evt) => {
        if (evt.phase === 'beat_needs_review') {
          tracker.setStep('write', 'waiting_approval', `Review Beat ${evt.beatNum}/${evt.totalBeats}`);
        } else if (evt.phase === 'beat_committed') {
          tracker.setStep('write', 'in_progress', `Committed Beat ${evt.beatNum}/${evt.totalBeats}`);
        }
      }
    });

    if (writeRes?.completed) {
      tracker.setStep('write', 'done');
      tracker.setStep('finalize', 'done');
    } else {
      tracker.setStep('write', 'waiting_approval', 'Paused');
    }
    return { intent, chapterNum: targetChapter, completed: Boolean(writeRes?.completed) };
  }

  // 2. Plan Chapter Only (strictly beat-by-beat, with autofill & per-beat clarifications before each beat)
  if (intent === 'plan_chapter') {
    const targetChapter = routed.chapterNum || projectSummary.activeChapter || 1;
    let chapterArg = String(targetChapter);
    if (routed.beatMode === 'add') {
      chapterArg = `${targetChapter} add`;
    } else if (routed.beatMode === 'single' && routed.beatNum) {
      chapterArg = `${targetChapter} ${routed.beatNum}`;
    }

    const guidance = String(routed.guidance || '').trim();
    const autofill = normalizeAutofill(routed.autofill, guidance);

    const tracker = new AgentPlanTracker({
      ui: activeUi,
      title: `Plan Chapter ${targetChapter} (Beat-by-Beat)`,
      intent,
      summary: routed.summary || `Plan Chapter ${targetChapter} beat-by-beat`,
      steps: [
        { id: 'plan', label: `Plan Chapter ${targetChapter} beat-by-beat (with per-beat clarifications & review)`, status: 'in_progress' },
        { id: 'sync', label: 'Save plan.md, condense beats & index LanceDB', status: 'pending' }
      ]
    });

    const planRes = await runPlanChapterWorkflow({
      chapterArg,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      ui: activeUi,
      oneShotAutonomous: false,
      autonomousGuidance: guidance,
      autofill,
      onProgress: (evt) => {
        if (evt.phase === 'planning_beat') {
          tracker.setStep('plan', 'in_progress', `Planning Beat ${evt.beatNum}`);
        } else if (evt.phase === 'clarifications_input') {
          tracker.setStep('plan', 'waiting_approval', `Beat ${evt.beatNum || ''} clarifications`);
        }
      }
    });

    if (planRes?.completed) {
      tracker.setStep('plan', 'done');
      tracker.setStep('sync', 'done', planRes.planPath);
    } else {
      tracker.setStep('plan', planRes?.paused ? 'waiting_approval' : 'failed');
    }
    return { intent, chapterNum: targetChapter, completed: Boolean(planRes?.completed) };
  }

  // 3. Story Bible Create / Edit (input-first, entry-only generation & review, receives @chapter / @plan attachments!)
  if (intent === 'bible_create' || intent === 'bible_edit') {
    const instruction = (routed.bibleInstruction || routed.guidance || trimmed).trim();
    const targetFile = routed.bibleFile || pickDefaultBibleFile(instruction, projectSummary.bibleFiles);
    const tracker = new AgentPlanTracker({
      ui: activeUi,
      title: `${intent === 'bible_create' ? 'Create' : 'Add / Update'} Entry in story-bible/${targetFile}`,
      intent,
      summary: routed.summary || `Update story-bible/${targetFile}`,
      steps: [
        { id: 'draft', label: `Confirm input & draft entry only for story-bible/${targetFile}`, status: 'waiting_approval' },
        { id: 'approve', label: 'Review entry only & merge safely with backup + RAG sync', status: 'pending' }
      ]
    });

    let bibleRes;
    const onPhase = (phase) => {
      if (phase === 'review') {
        tracker.setStep('draft', 'done');
        tracker.setStep('approve', 'waiting_approval');
      }
    };
    if (intent === 'bible_create') {
      bibleRes = await handleBibleCreate({
        arg: targetFile,
        initialDescription: instruction,
        confirmInputFirst: true,
        entryOnly: true,
        onPhase,
        editorContext: scopedEditorContext,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        config,
        ui: activeUi
      });
    } else {
      bibleRes = await handleBibleEdit({
        arg: targetFile,
        initialInstructions: instruction,
        editModeOverride: 'ai',
        confirmInputFirst: true,
        entryOnly: true,
        onPhase,
        editorContext: scopedEditorContext,
        cwd,
        groqClient,
        vectorStore,
        embedder,
        config,
        ui: activeUi
      });
    }
    tracker.setStep('draft', bibleRes?.cancelled ? 'skipped' : 'done');
    tracker.setStep('approve', bibleRes?.saved === false ? (bibleRes?.cancelled ? 'skipped' : 'failed') : 'done');
    return { intent, bibleFile: targetFile, completed: Boolean(bibleRes?.saved) };
  }

  // 4. Export Manuscript (input-first confirmation of scope & format)
  if (intent === 'export_manuscript') {
    let exportArg = (routed.exportArg || 'all').trim();
    const tracker = new AgentPlanTracker({
      ui: activeUi,
      title: `Export Manuscript (${exportArg})`,
      intent,
      summary: routed.summary || `Export chapters (${exportArg})`,
      steps: [
        { id: 'confirm', label: 'Confirm export scope & format (e.g. all, 1-3 txt --scene-breaks)', status: 'waiting_approval' },
        { id: 'export', label: 'Compile clean manuscript', status: 'pending' }
      ]
    });
    if (activeUi.isInteractive) {
      const confirmed = await activeUi.promptText({
        message: 'Confirm export scope & format (e.g. "all", "1-3", "2 txt", "all --scene-breaks"):',
        defaultValue: exportArg,
        prefill: 'editable'
      });
      if (isEscapeBack(confirmed)) {
        tracker.setStep('confirm', 'skipped', 'Cancelled');
        tracker.setStep('export', 'skipped');
        return { intent, completed: false, cancelled: true };
      }
      exportArg = (confirmed || exportArg).trim() || 'all';
    }
    tracker.setStep('confirm', 'done', exportArg);
    tracker.setStep('export', 'in_progress', exportArg);
    const exportRes = await runExportWorkflow({
      arg: exportArg,
      cwd,
      config,
      ui: activeUi
    });
    if (exportRes) {
      activeUi.emitMeta('export_result', exportRes);
      tracker.setStep('export', 'done', exportRes.relativePath);
    } else {
      tracker.setStep('export', 'failed', 'No matching written chapters');
    }
    return { intent, exportRes, completed: Boolean(exportRes) };
  }

  // 5. Initialize Story Bible (input-first confirmation of synopsis)
  if (intent === 'init_project') {
    let initSynopsis = (routed.synopsis || trimmed).trim();
    const tracker = new AgentPlanTracker({
      ui: activeUi,
      title: 'Initialize Story Bible',
      intent,
      summary: routed.summary || 'Confirm synopsis and initialize Story Bible',
      steps: [
        { id: 'confirm', label: 'Confirm or refine story synopsis', status: 'waiting_approval' },
        { id: 'init', label: 'Run Story Bible initialization workflow', status: 'pending' }
      ]
    });
    if (activeUi.isInteractive) {
      const confirmed = await activeUi.promptText({
        message: 'Confirm or refine your story synopsis before generating the Story Bible:',
        defaultValue: initSynopsis,
        prefill: 'editable',
        multiline: true
      });
      if (isEscapeBack(confirmed) || !String(confirmed || '').trim()) {
        tracker.setStep('confirm', 'skipped', 'Cancelled');
        tracker.setStep('init', 'skipped');
        return { intent, completed: false, cancelled: true };
      }
      initSynopsis = String(confirmed).trim();
    }
    tracker.setStep('confirm', 'done');
    tracker.setStep('init', 'in_progress');
    await runInitProjectWorkflow({
      cwd,
      groqClient,
      vectorStore,
      embedder,
      config,
      synopsis: initSynopsis,
      ui: activeUi
    });
    tracker.setStep('init', 'done');
    return { intent, completed: true };
  }

  // 6. Story Bible Query (receives @chapter / @plan attachments!)
  if (intent === 'bible_query') {
    return runBibleQuery({
      query: trimmed,
      cwd,
      groqClient,
      vectorStore,
      embedder,
      reranker,
      conversationMgr,
      config,
      ui: activeUi,
      editorContext: scopedEditorContext
    });
  }

  // 7. Default: General Story / Manuscript Q&A (receives @chapter / @plan attachments!)
  return runGeneralQuery({
    query: trimmed,
    cwd,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    config,
    ui: activeUi,
    editorContext: scopedEditorContext
  });
}
