'use strict';
// Runs a project's or a task's verification command (tests, a build, a linter) and reports
// whether it passed. The orchestrator runs it, not the agent: "done" is decided by an exit
// code, not by what the agent says about its own work.
const { spawn } = require('child_process');

const TAIL = 3000;

function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

// Resolves with { ok, code, output, ms, timedOut }; never rejects.
function run(command, cwd, { timeoutMs = 15 * 60 * 1000, env = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let child;
    const end = (code, error) => {
      clearTimeout(timer);
      const text = `${output}${error ? `\n${error}` : ''}${timedOut ? `\n(stopped after ${Math.round(timeoutMs / 1000)}s)` : ''}`.trim();
      resolve({ ok: code === 0 && !timedOut, code, output: text.slice(-TAIL), ms: Date.now() - started, timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; kill(child); }, timeoutMs);
    try {
      child = spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, ...env } });
    } catch (e) { end(null, e.message); return; }
    const add = (d) => { output = (output + d).slice(-TAIL * 2); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (e) => end(null, e.message));
    child.on('close', (code) => end(code));
  });
}

module.exports = { run, kill };
