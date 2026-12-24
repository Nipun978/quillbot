import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { QuotaManager, parseResetDurationSeconds } from '../src/llm/quotaManager.js';
import { parseClarificationQuestions, serializeClarificationQuestions } from '../src/parsers/planParser.js';
import { WebUiAdapter } from '../src/server/webUiAdapter.js';
import { writeWorkspaceFile } from '../src/server/workspaceService.js';
import { ensureProjectDirectories } from '../src/config/configManager.js';
import { ConversationManager } from '../src/workflows/conversationMgr.js';
import { filterMentionedChapterOrPlanFiles } from '../src/workflows/chatBible.js';
import { runAutonomousAgent } from '../src/workflows/autonomousAgent.js';

test('parseResetDurationSeconds and QuotaManager.enforceSmartRateLimit respect free-tier cooldown & TPM headers', async () => {
  assert.equal(parseResetDurationSeconds('7.2s'), 8);
  assert.equal(parseResetDurationSeconds('1m5s'), 65);
  assert.equal(parseResetDurationSeconds('500ms'), 1);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v23-quota-'));
  try {
    const qm = new QuotaManager({ apiTier: 'free', models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' } }, dir);
    qm.recordGenerationEnd();

    const waitCalls = [];
    const waited = await qm.enforceSmartRateLimit({
      modelKey: 'large',
      resolvedModel: 'openai/gpt-oss-120b',
      cooldownSeconds: 20,
      isPaid: false,
      onWait: async (remaining, total) => {
        waitCalls.push({ remaining, total });
      }
    });
    assert.ok(waited >= 19 && waited <= 20);
    assert.equal(waitCalls.length, 1);

    await qm.recordHeaders('openai/gpt-oss-20b', {
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '6000',
      'x-ratelimit-reset-tokens': '10s'
    }, { total_tokens: 200 }, dir);

    const smallWait = await qm.enforceSmartRateLimit({
      modelKey: 'small',
      resolvedModel: 'openai/gpt-oss-20b',
      cooldownSeconds: 45,
      isPaid: false,
      estimatedTokens: 1000,
      onWait: async () => {
        throw new Error('Should not wait when small model TPM is ample');
      }
    });
    assert.equal(smallWait, 0);

    await qm.recordHeaders('openai/gpt-oss-20b', {
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '300',
      'x-ratelimit-reset-tokens': '9s'
    }, { total_tokens: 7700 }, dir);

    let tpmWaited = 0;
    await qm.enforceSmartRateLimit({
      modelKey: 'small',
      resolvedModel: 'openai/gpt-oss-20b',
      cooldownSeconds: 45,
      isPaid: false,
      estimatedTokens: 1200,
      onWait: async (rem) => {
        tpmWaited = rem;
      }
    });
    assert.ok(tpmWaited >= 9);

    const paidQm = new QuotaManager({ apiTier: 'paid' }, dir);
    paidQm.recordGenerationEnd();
    const paidWait = await paidQm.enforceSmartRateLimit({
      modelKey: 'large',
      resolvedModel: 'openai/gpt-oss-120b',
      cooldownSeconds: 45,
      isPaid: true
    });
    assert.equal(paidWait, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('parseClarificationQuestions and serializeClarificationQuestions round-trip per-beat Q&A', () => {
  const md = `# Chapter Plan Clarifications: The Harbor Gate

### Beat 1: Low Tide
- **Q1:** Does Maren draw her brass dividers or stay silent?
  **Answer:** 
- **Q2:** How close does Vance stand to the winch?
  **Answer:** Two paces back.

### Beat 2: The Bell
- **Q1:** Who rings the harbor bell first?
  **Answer:** 
`;
  const parsed = parseClarificationQuestions(md);
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].beatNum, 1);
  assert.equal(parsed.items[0].qLabel, 'Q1');
  assert.equal(parsed.items[1].answer, 'Two paces back.');
  assert.equal(parsed.items[2].beatNum, 2);

  parsed.items[0].answer = 'She keeps her hand in her coat.';
  const serialized = serializeClarificationQuestions(parsed.items.filter((i) => i.answer));
  assert.match(serialized, /### Beat 1: Low Tide/);
  assert.match(serialized, /She keeps her hand in her coat\./);
  assert.doesNotMatch(serialized, /### Beat 2/);
});

test('writeWorkspaceFile supports skipBackup for throttled autosaves', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v23-autosave-'));
  try {
    await ensureProjectDirectories(dir, { projectTitle: 'Autosave Test' });
    await writeWorkspaceFile(dir, 'story-bible/characters.md', '# Cast\nInitial\n');
    const second = await writeWorkspaceFile(dir, 'story-bible/characters.md', '# Cast\nSecond\n', { skipBackup: true });
    assert.equal(second.backupPath, null);
    const third = await writeWorkspaceFile(dir, 'story-bible/characters.md', '# Cast\nThird\n', { skipBackup: false });
    assert.ok(third.backupPath && third.backupPath.startsWith('.quillbot/backups/'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ConversationManager retains full display timeline even when turns are compressed into rollingSummary', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v23-timeline-'));
  try {
    await ensureProjectDirectories(dir, { projectTitle: 'Timeline Test' });
    const mockGroq = {
      async chatCompletion() {
        return 'Compressed summary of earlier turns.';
      }
    };
    const mgr = new ConversationManager({
      cwd: dir,
      groqClient: mockGroq,
      config: { generation: { slidingChatWindowTurns: 4 } }
    });
    await mgr.init();

    for (let i = 1; i <= 8; i++) {
      await mgr.appendTimelineEntry({ id: `u-${i}`, kind: 'user', content: `Message ${i}` });
      await mgr.addTurn('user', `Message ${i}`);
      await mgr.appendTimelineEntry({ id: `a-${i}`, kind: 'assistant', content: `Reply ${i}` });
      await mgr.addTurn('assistant', `Reply ${i}`);
    }
    await mgr.appendTimelineEntry({
      id: 'agent-plan:p1',
      kind: 'agent-plan',
      content: '',
      agentPlan: { planId: 'p1', title: 'Plan Ch 1', intent: 'plan_chapter', steps: [{ id: 's1', label: 'Beat 1', status: 'done' }] }
    });

    const state = mgr.getCurrentSessionState();
    assert.ok(state.rollingSummary.includes('Compressed summary'), 'LLM rollingSummary should be updated');
    assert.ok(state.turns.length < 16, 'LLM sliding window turns should be compressed');
    assert.equal(state.timeline.length, 17, 'UI timeline must preserve ALL entries without wiping older turns');
    assert.equal(state.timeline[0].content, 'Message 1');
    assert.equal(state.timeline.at(-1).kind, 'agent-plan');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('filterMentionedChapterOrPlanFiles restricts @ attachments strictly to chapter and plan files', () => {
  const filtered = filterMentionedChapterOrPlanFiles([
    'story-bible/characters.md',
    'project/chapter-01/chapter.md',
    'project/chapter-02/plan.md',
    'project/chapter-01/summary.md',
    '.quillbot/instructions.md'
  ]);
  assert.deepEqual(filtered, ['project/chapter-01/chapter.md', 'project/chapter-02/plan.md']);
});

test('runAutonomousAgent plans beat-by-beat with autofill & per-beat clarifications before beat draft, then writes beat-by-beat with per-beat review', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v23-agent-'));
  try {
    await ensureProjectDirectories(dir, { projectTitle: 'Agent Novel', writingStyle: 'Sparse maritime realism' });
    await fs.writeFile(path.join(dir, 'story-bible', 'characters.md'), '## Maren Solis\nCartographer.\n', 'utf8');

    const promptOrder = [];
    const observedDefaults = [];
    const reviewedLabels = [];

    const adapter = new WebUiAdapter({
      sessionId: 'agent-test-beat',
      emit: () => {},
      config: { apiTier: 'free', cooldownSeconds: 0 }
    });

    const origEmit = adapter.emit;
    adapter.emit = (event, data) => {
      origEmit(event, data);
      if (event === 'prompt:request') {
        setImmediate(() => {
          if (data.kind === 'preflight') {
            adapter.resolveRequest(data.requestId, { decision: 'proceed' });
          } else if (data.kind === 'text') {
            observedDefaults.push({ message: data.message, defaultValue: data.defaultValue });
            promptOrder.push(`text:${data.message.slice(0, 28)}`);
            adapter.resolveRequest(data.requestId, { value: data.defaultValue || 'Autofilled response' });
          } else if (data.kind === 'clarification_step') {
            promptOrder.push(`clarify:beat${data.beatNum}:${data.qLabel}`);
            adapter.resolveRequest(data.requestId, { value: 'She hides the brass ledger under oilcloth.' });
          } else if (data.kind === 'select') {
            promptOrder.push(`select:${data.message.slice(0, 25)}`);
            if (data.message.includes('Beat 1 planned')) {
              adapter.resolveRequest(data.requestId, { value: 'write' });
            } else if (data.message.includes('Beat 1 written')) {
              adapter.resolveRequest(data.requestId, { value: 'end_chapter' });
            } else {
              adapter.resolveRequest(data.requestId, { value: data.choices?.[0]?.value });
            }
          }
        });
      } else if (event === 'review:request') {
        setImmediate(() => {
          promptOrder.push(`review:${data.itemLabel}`);
          reviewedLabels.push(data.itemLabel);
          adapter.resolveRequest(data.requestId, { action: 'accept', content: data.draftContent });
        });
      }
    };

    const qm = new QuotaManager({ apiTier: 'free', models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' } }, dir);
    let planBeatPromptSawClarification = false;

    const mockGroq = {
      quotaManager: qm,
      async jsonCompletion({ workflow }) {
        if (workflow === 'AGENT_INTENT_ROUTER') {
          return {
            intent: 'plan_and_write_chapter',
            chapterNum: 1,
            guidance: 'Maren meets Vance on Pier Four before dawn.',
            autofill: {
              chapterEvents: 'Maren meets Vance at Pier Four and hides the ledger.',
              chapterNotes: 'Keep dialogue clipped.',
              beats: [{ events: 'Maren checks the mooring line and conceals the ledger.', notes: 'Quiet tension.' }]
            },
            summary: 'Plan and write Chapter 1 beat-by-beat'
          };
        }
        if (workflow === 'CONTINUITY_CRITIC') {
          return {
            passed: true,
            severity: 'none',
            checklist: { planFollowed: true, authorVisionMet: true, instructionsFollowed: true, grammarCorrect: true },
            issues: []
          };
        }
        return {};
      },
      async chatCompletion({ workflow, messages }) {
        if (workflow === 'PLAN_CHAPTER') {
          throw new Error('Must NOT plan entire chapter in one go!');
        }
        if (workflow === 'PLAN_CHAPTER_HEADER') {
          return `# Chapter 1: Low Water\n\n## Chapter Summary\nMaren meets Vance on Pier Four.\n\n## Chapter Instructions\nKeep dialogue clipped.`;
        }
        if (workflow === 'PLAN_BEAT_QUESTIONS') {
          return `### Beat 1: Low Tide Mooring\n- **Q1:** Where does Maren conceal the ledger?\n  **Answer:** `;
        }
        if (workflow === 'PLAN_CHAPTER_BEAT') {
          const userMsg = messages.find((m) => m.role === 'user')?.content || '';
          if (userMsg.includes('She hides the brass ledger under oilcloth.')) {
            planBeatPromptSawClarification = true;
          }
          return `### Beat 1: Low Tide Mooring\n- **Characters:** Maren Solis, Tarek Vance\n- **Setting:** Pier Four\n- **Beat Outline:**\n1. Maren conceals the ledger under oilcloth and checks the line.\n- **Author's Notes:** Quiet tension.\n- **Beat Instructions:** Crisp pacing.`;
        }
        if (workflow === 'CONDENSE_BEAT' || workflow === 'CONDENSE_BEAT_PROSE') return '- Beat summary.';
        if (workflow === 'CHAPTER_SUMMARY') return 'Chapter 1 summary: Maren met Vance at Pier Four.';
        if (workflow === 'UPDATE_STORY_SO_FAR') return '# Story So Far\n- Ch 1: Pier Four.';
        return '';
      },
      async streamChatCompletion({ onChunk }) {
        const prose = 'Cold brine slapped the pilings as Maren stowed the oilcloth bundle beneath the gunwale.';
        onChunk?.(prose);
        return prose;
      }
    };

    const config = {
      projectTitle: 'Agent Novel',
      writingStyle: 'Sparse maritime realism',
      groqApiKey: 'gsk_test_dummy',
      apiTier: 'free',
      cooldownSeconds: 0,
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
      generation: { enableContinuityCritic: true, enableTasteLearning: false }
    };
    const emptyEmbedder = { async embedQuery() { return new Array(4).fill(0.1); } };
    const emptyVectorStore = { async hybridSearch() { return []; }, async syncFile() {} };
    const emptyReranker = { async rerank() { return []; } };

    const res = await runAutonomousAgent({
      message: "Let's write chapter 1 where Maren meets Vance at Pier Four and hides the ledger.",
      cwd: dir,
      groqClient: mockGroq,
      vectorStore: emptyVectorStore,
      embedder: emptyEmbedder,
      reranker: emptyReranker,
      conversationMgr: null,
      config,
      ui: adapter
    });

    assert.equal(res.completed, true);
    assert.equal(planBeatPromptSawClarification, true, 'Beat clarification answers must be passed into Beat 1 planning prompt');
    assert.ok(observedDefaults.some((d) => d.defaultValue.includes('Pier Four')), 'Chapter events prompt should be autofilled');
    assert.ok(observedDefaults.some((d) => d.defaultValue.includes('conceals the ledger')), 'Beat 1 prompt should be autofilled');
    assert.ok(reviewedLabels.includes('Chapter 1 Foundation'));
    assert.ok(reviewedLabels.includes('Chapter 1 Beat 1 Plan'));
    assert.ok(reviewedLabels.includes('Beat 1 Prose'), 'Writing must pause for human review on every individual beat');

    const clarifyIdx = promptOrder.findIndex((p) => p.startsWith('clarify:beat1'));
    const beatReviewIdx = promptOrder.findIndex((p) => p === 'review:Chapter 1 Beat 1 Plan');
    assert.ok(clarifyIdx !== -1 && beatReviewIdx !== -1 && clarifyIdx < beatReviewIdx, 'Clarifications for Beat 1 must happen BEFORE Beat 1 plan review');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runAutonomousAgent delivers @chapter attachments to Q&A and Story Bible edits and enforces free-tier cooldown', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-v23-mentions-'));
  try {
    await ensureProjectDirectories(dir, { projectTitle: 'Mention Test', writingStyle: 'Clear' });
    await fs.writeFile(path.join(dir, 'story-bible', 'characters.md'), '# Characters\n\n## Maren\nCartographer.\n', 'utf8');
    await fs.mkdir(path.join(dir, 'project', 'chapter-01'), { recursive: true });
    await fs.writeFile(path.join(dir, 'project', 'chapter-01', 'plan.md'), '# Chapter 1: Harbor\n', 'utf8');
    await fs.writeFile(path.join(dir, 'project', 'chapter-01', 'chapter.md'), '<!-- BEAT 1 -->\nCaptain Lyra carried an amber sextant.\n', 'utf8');

    const cooldownWaits = [];
    const qm = new QuotaManager({ apiTier: 'free', models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' } }, dir);
    qm.recordGenerationEnd();

    const adapter = new WebUiAdapter({
      sessionId: 'mention-test',
      emit: (event, data) => {
        if (event === 'prompt:request') {
          setImmediate(() => {
            if (data.kind === 'preflight') {
              adapter.resolveRequest(data.requestId, { decision: 'proceed' });
            } else {
              adapter.resolveRequest(data.requestId, { value: data.defaultValue || 'Add Captain Lyra from chapter 1.' });
            }
          });
        }
        if (event === 'review:request') {
          setImmediate(() => {
            adapter.resolveRequest(data.requestId, { action: 'accept', content: data.draftContent });
          });
        }
      },
      config: { apiTier: 'free', cooldownSeconds: 12 }
    });
    adapter.createCooldownHandler = () => async (remaining) => {
      cooldownWaits.push(remaining);
    };

    let qaSystemPrompt = '';
    let bibleEditUserPrompt = '';

    const mockGroq = {
      quotaManager: qm,
      async jsonCompletion({ workflow }) {
        if (workflow === 'AGENT_INTENT_ROUTER') {
          return { intent: 'story_question', summary: 'Answer question using attached chapter' };
        }
        return {};
      },
      async chatCompletion({ workflow, messages }) {
        if (workflow === 'IMPROVISE_GENERAL_QUERY') return 'Captain Lyra amber sextant';
        if (workflow === 'EDIT_BIBLE_FILE' || workflow === 'CREATE_BIBLE_ENTRY') {
          bibleEditUserPrompt = messages.find((m) => m.role === 'user')?.content || '';
          return '## Captain Lyra\nCarries an amber sextant.';
        }
        return '';
      },
      async streamChatCompletion({ messages, onChunk }) {
        qaSystemPrompt = messages.find((m) => m.role === 'system')?.content || '';
        const txt = 'Captain Lyra carried an amber sextant in Chapter 1.';
        onChunk?.(txt);
        return txt;
      }
    };

    const config = {
      projectTitle: 'Mention Test',
      apiTier: 'free',
      cooldownSeconds: 12,
      models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' }
    };
    const emptyEmbedder = { async embedQuery() { return new Array(4).fill(0.1); } };
    const emptyVectorStore = { async hybridSearch() { return []; } };
    const emptyReranker = { async rerank() { return []; } };

    // 1. Q&A with @project/chapter-01/chapter.md
    await runAutonomousAgent({
      message: 'What did Captain Lyra carry?',
      cwd: dir,
      groqClient: mockGroq,
      vectorStore: emptyVectorStore,
      embedder: emptyEmbedder,
      reranker: emptyReranker,
      conversationMgr: null,
      config,
      ui: adapter,
      editorContext: {
        includeActiveFile: false,
        mentionedFiles: ['project/chapter-01/chapter.md', 'story-bible/characters.md']
      }
    });
    assert.ok(cooldownWaits.length >= 1 && cooldownWaits[0] >= 11, 'Story Q&A must enforce free-tier cooldown');
    assert.match(qaSystemPrompt, /amber sextant/, 'Attached chapter content must reach Q&A system prompt');
    assert.doesNotMatch(qaSystemPrompt, /Attached @File \(story-bible\/characters\.md\)/, 'Non-chapter/plan files must be filtered out of @ mentions');

    // 2. Story Bible edit with @project/chapter-01/chapter.md
    const bibleRes = await runAutonomousAgent({
      message: 'Add Captain Lyra from chapter 1 to characters.md',
      cwd: dir,
      groqClient: mockGroq,
      vectorStore: emptyVectorStore,
      embedder: emptyEmbedder,
      reranker: emptyReranker,
      conversationMgr: null,
      config,
      ui: adapter,
      editorContext: {
        includeActiveFile: false,
        mentionedFiles: ['project/chapter-01/chapter.md']
      },
      intentOverride: {
        intent: 'bible_edit',
        bibleFile: 'characters.md',
        bibleInstruction: 'Add Captain Lyra based on Chapter 1.',
        summary: 'Add Lyra to characters.md'
      }
    });
    assert.equal(bibleRes.completed, true);
    assert.match(bibleEditUserPrompt, /amber sextant/, 'Attached chapter content must reach Story Bible edit prompt');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
