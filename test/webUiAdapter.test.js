import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  resolveSafeWorkspacePath,
  writeWorkspaceFile,
  deleteWorkspaceEntry,
  getWorkspaceTree
} from '../src/server/workspaceService.js';
import { maskConfigForUi, ensureProjectDirectories, saveConfig } from '../src/config/configManager.js';
import { WebUiAdapter } from '../src/server/webUiAdapter.js';
import { ESCAPE_BACK } from '../src/ui/navPrompt.js';

async function makeTempWorkspace() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-webui-test-'));
  await ensureProjectDirectories(dir, { projectTitle: 'Adapter Test', writingStyle: 'Noir' });
  return dir;
}

test('resolveSafeWorkspacePath blocks traversal and protected paths', () => {
  const cwd = path.resolve(os.tmpdir(), 'qb-safe-root');

  assert.throws(() => resolveSafeWorkspacePath(cwd, '../outside.md'), /not permitted|escapes/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, 'story-bible/../../outside.md'), /not permitted|escapes/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, 'foo\0bar.md'), /Invalid/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.git/config'), /denied/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.quillbot/index/chunks.lance'), /denied/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.quillbot/config.json', { forWrite: true }), /blocked/i);
  assert.throws(() => resolveSafeWorkspacePath(cwd, '.quillbot/state.json', { forWrite: true }), /blocked/i);

  const okRead = resolveSafeWorkspacePath(cwd, '.quillbot/instructions.md');
  assert.equal(okRead.normalized, '.quillbot/instructions.md');

  const okWrite = resolveSafeWorkspacePath(cwd, 'story-bible\\characters.md', { forWrite: true });
  assert.equal(okWrite.normalized, 'story-bible/characters.md');
});

test('writeWorkspaceFile and deleteWorkspaceEntry create backups and maskConfigForUi redacts API keys', async () => {
  const dir = await makeTempWorkspace();
  try {
    const first = await writeWorkspaceFile(dir, 'story-bible/characters.md', '# Cast\n\nElena Vance\n');
    assert.equal(first.path, 'story-bible/characters.md');
    assert.equal(first.backupPath, null);

    const second = await writeWorkspaceFile(dir, 'story-bible/characters.md', '# Cast\n\nElena Vance — Detective\n');
    assert.ok(second.backupPath && second.backupPath.startsWith('.quillbot/backups/'));
    const backupFull = path.join(dir, second.backupPath);
    const backedUpText = await fs.readFile(backupFull, 'utf8');
    assert.match(backedUpText, /Elena Vance/);

    const deleted = await deleteWorkspaceEntry(dir, 'story-bible/characters.md');
    assert.equal(deleted.deletedPath, 'story-bible/characters.md');
    assert.ok(deleted.backupPath && deleted.backupPath.startsWith('.quillbot/backups/'));

    await writeWorkspaceFile(dir, 'story-bible/notes/old-lore.md', '# Old Lore\nSecret');
    const deletedDir = await deleteWorkspaceEntry(dir, 'story-bible/notes');
    assert.equal(deletedDir.deletedPath, 'story-bible/notes');
    assert.ok(deletedDir.backupPath && deletedDir.backupPath.startsWith('.quillbot/backups/'));

    await saveConfig({
      projectTitle: 'Masked Novel',
      groqApiKey: 'gsk_1234567890abcdefXYZ',
      apiTier: 'free'
    }, dir);
    const tree = await getWorkspaceTree(dir, { apiTier: 'free' });
    assert.ok(tree.instructionsFile);

    const masked = maskConfigForUi({
      projectTitle: 'Masked Novel',
      groqApiKey: 'gsk_1234567890abcdefXYZ',
      apiTier: 'free'
    });
    assert.equal(masked.hasGroqApiKey, true);
    assert.equal('groqApiKey' in masked, false);
    assert.match(masked.groqApiKeyMasked, /\.\.\.d?efXYZ|XYZ$/);
    assert.doesNotMatch(masked.groqApiKeyMasked, /1234567890/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('WebUiAdapter promptText, select, reviewDraft, editDocument, stream, and cooldown', async () => {
  const events = [];
  const adapter = new WebUiAdapter({
    sessionId: 'sess-1',
    emit: (event, data) => events.push({ event, data }),
    config: { apiTier: 'paid', cooldownSeconds: 0 }
  });

  // 1. promptText submit + back + cancel
  const p1 = adapter.promptText({ message: '\x1b[36mEnter Beat\x1b[0m', defaultValue: '1' });
  const req1 = events.at(-1);
  assert.equal(req1.event, 'prompt:request');
  assert.equal(req1.data.kind, 'text');
  assert.equal(req1.data.message, 'Enter Beat');
  adapter.resolveRequest(req1.data.requestId, { value: 'Beat Two' });
  assert.equal(await p1, 'Beat Two');

  const p2 = adapter.promptText({ message: 'Back test' });
  adapter.resolveRequest(events.at(-1).data.requestId, { back: true });
  assert.equal(await p2, ESCAPE_BACK);

  const p3 = adapter.promptText({ message: 'Cancel test' });
  adapter.resolveRequest(events.at(-1).data.requestId, { cancelled: true });
  await assert.rejects(p3, (err) => err.name === 'AbortError');

  // 2. select
  const pSel = adapter.select({
    message: 'Pick option',
    choices: [{ name: '\x1b[32mOption A\x1b[0m', value: 'opt_a' }, { name: 'Option B', value: 'opt_b', disabled: 'Locked' }]
  });
  const reqSel = events.at(-1);
  assert.equal(reqSel.data.choices[0].name, 'Option A');
  assert.equal(reqSel.data.choices[1].disabledReason, 'Locked');
  adapter.resolveRequest(reqSel.data.requestId, { value: 'opt_a' });
  assert.equal(await pSel, 'opt_a');

  // 3. reviewDraft with fix_critic selectedIssueIndices
  const pRev = adapter.reviewDraft({
    draftContent: 'Draft text',
    previousContent: 'Old text',
    targetPath: 'project/chapter-01/chapter.md',
    itemLabel: 'Beat 1 Prose',
    criticIssues: [
      { description: 'Issue 0' },
      { description: 'Issue 1' },
      { description: 'Issue 2' }
    ],
    criticChecklist: { planFollowed: true, authorVisionMet: true, instructionsFollowed: false, grammarCorrect: true }
  });
  const reqRev = events.at(-1);
  assert.equal(reqRev.event, 'review:request');
  adapter.resolveRequest(reqRev.data.requestId, {
    action: 'fix_critic',
    content: 'Draft text edited',
    selectedIssueIndices: [0, 2]
  });
  const revResult = await pRev;
  assert.equal(revResult.action, 'fix_critic');
  assert.deepEqual(revResult.selectedIssueIndices, [0, 2]);
  assert.equal(revResult.content, 'Draft text edited');

  // 4. editDocument
  const pDoc = adapter.editDocument({
    kind: 'clarifications',
    title: 'Clarification Answers',
    content: 'Q1: Where?\nA1: Harbor',
    targetPath: 'project/chapter-01/plan.md'
  });
  const reqDoc = events.at(-1);
  assert.equal(reqDoc.event, 'document:editRequest');
  adapter.resolveRequest(reqDoc.data.requestId, {
    submitted: true,
    content: 'Q1: Where?\nA1: Dock 9'
  });
  assert.deepEqual(await pDoc, { submitted: true, content: 'Q1: Where?\nA1: Dock 9' });

  // 5. spinner + stream sink
  const spin = adapter.spinner('\x1b[33mThinking\x1b[0m').start();
  assert.equal(events.at(-1).event, 'spinner:state');
  assert.equal(events.at(-1).data.text, 'Thinking');
  spin.succeed('Done');

  const sink = adapter.createStreamSink({ mode: 'prose', targetPath: 'project/chapter-01/chapter.md', label: 'Beat 1' });
  sink.push('Hello ');
  sink.push('world.');
  sink.end('Hello world.');
  assert.ok(events.some((e) => e.event === 'stream:start' && e.data.mode === 'prose'));
  assert.ok(events.some((e) => e.event === 'stream:delta' && e.data.delta === 'Hello '));
  assert.ok(events.some((e) => e.event === 'stream:end' && e.data.fullText === 'Hello world.'));

  // 6. Paid cooldown skip + abort
  const handler = adapter.createCooldownHandler({ isPaid: true, model: 'test-model' });
  const coolPromise = handler(15, 15);
  const coolTick = events.find((e) => e.event === 'cooldown:tick');
  assert.ok(coolTick);
  assert.equal(adapter.skipCooldown(coolTick.data.requestId), true);
  await coolPromise;
  assert.ok(events.some((e) => e.event === 'cooldown:done' && e.data.skipped === true));

  // Abort cancels pending prompt
  const pPending = adapter.promptText({ message: 'Wait forever' });
  adapter.abort();
  await assert.rejects(pPending, (err) => err.name === 'AbortError');
});
