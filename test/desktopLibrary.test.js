import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ensureLibrary,
  listLibraryProjects,
  createLibraryProject,
  importExistingProject,
  renameLibraryProject,
  removeLibraryProject,
  consumePendingInitSynopsis,
  getLibraryMetaPath
} from '../src/desktop/libraryManager.js';
import { checkDependencies } from '../src/desktop/dependencyManager.js';
import { saveConfig, getDefaultConfig, loadConfig } from '../src/config/configManager.js';

test('LibraryManager creates workspace library, multiple projects, computes stats, renames and removes', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-lib-test-'));
  try {
    const libraryDir = path.join(tmpRoot, 'MyLibrary');
    await ensureLibrary(libraryDir);
    const metaRaw = await fs.readFile(getLibraryMetaPath(libraryDir), 'utf8');
    const meta = JSON.parse(metaRaw);
    assert.equal(meta.version, 1);
    assert.deepEqual(meta.projects, []);

    // Create two projects with the same title to verify slug collision handling
    const p1 = await createLibraryProject({
      libraryDir,
      title: 'The Salt Cartographer',
      writingStyle: 'Close third-person maritime realism',
      synopsis: 'A cartographer hunts a sunken beacon.',
      autoLaunchInit: true,
      defaults: {
        groqApiKey: 'gsk_test_inherited_key',
        apiTier: 'paid',
        cooldownSeconds: 0
      }
    });
    const p2 = await createLibraryProject({
      libraryDir,
      title: 'The Salt Cartographer',
      writingStyle: 'First-person noir',
      defaults: {
        groqApiKey: 'gsk_test_inherited_key',
        apiTier: 'free'
      }
    });

    assert.equal(path.basename(p1.projectDir), 'the-salt-cartographer');
    assert.equal(path.basename(p2.projectDir), 'the-salt-cartographer-2');

    // Verify config does NOT copy plaintext global key into project config.json (inherited in memory by desktopHost)
    const loaded1 = await loadConfig(p1.projectDir);
    assert.equal(loaded1.groqApiKey, '');
    assert.equal(loaded1.apiTier, 'paid');
    assert.equal(loaded1.cooldownSeconds, 0);

    // Write a chapter file to project 1 and verify word count + chapter count aggregation
    const chDir = path.join(p1.projectDir, 'project', 'chapter-01');
    await fs.mkdir(chDir, { recursive: true });
    await fs.writeFile(
      path.join(chDir, 'chapter.md'),
      '<!-- BEAT 1 -->\nCold brine slapped the green pilings along pier four.\n',
      'utf8'
    );

    const list = await listLibraryProjects(libraryDir);
    assert.equal(list.length, 2);
    const summary1 = list.find((item) => item.dir === p1.projectDir);
    assert.ok(summary1);
    assert.equal(summary1.chaptersCount, 1);
    assert.equal(summary1.wordCount, 9);

    // Pending synopsis is consumed once
    const syn = await consumePendingInitSynopsis(libraryDir, p1.projectDir);
    assert.equal(syn, 'A cartographer hunts a sunken beacon.');
    const synAgain = await consumePendingInitSynopsis(libraryDir, p1.projectDir);
    assert.equal(synAgain, '');

    // Rename project 2
    const renamed = await renameLibraryProject({
      libraryDir,
      projectIdOrDir: p2.project.id,
      newTitle: 'Harbor of Glass'
    });
    assert.equal(renamed.title, 'Harbor of Glass');

    // Remove project 2 with deleteFiles=true
    const removed = await removeLibraryProject({
      libraryDir,
      projectIdOrDir: p2.project.id,
      deleteFiles: true
    });
    assert.equal(removed.deletedFiles, true);

    const afterDelete = await listLibraryProjects(libraryDir);
    assert.equal(afterDelete.length, 1);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('LibraryManager auto-discovers and imports existing Quillbot novel folders', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-import-test-'));
  try {
    const libraryDir = path.join(tmpRoot, 'Library');
    await fs.mkdir(libraryDir, { recursive: true });

    // Pre-existing project inside library before library.json exists
    const existingInside = path.join(libraryDir, 'ash-and-iron');
    await saveConfig({ ...getDefaultConfig(), projectTitle: 'Ash and Iron' }, existingInside);

    // External project outside library
    const externalDir = path.join(tmpRoot, 'ExternalNovel');
    await fs.mkdir(path.join(externalDir, 'story-bible'), { recursive: true });
    await fs.writeFile(path.join(externalDir, 'story-bible', 'characters.md'), '# Characters\n', 'utf8');

    const discovered = await listLibraryProjects(libraryDir);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].title, 'Ash and Iron');

    const imported = await importExistingProject({
      libraryDir,
      sourceDir: externalDir,
      defaults: { groqApiKey: 'gsk_imported' }
    });
    assert.equal(imported.project.isExternal, true);
    assert.equal(imported.project.hasStoryBible, true);

    const all = await listLibraryProjects(libraryDir);
    assert.equal(all.length, 2);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('DependencyManager accurately detects missing vs healthy Ollama, model, reranker, and Groq key', async () => {
  const missingStatus = await checkDependencies({
    groqApiKey: '',
    findBinaryFn: async () => null,
    probeOllamaFn: async () => false,
    rerankerCachedFn: async () => false
  });
  assert.equal(missingStatus.runtime.ok, true);
  assert.equal(missingStatus.ollama.installed, false);
  assert.equal(missingStatus.ollama.running, false);
  assert.equal(missingStatus.ollama.embeddingModelReady, false);
  assert.equal(missingStatus.reranker.cached, false);
  assert.equal(missingStatus.groq.configured, false);
  assert.equal(missingStatus.allReady, false);

  const healthyStatus = await checkDependencies({
    groqApiKey: 'gsk_valid_mock',
    findBinaryFn: async () => 'C:\\Ollama\\ollama.exe',
    probeOllamaFn: async () => true,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ models: [{ name: 'embeddinggemma:latest' }] })
    }),
    rerankerCachedFn: async () => true
  });
  assert.equal(healthyStatus.runtime.ok, true);
  assert.equal(healthyStatus.ollama.installed, true);
  assert.equal(healthyStatus.ollama.running, true);
  assert.equal(healthyStatus.ollama.embeddingModelReady, true);
  assert.equal(healthyStatus.reranker.cached, true);
  assert.equal(healthyStatus.groq.configured, true);
  assert.equal(healthyStatus.allReady, true);
});
