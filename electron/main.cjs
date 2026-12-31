const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } = require('electron');

let mainWindow = null;
let desktopServer = null;
let isQuitting = false;

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

function getUserDataPaths() {
  const userDataDir = app.getPath('userData');
  return {
    userDataDir,
    statePath: path.join(userDataDir, 'app-state.json'),
    secretPath: path.join(userDataDir, 'credentials.enc')
  };
}

let configWriteChain = Promise.resolve();
let vaultEncryptionStatus = { available: true, warning: '' };

function getDefaultGlobalConfig() {
  return {
    lastLibraryDir: '',
    recentLibraries: [],
    groqApiKey: process.env.GROQ_API_KEY || '',
    providerKeys: {},
    clearedProviders: [],
    tierSimulation: 'off',
    apiTier: 'free',
    cooldownSeconds: 45,
    rateLimits: {},
    models: {
      small: 'openai/gpt-oss-20b',
      large: 'openai/gpt-oss-120b'
    },
    modelSlots: {
      large: { provider: 'groq', model: 'openai/gpt-oss-120b' },
      small: { provider: 'groq', model: 'openai/gpt-oss-20b' }
    },
    providers: {},
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      embeddingModel: 'embeddinggemma',
      embeddingDimensions: 768
    },
    setupCompleted: false,
    skippedOllama: false,
    windowBounds: {
      width: 1440,
      height: 920
    }
  };
}

async function atomicWriteFile(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmp, data, 'utf8');
    await fs.rename(tmp, filePath);
  } catch {
    try { await fs.unlink(tmp); } catch {}
    await fs.writeFile(filePath, data, 'utf8');
  }
}

async function readSecretVault(secretPath) {
  try {
    const raw = await fs.readFile(secretPath);
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed.encrypted) {
      if (!safeStorage.isEncryptionAvailable()) {
        vaultEncryptionStatus = {
          available: false,
          warning: 'OS encryption (safeStorage) is currently unavailable; encrypted API keys cannot be decrypted right now.'
        };
        return { keys: {}, unreadable: true };
      }
      const decrypted = safeStorage.decryptString(Buffer.from(parsed.data, 'base64'));
      vaultEncryptionStatus = { available: true, warning: '' };
      if (parsed.version === 2) {
        const obj = JSON.parse(decrypted);
        return { keys: obj && typeof obj === 'object' ? obj : {}, unreadable: false };
      }
      // Migrate legacy v1 single Groq key
      return { keys: decrypted ? { groq: decrypted } : {}, unreadable: false };
    }
    // Legacy plaintext file detected — warn loudly instead of failing silently
    vaultEncryptionStatus = {
      available: safeStorage.isEncryptionAvailable(),
      warning: safeStorage.isEncryptionAvailable()
        ? ''
        : 'OS encryption is unavailable; refusing to persist new API keys in plaintext.'
    };
    if (parsed.plain) {
      return { keys: { groq: String(parsed.plain) }, unreadable: false };
    }
    return { keys: {}, unreadable: false };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      vaultEncryptionStatus = {
        available: safeStorage.isEncryptionAvailable(),
        warning: safeStorage.isEncryptionAvailable()
          ? ''
          : 'OS encryption (safeStorage) is unavailable; use environment variables for API keys.'
      };
      return { keys: {}, unreadable: false };
    }
    vaultEncryptionStatus = {
      available: safeStorage.isEncryptionAvailable(),
      warning: `Could not read encrypted credential vault: ${err.message || err}`
    };
    return { keys: {}, unreadable: true };
  }
}

async function writeSecretVault(secretPath, keysMap = {}) {
  const cleanMap = {};
  for (const [k, v] of Object.entries(keysMap || {})) {
    const cleanVal = String(v || '').trim();
    if (cleanVal) {
      cleanMap[String(k).toLowerCase()] = cleanVal;
    }
  }
  await fs.mkdir(path.dirname(secretPath), { recursive: true });
  if (Object.keys(cleanMap).length === 0) {
    try { await fs.unlink(secretPath); } catch {}
    return { saved: true, encrypted: true };
  }
  if (!safeStorage.isEncryptionAvailable()) {
    vaultEncryptionStatus = {
      available: false,
      warning: 'OS encryption (safeStorage) is unavailable; refusing silent plaintext storage. Set API keys via environment variables instead.'
    };
    throw new Error(vaultEncryptionStatus.warning);
  }
  const encryptedBuf = safeStorage.encryptString(JSON.stringify(cleanMap));
  await atomicWriteFile(
    secretPath,
    JSON.stringify({ version: 2, encrypted: true, data: encryptedBuf.toString('base64') })
  );
  vaultEncryptionStatus = { available: true, warning: '' };
  return { saved: true, encrypted: true };
}

async function loadGlobalConfig() {
  const { statePath, secretPath } = getUserDataPaths();
  const defaults = getDefaultGlobalConfig();
  let state = {};
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    state = JSON.parse(raw);
  } catch {}

  const clearedProviders = Array.isArray(state.clearedProviders)
    ? state.clearedProviders.map((s) => String(s).toLowerCase())
    : [];
  const clearedSet = new Set(clearedProviders);

  const vault = await readSecretVault(secretPath);
  const resolvedGroq = vault.keys.groq || (!clearedSet.has('groq') ? (defaults.groqApiKey || '') : '');

  return {
    ...defaults,
    ...state,
    clearedProviders,
    providerKeys: { ...vault.keys },
    vaultWarning: vaultEncryptionStatus.warning || '',
    vaultEncryptionAvailable: vaultEncryptionStatus.available,
    models: { ...defaults.models, ...(state.models || {}) },
    modelSlots: state.modelSlots || defaults.modelSlots,
    providers: state.providers || defaults.providers,
    ollama: { ...defaults.ollama, ...(state.ollama || {}) },
    windowBounds: { ...defaults.windowBounds, ...(state.windowBounds || {}) },
    groqApiKey: resolvedGroq
  };
}

function saveGlobalConfig(patch = {}) {
  const run = async () => {
    const { statePath, secretPath } = getUserDataPaths();
    const current = await loadGlobalConfig();
    const clearedSet = new Set(current.clearedProviders || []);
    const nextKeys = { ...(current.providerKeys || {}) };

    if (patch.providerKeys && typeof patch.providerKeys === 'object') {
      for (const [k, v] of Object.entries(patch.providerKeys)) {
        const id = String(k).toLowerCase();
        if (v === '' || v === null) {
          delete nextKeys[id];
          clearedSet.add(id);
        } else if (typeof v === 'string' && v.trim()) {
          nextKeys[id] = v.trim();
          clearedSet.delete(id);
        }
      }
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'groqApiKey')) {
      const cleanGroq = String(patch.groqApiKey || '').trim();
      if (!cleanGroq) {
        delete nextKeys.groq;
        clearedSet.add('groq');
      } else {
        nextKeys.groq = cleanGroq;
        clearedSet.delete('groq');
      }
    }

    const next = {
      ...current,
      ...patch,
      clearedProviders: [...clearedSet],
      providerKeys: nextKeys,
      models: { ...current.models, ...(patch.models || {}) },
      ollama: { ...current.ollama, ...(patch.ollama || {}) },
      windowBounds: { ...current.windowBounds, ...(patch.windowBounds || {}) }
    };

    if (Object.prototype.hasOwnProperty.call(patch, 'groqApiKey') || patch.providerKeys) {
      await writeSecretVault(secretPath, nextKeys);
    }

    next.groqApiKey = nextKeys.groq || (!clearedSet.has('groq') ? (process.env.GROQ_API_KEY || '') : '');

    // Never write raw API keys into plain JSON app-state.json
    const { groqApiKey: _omitSecret, providerKeys: _omitProviderKeys, vaultWarning: _omitWarn, vaultEncryptionAvailable: _omitAvail, ...persistable } = next;
    await atomicWriteFile(statePath, JSON.stringify(persistable, null, 2));
    return next;
  };
  const nextPromise = configWriteChain.then(run, run);
  configWriteChain = nextPromise.catch(() => {});
  return nextPromise;
}

function registerIpcHandlers() {
  ipcMain.handle('desktop:pickFolder', async (_event, options = {}) => {
    const win = mainWindow || BrowserWindow.getFocusedWindow();
    const dialogOpts = {
      title: options.title || 'Select Folder',
      defaultPath: options.defaultPath || app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOpts)
      : await dialog.showOpenDialog(dialogOpts);
    if (result.canceled || !result.filePaths?.length) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('desktop:revealInExplorer', async (_event, targetPath) => {
    if (!targetPath) return false;
    const resolved = path.resolve(String(targetPath));
    try {
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) {
        await shell.openPath(resolved);
      } else {
        shell.showItemInFolder(resolved);
      }
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('desktop:openExternal', async (_event, rawUrl) => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        await shell.openExternal(parsed.toString());
        return true;
      }
    } catch {}
    return false;
  });

  ipcMain.handle('desktop:getAppInfo', async () => ({
    version: app.getVersion(),
    isPackaged: app.isPackaged,
    platform: process.platform,
    userDataDir: app.getPath('userData')
  }));
}

async function createMainWindow(startUrl) {
  const globalCfg = await loadGlobalConfig();
  const bounds = globalCfg.windowBounds || { width: 1440, height: 920 };
  const iconPath = path.join(__dirname, 'assets', 'icon.png');

  mainWindow = new BrowserWindow({
    width: Math.max(960, Number(bounds.width) || 1440),
    height: Math.max(640, Number(bounds.height) || 920),
    x: typeof bounds.x === 'number' ? bounds.x : undefined,
    y: typeof bounds.y === 'number' ? bounds.y : undefined,
    minWidth: 960,
    minHeight: 640,
    title: 'Quillbot Studio',
    backgroundColor: '#101010',
    autoHideMenuBar: true,
    ...(fsSync.existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  if (bounds.isMaximized) {
    mainWindow.maximize();
  }

  let resizeTimer = null;
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      const isMaximized = mainWindow.isMaximized();
      const rect = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      saveGlobalConfig({
        windowBounds: {
          ...rect,
          isMaximized
        }
      }).catch(() => {});
    }, 400);
  };

  mainWindow.on('resize', persistBounds);
  mainWindow.on('move', persistBounds);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch {}
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const allowedOrigin = new URL(startUrl).origin;
      const targetOrigin = new URL(targetUrl).origin;
      if (targetOrigin !== allowedOrigin) {
        event.preventDefault();
        const parsed = new URL(targetUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell.openExternal(targetUrl).catch(() => {});
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  await mainWindow.loadURL(startUrl);
}

async function bootstrapDesktopApp() {
  registerIpcHandlers();

  const appRoot = path.resolve(__dirname, '..');
  const hostModuleUrl = pathToFileURL(path.join(appRoot, 'src', 'server', 'desktopHost.js')).href;
  const { startDesktopServer } = await import(hostModuleUrl);

  const devUiUrl = process.env.QUILLBOT_DEV_URL || '';
  const preferredPort = devUiUrl ? Number(process.env.QUILLBOT_API_PORT || 4173) : 0;
  const webDistPath = path.join(appRoot, 'web', 'dist');

  const desktopBridge = {
    isElectron: true,
    getGlobalConfig: loadGlobalConfig,
    saveGlobalConfig,
    pickFolder: async (options = {}) => {
      const win = mainWindow || BrowserWindow.getFocusedWindow();
      const dialogOpts = {
        title: options.title || 'Select Folder',
        defaultPath: options.defaultPath || app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory']
      };
      const result = win
        ? await dialog.showOpenDialog(win, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts);
      if (result.canceled || !result.filePaths?.length) {
        return null;
      }
      return result.filePaths[0];
    },
    revealInExplorer: async (targetPath) => {
      if (!targetPath) return;
      const resolved = path.resolve(String(targetPath));
      try {
        const stat = await fs.stat(resolved);
        if (stat.isDirectory()) {
          await shell.openPath(resolved);
        } else {
          shell.showItemInFolder(resolved);
        }
      } catch {}
    }
  };

  desktopServer = await startDesktopServer({
    port: preferredPort,
    webDistPath,
    desktopBridge
  });

  const targetUrl = devUiUrl || desktopServer.url;
  await createMainWindow(targetUrl);
}

app.whenReady().then(() => {
  bootstrapDesktopApp().catch((err) => {
    dialog.showErrorBox(
      'Quillbot Studio Startup Error',
      err?.stack || err?.message || String(err)
    );
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && desktopServer) {
      createMainWindow(process.env.QUILLBOT_DEV_URL || desktopServer.url).catch(() => {});
    }
  });
});

app.on('before-quit', async (event) => {
  if (isQuitting) return;
  if (desktopServer) {
    event.preventDefault();
    isQuitting = true;
    try {
      await desktopServer.close();
    } catch {}
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
