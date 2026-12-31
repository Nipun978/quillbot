import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { env as hfEnv } from '@huggingface/transformers';
import { probeOllama, isLocalOllama, waitForOllama } from '../rag/ollamaManager.js';
import { CrossEncoderReranker } from '../rag/reranker.js';
import { probeApiKey } from '../llm/quotaManager.js';

const execFileAsync = promisify(execFile);

export const OLLAMA_WIN_INSTALLER_URL = 'https://ollama.com/download/OllamaSetup.exe';

function getWindowsOllamaCandidates() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  return [
    path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(programFiles, 'Ollama', 'ollama.exe')
  ];
}

function getPosixOllamaCandidates() {
  return [
    '/usr/local/bin/ollama',
    '/opt/homebrew/bin/ollama',
    '/usr/bin/ollama',
    '/Applications/Ollama.app/Contents/Resources/ollama'
  ];
}

/**
 * Locates the Ollama CLI binary on the host machine.
 */
export async function findOllamaBinary({ execFn = execFileAsync } = {}) {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const { stdout } = await execFn(lookupCmd, ['ollama'], { timeout: 3000 });
    const firstLine = String(stdout || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (firstLine && fsSync.existsSync(firstLine)) {
      return firstLine;
    }
  } catch {}

  const candidates = process.platform === 'win32'
    ? getWindowsOllamaCandidates()
    : getPosixOllamaCandidates();

  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {}
  }

  return null;
}

/**
 * Checks whether the ONNX cross-encoder reranker files are cached on disk.
 */
export async function isRerankerCached(modelId = 'Xenova/ms-marco-MiniLM-L-6-v2') {
  const safeModelFolder = `models--${String(modelId).replace(/\//g, '--')}`;
  const candidateRoots = [
    hfEnv?.cacheDir,
    path.join(os.homedir(), '.cache', 'huggingface', 'hub'),
    path.join(process.cwd(), 'node_modules', '@huggingface', 'transformers', '.cache')
  ].filter(Boolean);

  for (const root of candidateRoots) {
    const pathsToCheck = [
      path.join(root, modelId),
      path.join(root, safeModelFolder)
    ];
    for (const p of pathsToCheck) {
      try {
        const entries = await fs.readdir(p);
        if (entries.length > 0) {
          return true;
        }
      } catch {}
    }
  }
  return false;
}

/**
 * Checks all Quillbot runtime and system dependencies.
 */
export async function checkDependencies({
  ollamaUrl = 'http://127.0.0.1:11434',
  embeddingModel = 'embeddinggemma',
  rerankerModel = 'Xenova/ms-marco-MiniLM-L-6-v2',
  groqApiKey = '',
  hasAnyProviderKey = false,
  probeModel = '',
  groqBaseUrl = '',
  probeGroq = false,
  findBinaryFn = findOllamaBinary,
  probeOllamaFn = probeOllama,
  fetchFn = fetch,
  rerankerCachedFn = isRerankerCached,
  probeGroqFn = probeApiKey
} = {}) {
  const cleanUrl = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const isLocal = isLocalOllama(cleanUrl);

  // 1. Runtime & LanceDB native binding
  let lancedbOk = false;
  let runtimeError = '';
  try {
    await import('@lancedb/lancedb');
    lancedbOk = true;
  } catch (err) {
    runtimeError = err?.message || 'Failed to load @lancedb/lancedb';
  }

  // 2. Ollama binary & HTTP server
  const binaryPath = isLocal ? await findBinaryFn() : null;
  const serviceRunning = await probeOllamaFn(cleanUrl, 2500);

  // 3. Embedding model availability in Ollama
  let embeddingModelReady = false;
  let availableModels = [];
  if (serviceRunning) {
    try {
      const res = await fetchFn(`${cleanUrl}/api/tags`, {
        method: 'GET',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3500)
      });
      if (res.ok) {
        const data = await res.json();
        availableModels = (data.models || []).map((m) => m.name);
        embeddingModelReady = availableModels.some(
          (name) => name === embeddingModel || name.startsWith(`${embeddingModel}:`)
        );
      }
    } catch {}
  }

  // 4. Local ONNX reranker cache
  const rerankerCached = await rerankerCachedFn(rerankerModel);

  // 5. LLM Provider Key(s) / Groq API Key
  const hasGroqKey = Boolean(String(groqApiKey || '').trim());
  const llmConfigured = hasGroqKey || Boolean(hasAnyProviderKey);
  let groqProbe = null;
  if (hasGroqKey && probeGroq) {
    try {
      groqProbe = await probeGroqFn({
        apiKey: groqApiKey.trim(),
        ...(probeModel ? { model: probeModel } : {}),
        ...(groqBaseUrl ? { baseUrl: groqBaseUrl } : {})
      });
    } catch (err) {
      groqProbe = { valid: false, error: err?.message || 'Probe failed' };
    }
  }

  const ollamaInstalled = isLocal ? Boolean(binaryPath || serviceRunning) : true;
  const ragReady = Boolean(lancedbOk && serviceRunning && embeddingModelReady);
  const allReady = Boolean(lancedbOk && serviceRunning && embeddingModelReady && rerankerCached && llmConfigured);

  return {
    checkedAt: new Date().toISOString(),
    platform: process.platform,
    runtime: {
      ok: lancedbOk,
      nodeVersion: process.versions.node,
      error: runtimeError
    },
    ollama: {
      isLocal,
      baseUrl: cleanUrl,
      installed: ollamaInstalled,
      binaryPath,
      running: serviceRunning,
      embeddingModel,
      embeddingModelReady,
      availableModels
    },
    reranker: {
      modelId: rerankerModel,
      cached: rerankerCached
    },
    groq: {
      configured: hasGroqKey,
      probe: groqProbe
    },
    ragReady,
    allReady
  };
}

/**
 * Starts `ollama serve` using the discovered binary path so it succeeds even
 * when PATH hasn't been refreshed after a fresh Windows install.
 */
export async function startOllamaWithBinary(binaryPath = null) {
  const exe = binaryPath || (await findOllamaBinary()) || 'ollama';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(exe, ['serve'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.once('error', () => finish(false));
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
      setTimeout(() => {
        if (!settled) {
          child.unref();
          finish(true);
        }
      }, 250);
    } catch {
      finish(false);
    }
  });
}

function downloadFileWithProgress(url, destPath, onProgress = null, redirectDepth = 0) {
  if (redirectDepth > 5) {
    return Promise.reject(new Error('Too many redirects while downloading Ollama installer.'));
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    return Promise.reject(new Error(`Invalid download URL: ${url}`));
  }
  if (parsedUrl.protocol !== 'https:') {
    return Promise.reject(new Error(`Refusing non-HTTPS installer download URL: ${url}`));
  }

  const ALLOWED_DOWNLOAD_HOSTS = new Set([
    'ollama.com',
    'www.ollama.com',
    'github.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com'
  ]);
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    return Promise.reject(new Error(`Refusing installer download from untrusted host: ${parsedUrl.hostname}`));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let activeFileStream = null;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      const cleanup = () => {
        try { fsSync.unlinkSync(destPath); } catch {}
        reject(err);
      };
      if (activeFileStream) {
        activeFileStream.close(cleanup);
      } else {
        cleanup();
      }
    };

    const req = https.get(parsedUrl, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsedUrl).toString();
        } catch (err) {
          fail(err);
          return;
        }
        downloadFileWithProgress(nextUrl, destPath, onProgress, redirectDepth + 1)
          .then((p) => { if (!settled) { settled = true; resolve(p); } })
          .catch(fail);
        return;
      }

      if (res.statusCode !== 200) {
        res.resume();
        fail(new Error(`Download failed with HTTP ${res.statusCode}`));
        return;
      }

      const total = Number(res.headers['content-length'] || 0);
      let downloaded = 0;
      const fileStream = fsSync.createWriteStream(destPath);
      activeFileStream = fileStream;

      res.on('error', fail);
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (onProgress && total > 0) {
          onProgress({
            step: 'ollama-download',
            status: 'running',
            percent: Math.min(99, Math.round((downloaded / total) * 100)),
            message: `Downloading Ollama installer (${Math.round(downloaded / 1048576)} / ${Math.round(total / 1048576)} MB)...`
          });
        }
      });

      res.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close(() => {
          if (!settled) {
            settled = true;
            resolve(destPath);
          }
        });
      });
      fileStream.on('error', fail);
    });

    req.setTimeout(120000, () => {
      req.destroy(new Error('Ollama installer download timed out.'));
    });
    req.on('error', fail);
  });
}

/**
 * Installs Ollama on Windows (via official OllamaSetup.exe silent install, or
 * winget fallback) if not already installed, then ensures `ollama serve` is running.
 */
export async function installAndStartOllama({
  ollamaUrl = 'http://127.0.0.1:11434',
  onProgress = null
} = {}) {
  const cleanUrl = String(ollamaUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
  if (await probeOllama(cleanUrl, 2000)) {
    onProgress?.({ step: 'ollama-service', status: 'done', percent: 100, message: 'Ollama is already running.' });
    return { ok: true, alreadyRunning: true };
  }

  let binaryPath = await findOllamaBinary();

  if (!binaryPath) {
    if (process.platform !== 'win32') {
      throw new Error('Automatic Ollama installation is currently supported on Windows. Please install Ollama from https://ollama.com and retry.');
    }

    onProgress?.({
      step: 'ollama-download',
      status: 'running',
      percent: 0,
      message: 'Downloading official OllamaSetup.exe...'
    });

    const installerPath = path.join(os.tmpdir(), `OllamaSetup-${Date.now()}.exe`);

    try {
      await downloadFileWithProgress(OLLAMA_WIN_INSTALLER_URL, installerPath, onProgress);
      onProgress?.({
        step: 'ollama-install',
        status: 'running',
        percent: 50,
        message: 'Installing Ollama silently on your system...'
      });

      await execFileAsync(installerPath, ['/VERYSILENT', '/NORESTART', '/SUPPRESSMSGBOXES'], {
        timeout: 180000,
        windowsHide: true
      });
    } catch (downloadOrInstallErr) {
      // Fallback to winget if available
      onProgress?.({
        step: 'ollama-install',
        status: 'running',
        percent: 40,
        message: 'Trying Windows Package Manager (winget) for Ollama...'
      });
      try {
        await execFileAsync(
          'winget',
          ['install', '--id', 'Ollama.Ollama', '-e', '--silent', '--accept-package-agreements', '--accept-source-agreements'],
          { timeout: 240000, windowsHide: true }
        );
      } catch (wingetErr) {
        throw new Error(
          `Could not auto-install Ollama (installer: ${downloadOrInstallErr?.message || 'unknown'}; winget: ${wingetErr?.message || 'unknown'}). Please install manually from https://ollama.com.`
        );
      }
    } finally {
      try { await fs.unlink(installerPath); } catch {}
    }

    binaryPath = await findOllamaBinary();
    if (!binaryPath && !(await probeOllama(cleanUrl, 2000))) {
      throw new Error('Ollama installer finished, but ollama.exe was not found yet. Try clicking Re-check.');
    }
  }

  onProgress?.({
    step: 'ollama-service',
    status: 'running',
    percent: 60,
    message: 'Starting local Ollama background service...'
  });

  if (!(await probeOllama(cleanUrl, 1500))) {
    await startOllamaWithBinary(binaryPath);
    const up = await waitForOllama(cleanUrl, 18000);
    if (!up) {
      throw new Error(`Started Ollama, but server did not respond at ${cleanUrl}.`);
    }
  }

  onProgress?.({
    step: 'ollama-service',
    status: 'done',
    percent: 100,
    message: 'Ollama service is running.'
  });
  return { ok: true, binaryPath };
}

/**
 * Pulls an Ollama embedding model with streaming progress events.
 */
export async function pullOllamaModelStreaming({
  baseUrl = 'http://127.0.0.1:11434',
  model = 'embeddinggemma',
  onProgress = null
} = {}) {
  const cleanBase = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
  onProgress?.({
    step: 'ollama-model',
    status: 'running',
    percent: 0,
    message: `Pulling '${model}' embedding model...`
  });

  const res = await fetch(`${cleanBase}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Failed to pull '${model}': ${errText || `HTTP ${res.status}`}`);
  }

  if (!res.body) {
    onProgress?.({ step: 'ollama-model', status: 'done', percent: 100, message: `Model '${model}' ready.` });
    return true;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const parseAndHandleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let evt;
    try {
      evt = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (evt.error) {
      throw new Error(evt.error);
    }
    const total = Number(evt.total || 0);
    const completed = Number(evt.completed || 0);
    const percent = total > 0 ? Math.min(99, Math.round((completed / total) * 100)) : undefined;
    onProgress?.({
      step: 'ollama-model',
      status: 'running',
      percent,
      message: evt.status ? `${evt.status}${percent !== undefined ? ` (${percent}%)` : ''}` : `Pulling '${model}'...`
    });
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      parseAndHandleLine(line);
    }
  }
  if (buffer.trim()) {
    parseAndHandleLine(buffer);
  }

  onProgress?.({
    step: 'ollama-model',
    status: 'done',
    percent: 100,
    message: `Embedding model '${model}' is ready.`
  });
  return true;
}

/**
 * Downloads and caches the local ONNX cross-encoder reranker model.
 */
export async function prewarmReranker({
  modelId = 'Xenova/ms-marco-MiniLM-L-6-v2',
  onProgress = null
} = {}) {
  onProgress?.({
    step: 'reranker',
    status: 'running',
    percent: 20,
    message: `Downloading & verifying local ONNX reranker (${modelId})...`
  });
  const reranker = new CrossEncoderReranker({ rag: { rerankerModel: modelId } });
  await reranker._load();
  onProgress?.({
    step: 'reranker',
    status: 'done',
    percent: 100,
    message: `Local ONNX reranker (${modelId}) cached and ready.`
  });
  return true;
}
