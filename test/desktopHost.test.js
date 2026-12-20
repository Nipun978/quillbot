import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { startDesktopServer } from '../src/server/desktopHost.js';

test('DesktopHost manages library selection, project creation, and clean hot-switching between novels', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'quillbot-host-test-'));
  const libraryDir = path.join(tmpRoot, 'WorkspaceLibrary');
  await fs.mkdir(libraryDir, { recursive: true });

  let globalState = {
    lastLibraryDir: '',
    recentLibraries: [],
    groqApiKey: 'gsk_desktop_test_key',
    apiTier: 'free',
    cooldownSeconds: 45,
    rateLimits: {},
    models: { small: 'openai/gpt-oss-20b', large: 'openai/gpt-oss-120b' },
    ollama: { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 768 },
    setupCompleted: true,
    skippedOllama: true
  };

  const host = await startDesktopServer({
    port: 0,
    webDistPath: null,
    autoEnsureOllamaOnBoot: false,
    runSync: async () => ({ hasChanges: false, indexedCount: 0, deletedCount: 0 }),
    dependencyChecker: async () => ({
      checkedAt: new Date().toISOString(),
      platform: process.platform,
      runtime: { ok: true, nodeVersion: process.versions.node },
      ollama: {
        isLocal: true,
        baseUrl: 'http://127.0.0.1:11434',
        installed: true,
        binaryPath: 'ollama',
        running: true,
        embeddingModel: 'embeddinggemma',
        embeddingModelReady: true,
        availableModels: ['embeddinggemma:latest']
      },
      reranker: { modelId: 'Xenova/ms-marco-MiniLM-L-6-v2', cached: true },
      groq: { configured: true, probe: null },
      ragReady: true,
      allReady: true
    }),
    desktopBridge: {
      isElectron: true,
      getGlobalConfig: async () => ({ ...globalState }),
      saveGlobalConfig: async (patch) => {
        globalState = { ...globalState, ...patch };
        return { ...globalState };
      },
      pickFolder: async () => libraryDir,
      revealInExplorer: async () => {}
    }
  });

  try {
    // 1. Before any project is mounted, /api/bootstrap returns 409
    const noProjRes = await fetch(`${host.url}/api/bootstrap`);
    assert.equal(noProjRes.status, 409);

    // 2. Pick workspace library via File Explorer bridge
    const pickRes = await fetch(`${host.url}/api/desktop/library/pick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(pickRes.status, 200);
    const pickBody = await pickRes.json();
    assert.equal(pickBody.canceled, false);
    assert.equal(path.resolve(pickBody.libraryDir), path.resolve(libraryDir));

    // 3. Create Project A and open immediately
    const createARes = await fetch(`${host.url}/api/desktop/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Clockwork Harbor',
        writingStyle: 'Atmospheric nautical mystery',
        synopsis: 'A harbor watchman finds an impossible compass.',
        autoLaunchInit: true,
        openNow: true
      })
    });
    assert.equal(createARes.status, 200);
    const createdA = await createARes.json();
    assert.equal(createdA.opened, true);
    assert.equal(createdA.pendingInitSynopsis, 'A harbor watchman finds an impossible compass.');

    const bootARes = await fetch(`${host.url}/api/bootstrap`);
    assert.equal(bootARes.status, 200);
    const bootA = await bootARes.json();
    assert.equal(bootA.projectTitle, 'Clockwork Harbor');

    // 4. Create Project B (without opening yet), then hot-switch to B
    const createBRes = await fetch(`${host.url}/api/desktop/projects/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Glass Citadel',
        writingStyle: 'Epic fantasy',
        openNow: false
      })
    });
    assert.equal(createBRes.status, 200);
    const createdB = await createBRes.json();
    assert.equal(createdB.opened, false);

    // Still on Project A
    const stillA = await (await fetch(`${host.url}/api/bootstrap`)).json();
    assert.equal(stillA.projectTitle, 'Clockwork Harbor');

    // Switch to Project B
    const openBRes = await fetch(`${host.url}/api/desktop/projects/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectDir: createdB.project.dir })
    });
    assert.equal(openBRes.status, 200);

    const bootB = await (await fetch(`${host.url}/api/bootstrap`)).json();
    assert.equal(bootB.projectTitle, 'Glass Citadel');

    // 5. Close active project back to Library Hub
    const closeRes = await fetch(`${host.url}/api/desktop/projects/close`, { method: 'POST' });
    assert.equal(closeRes.status, 200);
    const afterCloseRes = await fetch(`${host.url}/api/bootstrap`);
    assert.equal(afterCloseRes.status, 409);
  } finally {
    await host.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('DesktopHost automatically detects and starts stopped Ollama server on app launch', async () => {
  let ollamaRunning = false;
  let startCalls = 0;

  const host = await startDesktopServer({
    port: 0,
    webDistPath: null,
    autoEnsureOllamaOnBoot: true,
    findBinaryFn: async () => 'C:\\Users\\demo\\AppData\\Local\\Programs\\Ollama\\ollama.exe',
    probeOllamaFn: async () => ollamaRunning,
    startOllamaFn: async () => {
      startCalls += 1;
      ollamaRunning = true;
      return true;
    },
    waitForOllamaFn: async () => ollamaRunning,
    dependencyChecker: async () => ({
      checkedAt: new Date().toISOString(),
      platform: process.platform,
      runtime: { ok: true, nodeVersion: process.versions.node },
      ollama: {
        isLocal: true,
        baseUrl: 'http://127.0.0.1:11434',
        installed: true,
        binaryPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Ollama\\ollama.exe',
        running: ollamaRunning,
        embeddingModel: 'embeddinggemma',
        embeddingModelReady: ollamaRunning,
        availableModels: ollamaRunning ? ['embeddinggemma:latest'] : []
      },
      reranker: { modelId: 'Xenova/ms-marco-MiniLM-L-6-v2', cached: true },
      groq: { configured: true, probe: null },
      ragReady: ollamaRunning,
      allReady: ollamaRunning
    }),
    desktopBridge: {
      isElectron: true,
      getGlobalConfig: async () => ({
        lastLibraryDir: '',
        recentLibraries: [],
        groqApiKey: 'gsk_test',
        apiTier: 'free',
        ollama: { baseUrl: 'http://127.0.0.1:11434', embeddingModel: 'embeddinggemma', embeddingDimensions: 768 },
        setupCompleted: true,
        skippedOllama: false
      }),
      saveGlobalConfig: async (p) => p
    }
  });

  try {
    const res = await fetch(`${host.url}/api/desktop/state?checkDeps=1`);
    assert.equal(res.status, 200);
    const state = await res.json();
    assert.equal(startCalls, 1);
    assert.equal(state.dependencyStatus.ollama.running, true);
    assert.equal(state.dependencyStatus.allReady, true);
  } finally {
    await host.close();
  }
});
