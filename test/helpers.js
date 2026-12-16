'use strict';
process.env.MEMOKULY_CORE_USAGE = 'off';
process.env.MEMOKULY_CORE_LANGUAGE = 'English'; // tests never ask the real Claude Code for the plan usage
// Every test file runs in its own process with its own temporary data folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function tempHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly-core-test-'));
  process.env.MEMOKULY_CORE_HOME = path.join(root, 'home');
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// A git repository with one commit. files: { name: content }.
function gitRepo(dir, files = { 'README.md': 'demo\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@localhost');
  git(dir, 'config', 'core.autocrlf', 'false');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// A fake engine. script({ opts, mission, ctx }) plays the agent for one round and returns the
// answer text or { answer, files, ... }. ctx is what the MCP server would pass to the tools.
function fakeEngine(script) {
  const missions = require('../src/missions');
  const calls = [];
  return {
    calls,
    run(opts, emit) {
      calls.push(opts);
      const mission = missions.get(opts.key.slice('mission:'.length));
      const done = (async () => {
        emit({ type: 'session', id: `s-${mission.id}` });
        const r = await script({ opts, mission, ctx: { agent: mission.agent, key: opts.key } });
        return { session: `s-${mission.id}`, files: [], commands: 1, live: 1000, ...(typeof r === 'string' ? { answer: r } : r) };
      })();
      return { done, stop() {} };
    },
  };
}

const report = (status, done = 'ok', question = '') => JSON.stringify({ status, done, ...(question ? { question } : {}) });

// Every file and folder under dir, as relative paths with forward slashes.
function tree(dir, pre = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(path.join(dir, e.name), `${pre}${e.name}/`) : [`${pre}${e.name}`]));
}

module.exports = { tempHome, git, gitRepo, fakeEngine, report, tree };
