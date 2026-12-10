#!/usr/bin/env node

import fs from 'node:fs';
import { main } from '../src/index.js';

const args = process.argv.slice(2);
const subcommand = args[0];

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Quillbot — AI Novel-Writing CLI & Local Web IDE

Usage:
  quillbot                    Launch interactive terminal novel-writing REPL
  quillbot ui [options]       Launch local Web IDE server
  quillbot --web [options]    Alias for 'quillbot ui'

Web IDE Options:
  --port <number>             Port to listen on (default: 4173)
  --dir <path>                Novel workspace directory (default: current directory)
  --no-open                   Start server without opening browser automatically

General Options:
  -h, --help                  Show this help message
  -v, --version               Print installed Quillbot version`);
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version || '1.0.0');
  } catch {
    console.log('1.0.0');
  }
  process.exit(0);
}

if (subcommand === 'ui' || args.includes('--web')) {
  let port = 4173;
  let dir = process.cwd();
  let openBrowser = !args.includes('--no-open');

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) {
      const parsed = parseInt(args[i + 1], 10);
      if (!Number.isNaN(parsed) && parsed > 0) port = parsed;
    } else if (args[i].startsWith('--port=')) {
      const parsed = parseInt(args[i].split('=')[1], 10);
      if (!Number.isNaN(parsed) && parsed > 0) port = parsed;
    } else if (args[i] === '--dir' && args[i + 1]) {
      dir = args[i + 1];
    } else if (args[i].startsWith('--dir=')) {
      dir = args[i].slice('--dir='.length);
    }
  }

  import('../src/server/index.js')
    .then(({ startWebServer }) => startWebServer({ cwd: dir, port, openBrowser }))
    .catch((err) => {
      console.error('\nFatal Web IDE error:', err?.message || err);
      process.exit(1);
    });
} else {
  main().catch((err) => {
    console.error('\nFatal error:', err?.message || err);
    process.exit(1);
  });
}
