import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { getEffectiveTierPolicy, isPaidTier } from '../src/llm/tierPolicy.js';
import { getDefaultConfig, loadConfig, saveConfig, validateAndSaveConfigUpdate } from '../src/config/configManager.js';
import { chunkDocument } from '../src/rag/chunker.js';
import { updateStorySoFar } from '../src/config/condensedManager.js';
import { learnFromAuthorChange, updateTasteEntry, getAuthorTastePath } from '../src/config/tasteManager.js';
import { resolveSafeWorkspacePath } from '../src/server/workspaceService.js';
import { expandTagReferencesForRag } from '../src/parsers/tagParser.js';
import { saveMemoryRawFile } from '../src/server/memoryService.js';

test('tierPolicy defaults to off (unrestricted BYOK), free restricts, paid unrestricts', () => {
  const off = getEffectiveTierPolicy({});
  assert.equal(off.mode, 'off');
  assert.equal(off.isPaid, true);
  assert.equal(off.allowReferences, true);
  assert.equal(off.allowHighReasoning, true);
  assert.equal(off.enforceCooldown, false);

  const free = getEffectiveTierPolicy({ tierSimulation: 'free' });
  assert.equal(free.mode, 'free');
  assert.equal(free.isPaid, false);
  assert.equal(free.allowReferences, false);
  assert.equal(free.allowHighReasoning, false);
  assert.equal(free.enforceCooldown, true);
  assert.equal(isPaidTier({ tierSimulation: 'free', apiTier: 'paid' }), false);

  const paid = getEffectiveTierPolicy({ tierSimulation: 'paid' });
  assert.equal(paid.mode, 'paid');
  assert.equal(paid.isPaid, true);
  assert.equal(isPaidTier({ tierSimulation: 'paid', apiTier: 'free' }), true);

  assert.equal(getDefaultConfig().tierSimulation, 'off');
});

test('configManager validates cooldownSeconds strictly (empty string/null never silently becomes 0)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-cfg-fix-'));
  try {
    const base = getDefaultConfig();
    base.groqApiKey = 'gsk_test_key_1234567890';
    base.cooldownSeconds = 45;
    await saveConfig(base, tmpDir);

    const saved = await validateAndSaveConfigUpdate(tmpDir, {
      cooldownSeconds: '',
      tierSimulation: 'free',
      skipProbe: true
    });
    assert.equal(saved.config.cooldownSeconds, 45);
    assert.equal(saved.config.tierSimulation, 'free');

    const reloaded = await loadConfig(tmpDir);
    assert.equal(reloaded.cooldownSeconds, 45);
    assert.equal(reloaded.tierSimulation, 'free');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('chunker does NOT drop oversized opening paragraph of a section', () => {
  const hugeFirstPara = Array.from({ length: 220 }, (_, i) => `Sentence number ${i} carries vivid worldbuilding detail.`).join(' ');
  const content = `# Opening\n\n${hugeFirstPara}\n\nShort closing line.`;
  const chunks = chunkDocument({
    relativePath: 'story-bible/world-and-lore.md',
    content,
    chunkSizeTokens: 120,
    chunkOverlapTokens: 20
  });
  assert.ok(chunks.length >= 2, 'oversized first paragraph should be split into multiple chunks');
  assert.ok(chunks.some((c) => c.text.includes('Sentence number 0')), 'must preserve start of oversized opening paragraph');
  assert.ok(chunks.some((c) => c.text.includes('Short closing line.')), 'must preserve following paragraph');
});

test('condensedManager updateStorySoFar for Chapter 1 does NOT overwrite Chapter 10', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-ch1-ch10-'));
  try {
    const ssfPath = path.join(tmpDir, '.condensed', 'story-so-far.md');
    await fs.mkdir(path.dirname(ssfPath), { recursive: true });
    await fs.writeFile(
      ssfPath,
      '# Story So Far\n\n## Chapter 10: The Storm\nCaptain Vance sails north.\n\n## Chapter 1: Dawn\nOld chapter 1 text.\n',
      'utf8'
    );

    const updated = await updateStorySoFar({
      chapterNum: 1,
      chapterTitle: 'Dawn Revised',
      summaryText: 'New chapter 1 text.',
      cwd: tmpDir
    });
    assert.ok(updated.includes('## Chapter 10: The Storm'), 'Chapter 10 heading must survive');
    assert.ok(updated.includes('Captain Vance sails north.'), 'Chapter 10 body must survive');
    assert.ok(updated.includes('New chapter 1 text.'), 'Chapter 1 should be updated');
    assert.ok(!updated.includes('Old chapter 1 text.'), 'Old Chapter 1 text should be replaced');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('workspaceService blocks deleting/renaming .quillbot directory and memoryService rejects invalid target', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-ws-sec-'));
  try {
    assert.throws(() => resolveSafeWorkspacePath(tmpDir, '.quillbot', { forWrite: true }), /protected directory/i);
    await assert.rejects(
      () => saveMemoryRawFile(tmpDir, { target: 'typo-target', content: 'oops' }),
      /Invalid memory target/i
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('tagParser blocks normalized path traversal into story-bible/references/ in free mode', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-tag-sec-'));
  try {
    const refDir = path.join(tmpDir, 'story-bible', 'references');
    await fs.mkdir(refDir, { recursive: true });
    await fs.writeFile(path.join(refDir, 'secret.md'), 'Secret paid lore token XYZ999.', 'utf8');

    const resFree = await expandTagReferencesForRag({
      queryText: 'Check @story-bible/sub/../references/secret.md',
      cwd: tmpDir,
      config: { tierSimulation: 'free' }
    });
    assert.equal(resFree.directChunks.length, 0, 'free simulation must block normalized reference path');

    const resOff = await expandTagReferencesForRag({
      queryText: 'Check @story-bible/sub/../references/secret.md',
      cwd: tmpDir,
      config: { tierSimulation: 'off' }
    });
    assert.equal(resOff.directChunks.length, 1, 'off (BYOK) mode must allow reference path');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('tasteManager updateTasteEntry preserves omitted intent or tasteLesson', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-taste-fix-'));
  try {
    const mockClient = {
      chatCompletion: async () => JSON.stringify({
        shouldRecord: true,
        updatedProfileMarkdown: '#### Prose, Diction & Dialogue Taste\n- Spare dialogue.',
        intent: 'Original intent statement',
        tasteLesson: 'Original craft lesson',
        exactChanges: []
      })
    };
    const saved = await learnFromAuthorChange({
      cwd: tmpDir,
      groqClient: mockClient,
      config: { generation: { enableTasteLearning: true } },
      scope: 'writing',
      sourcePath: 'project/chapter-01/chapter.md',
      changeKind: 'review_retry',
      feedbackText: 'Tighten the dialogue and cut melodrama in this exchange.'
    });
    assert.equal(saved.learned, true);
    const upd = await updateTasteEntry({
      cwd: tmpDir,
      lessonId: saved.lessonId,
      scope: 'writing',
      tasteLesson: 'Updated lesson text'
    });
    assert.equal(upd.updated, true);
    const raw = await fs.readFile(getAuthorTastePath(tmpDir), 'utf8');
    assert.ok(raw.includes('Original intent statement'), 'omitted intent must not be wiped');
    assert.ok(raw.includes('Updated lesson text'), 'provided tasteLesson must be updated');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
