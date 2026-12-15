'use strict';
// The few git operations the orchestrator runs itself. Agents never merge: the orchestrator
// creates one worktree and one branch per task and merges approved work, so integration is a
// deterministic step and not something a model decides.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function git(cwd, args, { check = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  const out = { ok: r.status === 0, stdout: String(r.stdout || '').trim(), stderr: String(r.stderr || '').trim() };
  if (check && !out.ok) throw new Error(`git ${args.join(' ')} failed: ${out.stderr || out.stdout || (r.error && r.error.message) || 'unknown error'}`);
  return out;
}

const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };

// True when dir is the top folder of a git repository that has at least one commit.
function isRepoRoot(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok || real(top.stdout).toLowerCase() !== real(dir).toLowerCase()) return false;
  return git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
}

const currentBranch = (dir) => { const r = git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']); return r.ok ? r.stdout : null; };
const branchExists = (repo, branch) => git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
const head = (dir) => git(dir, ['rev-parse', '--short', 'HEAD']).stdout || null;
const dirty = (dir) => git(dir, ['status', '--porcelain']).stdout.length > 0;
const ahead = (dir, base) => Number(git(dir, ['rev-list', '--count', `${base}..HEAD`]).stdout) || 0;

// Commits need an identity; a repository without one still has to work.
const identity = (dir) => (git(dir, ['config', 'user.name']).stdout ? [] : ['-c', 'user.name=memokuly', '-c', 'user.email=memokuly@localhost']);

// Makes sure dir is a worktree on branch (created from `from` when it does not exist yet).
function ensureWorktree(repo, dir, branch, from) {
  if (fs.existsSync(path.join(dir, '.git'))) return { created: false };
  git(repo, ['worktree', 'prune']);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const args = branchExists(repo, branch) ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, from];
  git(repo, args, { check: true });
  return { created: true };
}

function removeWorktree(repo, dir) {
  if (!fs.existsSync(dir)) { git(repo, ['worktree', 'prune']); return false; }
  if (!git(repo, ['worktree', 'remove', '--force', dir]).ok) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  git(repo, ['worktree', 'prune']);
  return true;
}

function commitAll(dir, message) {
  git(dir, ['add', '-A'], { check: true });
  git(dir, [...identity(dir), 'commit', '-m', message], { check: true });
  return head(dir);
}

// Merges branch into the branch checked out in dir. A conflict is undone and reported.
function merge(dir, branch, message) {
  const r = git(dir, [...identity(dir), 'merge', '--no-ff', '--no-edit', '-m', message, branch]);
  if (r.ok) return { ok: true, commit: head(dir) };
  const conflicts = git(dir, ['diff', '--name-only', '--diff-filter=U']).stdout.split('\n').filter(Boolean);
  git(dir, ['merge', '--abort']);
  return { ok: false, conflicts, output: (r.stderr || r.stdout).slice(-600) };
}

const fastForward = (dir, branch) => git(dir, ['merge', '--ff-only', branch]);

module.exports = { git, isRepoRoot, currentBranch, branchExists, head, dirty, ahead, ensureWorktree, removeWorktree, commitAll, merge, fastForward };
