'use strict';
// The app with fake agents, so you can click around without Claude Code or Codex and without
// spending anything. It creates a throwaway project; one agent asks a question so the inbox has
// something in it, and the chat answers.
//   node examples/ui/demo.js              the app window
//   node examples/ui/demo.js --browser    the same page in a browser tab
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly-core-demo-'));
process.env.MEMOKULY_CORE_HOME = path.join(root, 'home');
process.env.MEMOKULY_CORE_USAGE = 'off';
const store = require('../../src/store');
const { serve } = require('../../src/ui');

const dir = path.join(root, 'shop');
fs.mkdirSync(dir);
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Demo');
git('config', 'user.email', 'demo@localhost');
git('config', 'core.autocrlf', 'false');
fs.writeFileSync(path.join(dir, 'README.md'), '# Shop\n');
git('add', '-A');
git('commit', '-q', '-m', 'init');
store.addProject({ name: 'Shop (demo)', path: dir, prefix: 'SHOP', goal: 'A price list, a cart module and a checkout page.' });
store.saveAgent({ id: 'dev', parallel: 2 });

// By default the demo opens in the app window; --browser serves the same page in a browser tab.
if (process.argv.includes('--browser')) {
  (async () => {
    const ui = await serve({ port: Number(process.argv[3]) || 4478, open: !process.argv.includes('--no-open'), engine: require('./engine') });
    console.log(`Demo panel: ${ui.url}\nPress Start in the page. Ctrl+C ends the demo and deletes its files.`);
    const end = async () => { await ui.close(); fs.rmSync(root, { recursive: true, force: true }); process.exit(0); };
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
  })().catch((e) => { console.error(e); process.exitCode = 1; });
} else {
  const { spawn } = require('child_process');
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const app = spawn(require('electron'), [path.join(__dirname, '..', '..', 'app', 'main.js')], { stdio: 'inherit', env: { ...env, MEMOKULY_APP_ENGINE: path.join(__dirname, 'engine.js') } });
  console.log('Demo app open. Press Start in the window. Closing it ends the demo and deletes its files.');
  app.on('exit', () => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); process.exit(0); });
}
