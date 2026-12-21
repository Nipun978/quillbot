import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import chalk from 'chalk';
import { createSpinner } from '../ui/renderer.js';

function resolveOllamaExecutable() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const candidates = [
      path.join(localAppData, 'Programs', 'Ollama', 'ollama.exe'),
      path.join(programFiles, 'Ollama', 'ollama.exe')
    ];
    for (const candidate of candidates) {
      if (fsSync.existsSync(candidate)) return candidate;
    }
  } else {
    const candidates = [
      '/usr/local/bin/ollama',
      '/opt/homebrew/bin/ollama',
      '/usr/bin/ollama',
      '/Applications/Ollama.app/Contents/Resources/ollama'
    ];
    for (const candidate of candidates) {
      if (fsSync.existsSync(candidate)) return candidate;
    }
  }
  return 'ollama';
}

/**
 * Checks whether the given base URL points to a local Ollama instance
 */
export function isLocalOllama(baseUrl = '') {
  try {
    const url = new URL(baseUrl);
    return (
      url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '::1' ||
      url.hostname === '0.0.0.0'
    );
  } catch {
    return (
      baseUrl.includes('127.0.0.1') ||
      baseUrl.includes('localhost') ||
      baseUrl.includes('0.0.0.0')
    );
  }
}

/**
 * Probes the Ollama /api/tags endpoint with a short timeout
 */
export async function probeOllama(baseUrl = 'http://127.0.0.1:11434', timeoutMs = 2000) {
  try {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const res = await fetch(`${cleanBase}/api/tags`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Spawns the `ollama serve` background process detached so it stays alive
 */
export function startOllamaProcess() {
  try {
    const exe = resolveOllamaExecutable();
    const child = spawn(exe, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      shell: exe === 'ollama' && process.platform === 'win32'
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Polls the Ollama endpoint until it responds or maxWaitMs expires
 */
export async function waitForOllama(baseUrl = 'http://127.0.0.1:11434', maxWaitMs = 12000) {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const startTime = Date.now();
  while (Date.now() - startTime < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 600));
    const isUp = await probeOllama(cleanBase, 1500);
    if (isUp) {
      return true;
    }
  }
  return false;
}

/**
 * Automatically pulls an embedding model from Ollama if not present
 */
export async function pullOllamaModel(baseUrl = 'http://127.0.0.1:11434', model = 'embeddinggemma', onStatus = null) {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const msg = `Pulling Ollama model '${model}'... (one-time setup)`;
  const spinner = onStatus ? null : createSpinner(msg).start();
  onStatus?.({ phase: 'pulling', message: msg, ok: true });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 600000);
  try {
    const res = await fetch(`${cleanBase}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model, stream: false }),
      signal: controller.signal
    });

    if (res.ok) {
      const okMsg = `Ollama model '${model}' downloaded successfully.`;
      spinner?.succeed(okMsg);
      onStatus?.({ phase: 'pulled', message: okMsg, ok: true });
      return true;
    } else {
      const errText = await res.text();
      const warnMsg = `Failed to auto-pull '${model}': ${errText}. Run 'ollama pull ${model}' manually.`;
      spinner?.warn(warnMsg);
      onStatus?.({ phase: 'pull_error', message: warnMsg, ok: false });
      return false;
    }
  } catch (err) {
    const warnMsg = `Error pulling '${model}': ${err.message}. Run 'ollama pull ${model}' manually.`;
    spinner?.warn(warnMsg);
    onStatus?.({ phase: 'pull_error', message: warnMsg, ok: false });
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Ensures Ollama server is running. If not running on local address,
 * starts `ollama serve` automatically in background and waits for it.
 */
export async function ensureOllamaRunning({
  baseUrl = 'http://127.0.0.1:11434',
  onStatus = null
} = {}) {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const isUp = await probeOllama(cleanBase, 2000);

  if (isUp) {
    onStatus?.({ phase: 'ready', message: 'Ollama server connected.', ok: true });
    return { ok: true, alreadyRunning: true };
  }

  // If remote address, we cannot auto-start
  if (!isLocalOllama(cleanBase)) {
    const errMsg = `Could not connect to remote Ollama server at ${cleanBase}.`;
    onStatus?.({ phase: 'offline', message: errMsg, ok: false });
    return {
      ok: false,
      error: errMsg
    };
  }

  const startMsg = "Ollama not running. Starting 'ollama serve' in background...";
  const spinner = onStatus ? null : createSpinner(startMsg).start();
  onStatus?.({ phase: 'starting', message: startMsg, ok: true });
  const spawned = startOllamaProcess();

  if (!spawned) {
    const failMsg = "Could not spawn 'ollama serve'. Ensure Ollama is installed and in your PATH.";
    spinner?.fail(failMsg);
    onStatus?.({ phase: 'error', message: failMsg, ok: false });
    return {
      ok: false,
      error: 'Ollama command not found in PATH.'
    };
  }

  const ready = await waitForOllama(cleanBase, 12000);
  if (ready) {
    const okMsg = "Ollama server started successfully ('ollama serve').";
    spinner?.succeed(okMsg);
    onStatus?.({ phase: 'ready', message: okMsg, ok: true });
    return { ok: true, autoStarted: true };
  } else {
    const warnMsg = "Launched 'ollama serve', but server did not respond within timeout.";
    spinner?.warn(warnMsg);
    onStatus?.({ phase: 'offline', message: warnMsg, ok: false });
    return {
      ok: false,
      error: `Could not connect to Ollama at ${cleanBase} after auto-start attempt.`
    };
  }
}
