import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const webDir = path.join(rootDir, 'web');

async function waitForPort(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function runDesktopDev() {
  const vite = spawn('npx', ['vite', '--port', '5173'], {
    cwd: webDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      QUILLBOT_API_PORT: '4173'
    }
  });

  await waitForPort('http://127.0.0.1:5173');

  const electronBin = process.platform === 'win32'
    ? path.join(rootDir, 'node_modules', '.bin', 'electron.cmd')
    : path.join(rootDir, 'node_modules', '.bin', 'electron');

  const appProc = spawn(electronBin, ['.'], {
    cwd: rootDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      QUILLBOT_DEV_URL: 'http://127.0.0.1:5173',
      QUILLBOT_API_PORT: '4173'
    }
  });

  appProc.on('exit', (code) => {
    try { vite.kill(); } catch {}
    process.exit(code || 0);
  });

  vite.on('exit', () => {
    try { appProc.kill(); } catch {}
  });
}

runDesktopDev().catch((err) => {
  console.error('Failed to start Quillbot Desktop dev:', err);
  process.exit(1);
});
