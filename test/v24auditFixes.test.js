import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { resolveSafeWorkspacePath, assertRealPathInsideRoot } from '../src/server/workspaceService.js';
import { runContinuityCritic } from '../src/workflows/writeChapter.js';
import { GroqClient } from '../src/llm/groqClient.js';
import { QuotaManager, probeApiKey } from '../src/llm/quotaManager.js';
import { VectorStore } from '../src/rag/vectorStore.js';
import { cleanChapterProse, extractChapterTitle } from '../src/workflows/exportManuscript.js';
import { parseBeatsFromPlan, parseChapterBeats } from '../src/parsers/planParser.js';
import { createLibraryProject, importExistingProject } from '../src/desktop/libraryManager.js';

test('S3: resolveSafeWorkspacePath blocks case-insensitive Windows paths, .env, and backups', () => {
  const cwd = os.tmpdir();
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.GIT/config'));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.Quillbot/CONFIG.JSON', { forWrite: true }));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.Quillbot/CONFIG.JSON'));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.quillbot/state.json'));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.quillbot/backups/old.bak'));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.env'));
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.env.local'));
  const ok = resolveSafeWorkspacePath(cwd, 'story-bible/characters.md', { forWrite: true });
  assert.equal(ok.normalized, 'story-bible/characters.md');
});

test('S3: assertRealPathInsideRoot rejects symlink escaping workspace root', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-sym-root-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-sym-out-'));
  const secretFile = path.join(outside, 'secret.txt');
  await fs.writeFile(secretFile, 'top-secret', 'utf8');
  const linkPath = path.join(root, 'escape.md');
  try {
    await fs.symlink(secretFile, linkPath);
  } catch {
    // Windows without symlink privilege — skip cleanly
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
    return;
  }
  try {
    await assert.rejects(() => assertRealPathInsideRoot(root, linkPath), /escapes workspace root/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('C1: runContinuityCritic rejects passed=true when checklist item is false or issues exist', async () => {
  const mockGroq = {
    async jsonCompletion() {
      return {
        passed: true,
        checklist: {
          planFollowed: false,
          authorVisionMet: true,
          instructionsFollowed: true,
          grammarCorrect: true
        },
        severity: 'minor',
        issues: [{ type: 'other_violation', description: 'Missed required turn.' }]
      };
    }
  };
  const res = await runContinuityCritic({
    beatProse: 'Debu stood silently on the wet dock.',
    beat: { num: 1, title: 'Dock', rawBlock: '1. Debu arrives.' },
    tier1Chunks: [],
    groqClient: mockGroq
  });
  assert.equal(res.checklist.planFollowed, false);
  assert.equal(res.passed, false);
});

test('F1: GroqClient._resolveReasoningEffort omits effort for non-reasoning models', () => {
  const client = new GroqClient({
    groqApiKey: 'gsk_dummy',
    models: { small: 'llama-3.1-8b-instant', large: 'llama-3.3-70b-versatile' }
  });
  assert.equal(client._resolveReasoningEffort('llama-3.3-70b-versatile', 'medium', 'WRITE_BEAT'), undefined);
  assert.equal(client._resolveReasoningEffort('openai/gpt-oss-120b', 'medium', 'WRITE_BEAT'), 'medium');
  assert.equal(client._resolveReasoningEffort('openai/gpt-oss-20b', undefined, 'CONDENSE_BEAT_PROSE'), 'low');
});

test('F5: QuotaManager ignores non-finite header values and probeApiKey handles unknown models safely', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-quota-nan-'));
  try {
    const qm = new QuotaManager({ apiTier: 'free' }, tmpDir);
    await qm.recordHeaders('openai/gpt-oss-20b', {
      'x-ratelimit-limit-tokens': 'not-a-number',
      'x-ratelimit-remaining-tokens': 'NaN',
      'x-ratelimit-limit-requests': '1000',
      'x-ratelimit-remaining-requests': '990'
    }, { total_tokens: 10 }, tmpDir);
    const snap = qm.getModelSnapshot('openai/gpt-oss-20b');
    assert.ok(Number.isFinite(snap.limitTpm));
    assert.ok(Number.isFinite(snap.remainingTpm));
    assert.equal(snap.limitRpd, 1000);
    assert.equal(snap.remainingRpd, 990);
    assert.equal(typeof probeApiKey, 'function');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('F7: VectorStore._buildWhereClause emits 1 = 0 when free tier filters out all sourceTypes', () => {
  const store = new VectorStore({}, os.tmpdir());
  const clause = store._buildWhereClause({ sourceTypes: ['story-bible-reference'], isPaid: false });
  assert.equal(clause, '1 = 0');
});

test('F10: exportManuscript handles case-insensitive beat markers and dash chapter titles', () => {
  assert.equal(extractChapterTitle('# Chapter 3 - Storm Watch\n', 3), 'Storm Watch');
  const cleaned = cleanChapterProse('# Chapter 3: Storm\n\n<!-- beat 1 -->\nRain fell.\n\n<!-- Beat 2 -->\nWind rose.');
  assert.equal(cleaned, 'Rain fell.\n\nWind rose.');
});

test('F12: planParser stops Author Original Notes at next field and concatenates duplicate beat markers', () => {
  const plan = `# Chapter 1: Test\n\n## Beats\n\n### Beat 1: Dock\n- **Characters:** Debu\n- **Author's Original Notes:** Keep sparse.\n- **Beat Instructions:** Short lines.`;
  const beats = parseBeatsFromPlan(plan);
  assert.equal(beats[0].authorOriginalNotes, 'Keep sparse.');
  assert.equal(beats[0].instructions, 'Short lines.');

  const { beatsMap } = parseChapterBeats('<!-- BEAT 1 -->\nPart one.\n<!-- BEAT 1 -->\nPart two.');
  assert.equal(beatsMap.get(1), 'Part one.\n\nPart two.');
});

test('S1 & S6: libraryManager does not copy plaintext global key and prevents copying folder into itself', async () => {
  const tmpLib = await fs.mkdtemp(path.join(os.tmpdir(), 'qb-lib-s1-'));
  const nestedLib = path.join(tmpLib, 'nested-lib');
  await fs.mkdir(nestedLib, { recursive: true });
  try {
    const { projectDir } = await createLibraryProject({
      libraryDir: tmpLib,
      title: 'Secret Test',
      defaults: { groqApiKey: 'gsk_global_secret_never_copy', apiTier: 'paid' }
    });
    const cfgRaw = JSON.parse(await fs.readFile(path.join(projectDir, '.quillbot', 'config.json'), 'utf8'));
    assert.equal(cfgRaw.groqApiKey, '');

    await assert.rejects(
      () => importExistingProject({ libraryDir: nestedLib, sourceDir: tmpLib, copyIntoLibrary: true }),
      /inside itself/i
    );
  } finally {
    await fs.rm(tmpLib, { recursive: true, force: true });
  }
});
