import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWebServer } from './index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webDir = path.resolve(__dirname, '../../web');

async function runDev() {
  const ide = await startWebServer({
    cwd: process.cwd(),
    port: 4173,
    openBrowser: false
  });

  const vite = spawn('npx', ['vite', '--port', '5173'], {
    cwd: webDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      QUILLBOT_API_PORT: String(ide.port || 4173)
    }
  });

  vite.on('exit', (code) => {
    process.exit(code || 0);
  });
}

runDev().catch((err) => {
  console.error('Failed to start Quillbot UI dev server:', err);
  process.exit(1);
});
