'use strict';
// Where things live. Everything the orchestrator and its agents create for a project stays in
// one folder inside that project, and that folder ignores itself in git:
//
//   <project>/.memokuly/
//     .gitignore                    "*": nothing in here is ever committed
//     events.jsonl                  append-only journal of what happened
//     orchestrator.lock             one orchestrator per project
//     agents/<agent>/notes.md       the agent's own durable notes for this project
//     agents/<agent>/runs/<mission> per-run config (system prompt, MCP, settings); removed after
//     agents/<agent>/tmp/<mission>  scratch space (TMPDIR/TEMP/TMP point here); removed after
//     worktrees/_integration        branch where approved work is merged
//     worktrees/<task>              one git worktree and branch per task; removed when merged
//
// Nothing is written to the system temp folder or the home folder on behalf of an agent, and
// gc() removes whatever a crash left behind.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const git = require('./git');

const DIR = '.memokuly';
const INTEGRATION = '_integration';
const DEFAULT_BRANCH = 'memokuly/integration';
const safe = (s) => String(s).replace(/[^a-z0-9_-]/gi, '_');
const rm = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

function root(p) {
  if (!p.path) throw new Error(`Project ${p.slug} has no folder.`);
  const dir = path.join(p.path, DIR);
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(ignore, '*\n', 'utf8');
  }
  return dir;
}

const agentDir = (p, agentId) => path.join(root(p), 'agents', safe(agentId));
const runDir = (p, agentId, missionId) => path.join(agentDir(p, agentId), 'runs', safe(missionId));
const tmpDir = (p, agentId, missionId) => path.join(agentDir(p, agentId), 'tmp', safe(missionId));
const notesFile = (p, agentId) => path.join(agentDir(p, agentId), 'notes.md');
const sharedTmp = (p) => { const d = path.join(root(p), 'tmp'); fs.mkdirSync(d, { recursive: true }); return d; };
const tmpEnv = (dir) => ({ TMPDIR: dir, TEMP: dir, TMP: dir });

// Creates the folders of one run and returns them with the environment the agent process gets.
function prepareRun(p, agent, missionId) {
  const dirs = { agentDir: agentDir(p, agent.id), runDir: runDir(p, agent.id, missionId), tmp: tmpDir(p, agent.id, missionId), notes: notesFile(p, agent.id) };
  fs.mkdirSync(dirs.runDir, { recursive: true });
  fs.mkdirSync(dirs.tmp, { recursive: true });
  return { ...dirs, env: { ...tmpEnv(dirs.tmp), MEMOKULY_AGENT_DIR: dirs.agentDir, MEMOKULY_TMP: dirs.tmp } };
}

function finishRun(p, agent, missionId) {
  try { rm(runDir(p, agent.id, missionId)); rm(tmpDir(p, agent.id, missionId)); } catch { /* gc() picks it up later */ }
}

// ---------- containment ----------

const norm = (f) => { const r = path.resolve(f); return process.platform === 'win32' ? r.toLowerCase() : r; };
const inside = (file, dir) => { const f = norm(file); const d = norm(dir); return f === d || f.startsWith(d + path.sep); };

// The files an agent touched that are in none of the folders it may write to.
function outside(files, roots, cwd) {
  return [...new Set((files || []).map((f) => path.resolve(cwd, String(f))))].filter((f) => !roots.some((r) => inside(f, r)));
}

// ---------- git worktrees ----------

const gitMode = (p) => !!p.path && git.isRepoRoot(p.path);
const integrationBranch = (p) => p.branch || DEFAULT_BRANCH;
const integrationDir = (p) => path.join(root(p), 'worktrees', INTEGRATION);
const taskDir = (p, t) => path.join(root(p), 'worktrees', safe(t.id));
const taskBranch = (t) => t.branch || [t.id, store.slugify(t.title).slice(0, 24).replace(/-+$/, '')].filter(Boolean).join('-');

// The integration branch starts at whatever the project has checked out; the user's own
// checkout is never touched while agents work.
function ensureIntegration(p) {
  const dir = integrationDir(p);
  const branch = integrationBranch(p);
  // A branch left from an earlier run that the user has since merged starts again from HEAD,
  // so new work is not built on a stale copy.
  if (!fs.existsSync(path.join(dir, '.git')) && git.branchExists(p.path, branch) && git.git(p.path, ['merge-base', '--is-ancestor', branch, 'HEAD']).ok) {
    git.git(p.path, ['worktree', 'prune']);
    git.git(p.path, ['branch', '-f', branch, 'HEAD']);
  }
  const made = git.ensureWorktree(p.path, dir, integrationBranch(p), 'HEAD');
  return { dir, branch: integrationBranch(p), created: made.created };
}

function ensureTaskTree(p, t) {
  const dir = taskDir(p, t);
  const branch = taskBranch(t);
  const made = git.ensureWorktree(p.path, dir, branch, integrationBranch(p));
  return { dir, branch, created: made.created };
}

const releaseTaskTree = (p, t) => git.removeWorktree(p.path, taskDir(p, t));
const releaseIntegration = (p) => git.removeWorktree(p.path, integrationDir(p));

// ---------- one orchestrator per project ----------

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const active = new Set(); // projects orchestrated by this process

function lockOrchestrator(p) {
  const file = path.join(root(p), 'orchestrator.lock');
  const key = norm(file);
  const cur = store.readJsonFile(file, null);
  if (active.has(key) || (cur && cur.pid !== process.pid && pidAlive(cur.pid))) throw new Error(`An orchestrator is already running for ${p.slug} (pid ${active.has(key) ? process.pid : cur.pid}).`);
  store.writeAtomic(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
  active.add(key);
  fs.rmSync(path.join(root(p), 'stop'), { force: true });
  return () => {
    active.delete(key);
    try { fs.rmSync(file, { force: true }); } catch { /* next start overwrites it */ }
  };
}

function orchestratorPid(p) {
  const file = path.join(root(p), 'orchestrator.lock');
  const cur = store.readJsonFile(file, null);
  if (!cur || !pidAlive(cur.pid)) return null;
  return cur.pid !== process.pid || active.has(norm(file)) ? cur.pid : null;
}
const requestStop = (p) => fs.writeFileSync(path.join(root(p), 'stop'), new Date().toISOString(), 'utf8');
const stopRequested = (p) => fs.existsSync(path.join(root(p), 'stop'));

// ---------- cleanup ----------

const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };

// Removes what no open mission and no unfinished task still needs. Returns what was removed.
function gc(p, openMissionIds = []) {
  const removed = [];
  const keep = new Set(openMissionIds.map(safe));
  const base = root(p);
  for (const agent of dirs(path.join(base, 'agents'))) {
    for (const kind of ['runs', 'tmp']) {
      for (const id of dirs(path.join(base, 'agents', agent, kind))) {
        if (keep.has(id)) continue;
        rm(path.join(base, 'agents', agent, kind, id));
        removed.push(path.join('agents', agent, kind, id));
      }
    }
  }
  if (!keep.size && fs.existsSync(path.join(base, 'tmp'))) { rm(path.join(base, 'tmp')); removed.push('tmp'); }
  for (const id of dirs(path.join(base, 'worktrees'))) {
    if (id === INTEGRATION) continue;
    const t = p.tasks.find((x) => safe(x.id) === id);
    if (t && !store.settled(t)) continue;
    git.removeWorktree(p.path, path.join(base, 'worktrees', id));
    removed.push(path.join('worktrees', id));
  }
  if (gitMode(p)) git.git(p.path, ['worktree', 'prune']);
  // Folders that ended up empty go too (rmdir refuses anything that still has content).
  const empty = (...parts) => { try { fs.rmdirSync(path.join(base, ...parts)); } catch { /* still in use */ } };
  for (const agent of dirs(path.join(base, 'agents'))) { empty('agents', agent, 'runs'); empty('agents', agent, 'tmp'); empty('agents', agent); }
  empty('agents');
  empty('worktrees');
  return removed;
}

module.exports = {
  DIR, root, agentDir, runDir, tmpDir, notesFile, sharedTmp, tmpEnv, prepareRun, finishRun, inside, outside,
  gitMode, integrationBranch, integrationDir, taskDir, taskBranch, ensureIntegration, ensureTaskTree, releaseTaskTree, releaseIntegration,
  pidAlive, lockOrchestrator, orchestratorPid, requestStop, stopRequested, gc,
};
