import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import chokidar from 'chokidar';
import {
  hasConfig,
  loadConfig,
  getDefaultConfig,
  ensureProjectDirectories
} from '../config/configManager.js';
import { GroqClient } from '../llm/groqClient.js';
import { OllamaEmbedder } from '../rag/embedder.js';
import { VectorStore } from '../rag/vectorStore.js';
import { CrossEncoderReranker } from '../rag/reranker.js';
import { syncAllFiles, startFileWatcher } from '../rag/fileSync.js';
import { ConversationManager } from '../workflows/conversationMgr.js';
import { createIdeServer } from './server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function openBrowserUrl(url) {
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {}
}

function listenWithFallback(server, host, preferredPort) {
  return new Promise((resolve, reject) => {
    const tryListen = (portToTry) => {
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' && portToTry !== 0) {
          server.removeListener('error', onError);
          tryListen(0);
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(portToTry, host, () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      });
    };
    tryListen(preferredPort);
  });
}

/**
 * Boots Quillbot's local services and launches the 3-pane Web IDE HTTP/WebSocket server.
 */
export async function startWebServer({
  cwd = process.cwd(),
  port = 4173,
  openBrowser = true
} = {}) {
  const resolvedCwd = path.resolve(cwd);
  const configured = await hasConfig(resolvedCwd);
  const config = configured ? await loadConfig(resolvedCwd) : getDefaultConfig();

  if (configured) {
    await ensureProjectDirectories(resolvedCwd, config);
  }

  const embedder = new OllamaEmbedder(config);
  const vectorStore = new VectorStore(config, resolvedCwd);
  if (configured) {
    await vectorStore.init();
  }
  const reranker = new CrossEncoderReranker(config);
  const groqClient = new GroqClient(config, resolvedCwd);
  const conversationMgr = new ConversationManager({ cwd: resolvedCwd, groqClient, config });
  if (configured) {
    await conversationMgr.init();
  }

  const initialOllamaStatus = { ok: false, checking: true, error: 'Checking Ollama...' };
  const webDistPath = path.resolve(__dirname, '../../web/dist');
  const ideServer = createIdeServer({
    cwd: resolvedCwd,
    config,
    groqClient,
    vectorStore,
    embedder,
    reranker,
    conversationMgr,
    ollamaStatus: initialOllamaStatus,
    webDistPath
  });

  // Check/auto-start Ollama in the background so the IDE UI opens immediately
  embedder.checkConnection({
    autoStart: true,
    onStatus: (info) => {
      const msgText = typeof info === 'string'
        ? info
        : (info?.message || info?.error || 'Checking Ollama...');
      const ok = typeof info === 'object' && info !== null && typeof info.ok === 'boolean' ? info.ok : false;
      ideServer.broadcast('ollama:status', {
        ok,
        checking: !ok,
        error: ok ? '' : String(msgText),
        message: String(msgText)
      });
    }
  })
    .then(async (nextStatus) => {
      ideServer.setOllamaStatus(nextStatus);
      if (!nextStatus?.ok) {
        console.log(chalk.yellow(`  [Ollama Warning] ${nextStatus?.error || 'Ollama offline'}`));
      }
      if (configured && nextStatus?.ok) {
        try {
          const res = await syncAllFiles({ cwd: resolvedCwd, vectorStore, embedder, config: ideServer.getConfig() });
          if (res.hasChanges) {
            ideServer.broadcast('rag:syncState', { isSyncing: false, result: res });
          }
        } catch {}
      }
    })
    .catch((err) => {
      const nextStatus = { ok: false, error: err?.message || 'Ollama offline' };
      ideServer.setOllamaStatus(nextStatus);
      console.log(chalk.yellow(`  [Ollama Warning] ${nextStatus.error}`));
    });

  // Background RAG file watcher
  const ragWatcher = startFileWatcher({
    cwd: resolvedCwd,
    vectorStore,
    embedder,
    config: () => ideServer.getConfig(),
    onSync: (res) => {
      ideServer.broadcast('rag:syncState', { isSyncing: false, source: 'watcher', result: res });
    }
  });

  // Lightweight UI file watcher (covers exports, instructions.md, and author-taste.md)
  let uiDebounce = null;
  const changedBatch = new Set();
  const uiWatcher = chokidar.watch(
    [
      path.join(resolvedCwd, 'story-bible'),
      path.join(resolvedCwd, 'project'),
      path.join(resolvedCwd, '.condensed'),
      path.join(resolvedCwd, 'exports'),
      path.join(resolvedCwd, '.quillbot', 'instructions.md'),
      path.join(resolvedCwd, '.quillbot', 'author-taste.md')
    ],
    {
      ignoreInitial: true,
      persistent: true,
      ignored: (p) => p.replace(/\\/g, '/').includes('/.quillbot/index')
    }
  );

  const queueUiRefresh = (filePath) => {
    const rel = path.relative(resolvedCwd, filePath).replace(/\\/g, '/');
    changedBatch.add(rel);
    if (uiDebounce) clearTimeout(uiDebounce);
    uiDebounce = setTimeout(() => {
      const paths = Array.from(changedBatch);
      changedBatch.clear();
      ideServer.broadcast('workspace:filesChanged', { paths, source: 'watcher' });
    }, 250);
  };

  uiWatcher.on('add', queueUiRefresh).on('change', queueUiRefresh).on('unlink', queueUiRefresh);

  const boundPort = await listenWithFallback(ideServer.server, '127.0.0.1', port);
  const url = `http://127.0.0.1:${boundPort}`;

  console.log(chalk.bold.hex('#7C3AED')('\n  Quillbot 3-Pane IDE Server'));
  console.log(chalk.cyan(`  Workspace: ${resolvedCwd}`));
  console.log(chalk.green(`  Local URL: ${url}\n`));

  if (openBrowser) {
    openBrowserUrl(url);
  }

  const shutdown = async () => {
    try { await ragWatcher?.close(); } catch {}
    try { await uiWatcher?.close(); } catch {}
    await ideServer.close();
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { ...ideServer, url, port: boundPort, ragWatcher, uiWatcher };
}
