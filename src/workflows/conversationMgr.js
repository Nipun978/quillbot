import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { CONVERSATION_SUMMARY_SYSTEM_PROMPT } from '../llm/prompts.js';
import { logConversationEvent } from '../config/logger.js';
import { navSelect } from '../ui/navPrompt.js';
import { ensureStdinRaw } from '../ui/ttyManager.js';
import { isEscapeBack } from '../ui/uiAdapter.js';

export class ConversationManager {
  constructor({ cwd = process.cwd(), groqClient, config }) {
    this.cwd = cwd;
    this.groqClient = groqClient;
    this.config = config;
    this.convDir = path.join(cwd, 'conversations');
    this.archiveDir = path.join(this.convDir, 'archive');
    this.currentFile = path.join(this.convDir, 'current.json');
    this.current = null;
  }

  async init() {
    await fs.mkdir(this.archiveDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.currentFile, 'utf8');
      this.current = JSON.parse(raw);
      if (!Array.isArray(this.current.turns)) {
        this.current.turns = [];
      }
      if (!Array.isArray(this.current.timeline)) {
        this.current.timeline = this._turnsToTimelineEntries(this.current.turns);
      }
      if (!Array.isArray(this.current.workflowLog)) {
        this.current.workflowLog = [];
      }
    } catch {
      this.current = this._createNewSession();
      await this.saveCurrent();
    }
    return this;
  }

  async recordWorkflowEvent({
    workflow = 'workflow',
    summary = '',
    chapterNum = null,
    beatNum = null,
    filePath = ''
  } = {}) {
    const cleanSummary = String(summary || '').trim();
    if (!cleanSummary) return null;
    if (!this.current) await this.init();
    if (!Array.isArray(this.current.workflowLog)) {
      this.current.workflowLog = [];
    }
    const entry = {
      id: `wf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      workflow: String(workflow || 'workflow'),
      summary: cleanSummary,
      ...(chapterNum !== null && chapterNum !== undefined ? { chapterNum } : {}),
      ...(beatNum !== null && beatNum !== undefined ? { beatNum } : {}),
      ...(filePath ? { filePath } : {})
    };
    this.current.workflowLog.push(entry);
    if (this.current.workflowLog.length > 12) {
      this.current.workflowLog = this.current.workflowLog.slice(-12);
    }
    // Add compact assistant turn so RAG & router retain immediate situational awareness
    if (!Array.isArray(this.current.turns)) {
      this.current.turns = [];
    }
    this.current.turns.push({
      role: 'assistant',
      content: `[Workflow] ${cleanSummary}`,
      timestamp: entry.timestamp,
      synthetic: true
    });
    const maxWindow = this.config?.generation?.slidingChatWindowTurns || 8;
    if (this.current.turns.length > maxWindow * 2 + 8) {
      this.current.turns = this.current.turns.slice(-(maxWindow * 2));
    }
    await this.saveCurrent();
    return entry;
  }

  getRecentWorkflowEvents(limit = 5) {
    if (!Array.isArray(this.current?.workflowLog)) return [];
    return this.current.workflowLog.slice(-Math.max(1, limit));
  }

  _turnsToTimelineEntries(turns = []) {
    return (Array.isArray(turns) ? turns : [])
      .filter((t) => t && (t.role === 'user' || t.role === 'assistant'))
      .map((t, idx) => ({
        id: `hist-${idx}-${t.timestamp || ''}`,
        kind: t.role === 'user' ? 'user' : 'assistant',
        content: t.content || '',
        timestamp: t.timestamp || new Date().toISOString()
      }));
  }

  _createNewSession() {
    const now = new Date();
    const timestamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const ms = String(now.getMilliseconds()).padStart(3, '0');
    const rand = Math.random().toString(36).slice(2, 5);
    return {
      id: `conv_${timestamp}_${ms}${rand}`,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      rollingSummary: '',
      turns: [],
      timeline: [],
      workflowLog: []
    };
  }

  async saveCurrent() {
    if (!this.current) return;
    this.current.updatedAt = new Date().toISOString();
    await fs.mkdir(this.convDir, { recursive: true });
    await fs.writeFile(this.currentFile, JSON.stringify(this.current, null, 2), 'utf8');
  }

  getRecentTurns(count = 8) {
    if (!this.current?.turns) return [];
    return this.current.turns.slice(-count);
  }

  getRollingSummary() {
    return this.current?.rollingSummary || '';
  }

  hasUnarchivedContent() {
    if (!this.current) return false;
    const hasTurns = Array.isArray(this.current.turns) && this.current.turns.length > 0;
    const hasTimeline = Array.isArray(this.current.timeline) && this.current.timeline.length > 0;
    const hasSummary = typeof this.current.rollingSummary === 'string' && this.current.rollingSummary.trim().length > 0;
    return hasTurns || hasTimeline || hasSummary;
  }

  async appendTimelineEntry(entry, { persist = true } = {}) {
    if (!this.current) await this.init();
    if (!Array.isArray(this.current.timeline)) {
      this.current.timeline = this._turnsToTimelineEntries(this.current.turns);
    }
    const normalized = {
      ...entry,
      id: entry.id || `tl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: entry.timestamp || new Date().toISOString()
    };
    const existingIdx = this.current.timeline.findIndex((item) => item.id === normalized.id);
    if (existingIdx !== -1) {
      this.current.timeline[existingIdx] = {
        ...this.current.timeline[existingIdx],
        ...normalized
      };
    } else {
      this.current.timeline.push(normalized);
    }
    if (persist) {
      await this.saveCurrent();
    }
    return normalized;
  }

  async updateTimelineEntry(id, patchOrFn, { persist = true } = {}) {
    if (!this.current) await this.init();
    if (!Array.isArray(this.current.timeline)) {
      this.current.timeline = this._turnsToTimelineEntries(this.current.turns);
    }
    const idx = this.current.timeline.findIndex((item) => item.id === id);
    if (idx === -1) return null;
    const curr = this.current.timeline[idx];
    const next = typeof patchOrFn === 'function'
      ? patchOrFn(curr)
      : { ...curr, ...patchOrFn };
    this.current.timeline[idx] = next;
    if (persist) {
      await this.saveCurrent();
    }
    return next;
  }

  async addTurn(role, content) {
    if (!this.current) await this.init();
    const turn = {
      role,
      content,
      timestamp: new Date().toISOString()
    };
    this.current.turns.push(turn);

    await logConversationEvent({
      cwd: this.cwd,
      sessionId: this.current.id,
      eventType: 'ADD_TURN',
      details: { role, contentLength: content?.length, preview: content?.slice(0, 80) }
    });

    const maxTurns = this.config.generation?.slidingChatWindowTurns || 8;
    // When turns exceed sliding window, compress oldest turns into rolling summary
    if (this.current.turns.length > maxTurns + 2) {
      await this._compressOldTurns();
    }

    await this.saveCurrent();
  }

  async _compressOldTurns() {
    try {
      const toCompress = this.current.turns.slice(0, 4);
      const remaining = this.current.turns.slice(4);

      const transcript = toCompress
        .map((t) => `${t.role.toUpperCase()}: ${t.content}`)
        .join('\n\n');

      const userPrompt = `Previous rolling summary:\n${this.current.rollingSummary || '(None)'}\n\nOlder conversation turns to compress into rolling summary:\n${transcript}\n\nUpdate and output the revised rolling summary:`;

      const compressed = await this.groqClient.chatCompletion({
        model: 'small',
        messages: [
          { role: 'system', content: CONVERSATION_SUMMARY_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.3,
        maxTokens: 2048,
        reasoningEffort: 'low',
        sessionId: this.current.id,
        workflow: 'COMPRESS_CONVERSATION_TURNS'
      });

      if (!compressed || !compressed.trim()) {
        return;
      }

      this.current.rollingSummary = compressed.trim();
      this.current.turns = remaining;
    } catch {
      // Continue even if compression fails
    }
  }

  /**
   * Starts a new conversation session.
   * If current.json contains unarchived turns/summary, it archives them to conversations/archive/
   * and empties current.json to begin the new conversation.
   */
  async startNewSession() {
    if (this.hasUnarchivedContent()) {
      console.log(chalk.yellow('\n[Auto-Archive] Archiving current conversation to conversations/archive/ before starting fresh...'));
      await this.archiveCurrent();
    }

    this.current = this._createNewSession();
    await this.saveCurrent();

    await logConversationEvent({
      cwd: this.cwd,
      sessionId: this.current.id,
      eventType: 'NEW_SESSION_STARTED',
      details: { id: this.current.id, createdAt: this.current.createdAt }
    });

    console.log(chalk.green(`\nStarted fresh conversation session [${this.current.id}]. current.json is now empty.`));
    return this.current;
  }

  /**
   * Explicitly archives current conversation and empties current.json.
   */
  async archiveCurrentAndReset() {
    if (!this.hasUnarchivedContent()) {
      console.log(chalk.yellow('\nCurrent conversation has no messages or summary to archive.'));
      return false;
    }

    const archivedId = this.current.id;
    await this.archiveCurrent();
    this.current = this._createNewSession();
    await this.saveCurrent();

    console.log(chalk.green(`\nArchived session [${archivedId}] and emptied current.json.`));
    return true;
  }

  async archiveCurrent() {
    if (!this.current) return;
    await fs.mkdir(this.archiveDir, { recursive: true });
    const baseTimestamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    let stem = `session-${baseTimestamp}`;
    let seq = 1;
    while (true) {
      const candidateJson = path.join(this.archiveDir, `${stem}.json`);
      try {
        await fs.access(candidateJson);
        seq += 1;
        stem = `session-${baseTimestamp}-${seq}`;
      } catch {
        break;
      }
    }
    const jsonPath = path.join(this.archiveDir, `${stem}.json`);
    const mdPath = path.join(this.archiveDir, `${stem}.md`);

    await fs.writeFile(jsonPath, JSON.stringify(this.current, null, 2), 'utf8');

    // Create distilled markdown recap for LanceDB indexing
    let summaryText = `Archived conversation on ${new Date().toLocaleDateString()}.\n\n`;
    if (this.current.rollingSummary) {
      summaryText += `## Rolling Summary\n${this.current.rollingSummary}\n\n`;
    }
    summaryText += `## Discussion Highlights\n`;
    for (const turn of (this.current.turns || [])) {
      summaryText += `**${turn.role.toUpperCase()}:** ${turn.content}\n\n`;
    }

    await fs.writeFile(mdPath, summaryText, 'utf8');

    await logConversationEvent({
      cwd: this.cwd,
      sessionId: this.current.id,
      eventType: 'SESSION_ARCHIVED',
      details: { jsonPath, mdPath, turnCount: this.current.turns?.length || 0 }
    });

    console.log(chalk.dim(`Archived session saved to conversations/archive/${stem}.json`));
  }

  async loadSessionPrompt() {
    try {
      const files = await fs.readdir(this.archiveDir);
      const jsonFiles = files.filter((f) => f.endsWith('.json')).sort().reverse();

      if (jsonFiles.length === 0) {
        console.log(chalk.yellow('No archived sessions found in conversations/archive/.'));
        return false;
      }

      const choices = jsonFiles.map((file) => ({
        name: file,
        value: file
      }));
      choices.push({ name: '[Cancel]', value: '__cancel__' });

      ensureStdinRaw();
      const chosen = await navSelect({
        message: 'Select an archived conversation to load:',
        choices
      });

      if (isEscapeBack(chosen) || chosen === '__cancel__') return false;

      const raw = await fs.readFile(path.join(this.archiveDir, chosen), 'utf8');
      const loaded = JSON.parse(raw);

      // Archive current if it has unarchived turns or rolling summary
      if (this.hasUnarchivedContent()) {
        await this.archiveCurrent();
      }

      this.current = loaded;
      if (!Array.isArray(this.current.turns)) {
        this.current.turns = [];
      }
      if (!Array.isArray(this.current.timeline)) {
        this.current.timeline = this._turnsToTimelineEntries(this.current.turns);
      }
      await this.saveCurrent();
      console.log(chalk.green(`Loaded session [${loaded.id || chosen}] into active conversation.`));
      return true;
    } catch (err) {
      console.error(chalk.red(`Failed to load session: ${err.message}`));
      return false;
    }
  }

  /**
   * Lists archived sessions with metadata for UI session switchers.
   */
  async listArchivedSessions() {
    try {
      const files = await fs.readdir(this.archiveDir);
      const jsonFiles = files.filter((f) => f.endsWith('.json')).sort().reverse();
      const items = [];
      for (const file of jsonFiles) {
        try {
          const raw = await fs.readFile(path.join(this.archiveDir, file), 'utf8');
          const parsed = JSON.parse(raw);
          const turns = Array.isArray(parsed.turns) ? parsed.turns : [];
          const preview = turns[0]?.content?.slice(0, 100) || parsed.rollingSummary?.slice(0, 100) || 'Empty session';
          items.push({
            filename: file,
            id: parsed.id || file.replace(/\.json$/, ''),
            createdAt: parsed.createdAt || null,
            updatedAt: parsed.updatedAt || null,
            turnCount: turns.length,
            hasSummary: Boolean(parsed.rollingSummary?.trim()),
            preview
          });
        } catch {
          items.push({
            filename: file,
            id: file.replace(/\.json$/, ''),
            createdAt: null,
            updatedAt: null,
            turnCount: 0,
            hasSummary: false,
            preview: ''
          });
        }
      }
      return items;
    } catch {
      return [];
    }
  }

  /**
   * Safely loads a specific archived session file by basename into current.json.
   */
  async loadSessionByFilename(filename) {
    if (!filename || typeof filename !== 'string') {
      throw new Error('Archive filename is required.');
    }
    const base = path.basename(filename);
    if (base !== filename || !base.endsWith('.json')) {
      throw new Error('Invalid archive filename.');
    }
    const targetPath = path.resolve(this.archiveDir, base);
    const archiveRoot = path.resolve(this.archiveDir);
    if (!targetPath.startsWith(`${archiveRoot}${path.sep}`)) {
      throw new Error('Invalid archive path.');
    }

    const raw = await fs.readFile(targetPath, 'utf8');
    const loaded = JSON.parse(raw);

    if (this.hasUnarchivedContent()) {
      await this.archiveCurrent();
    }

      this.current = loaded;
      if (!Array.isArray(this.current.turns)) {
        this.current.turns = [];
      }
      if (!Array.isArray(this.current.timeline)) {
        this.current.timeline = this._turnsToTimelineEntries(this.current.turns);
      }
      await this.saveCurrent();
      return this.getCurrentSessionState();
  }

  getCurrentSessionState() {
    if (!this.current) return null;
    const turns = Array.isArray(this.current.turns) ? this.current.turns : [];
    const timeline = Array.isArray(this.current.timeline)
      ? this.current.timeline
      : this._turnsToTimelineEntries(turns);
    return {
      id: this.current.id,
      createdAt: this.current.createdAt,
      updatedAt: this.current.updatedAt,
      rollingSummary: this.current.rollingSummary || '',
      turns,
      timeline,
      workflowLog: Array.isArray(this.current.workflowLog) ? this.current.workflowLog : []
    };
  }
}
