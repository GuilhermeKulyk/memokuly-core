'use strict';
// File-backed store for projects, tasks, agents and missions.
// Everything lives in one JSON file per collection under the orchestrator home directory.
//
// Several processes write here at once (the host and one MCP server per running agent), so:
//   - every read-modify-write runs under a lock file (withLock), or updates would be lost;
//   - writes are atomic (temp file, then rename), so a crash never leaves half a file;
//   - a file that exists but does not parse is an error, never "empty": treating it as empty
//     would overwrite the whole board on the next write.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TASK_STATUS = ['todo', 'doing', 'review', 'done', 'blocked'];
const COMPLEXITY = ['low', 'medium', 'high'];
const LOCK_WAIT_MS = 10 * 1000;
const LOCK_STALE_MS = 15 * 1000; // critical sections are synchronous and take milliseconds
const BUSY = ['EPERM', 'EBUSY', 'EACCES'];

function home() {
  return process.env.MEMOKULY_CORE_HOME || path.join(os.homedir(), '.memokuly-core');
}

function ensure() {
  fs.mkdirSync(home(), { recursive: true });
  return home();
}

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// On Windows a rename or a read can fail for a moment while another process has the file open.
function retryBusy(fn) {
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) {
      if (i >= 40 || !BUSY.includes(e.code)) throw e;
      sleepSync(25);
    }
  }
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try { retryBusy(() => fs.renameSync(tmp, file)); } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

function readJsonFile(file, fallback) {
  let text;
  try { text = retryBusy(() => fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw e;
  }
  try { return JSON.parse(text); } catch {
    throw new Error(`${file} is not valid JSON. Fix it or restore a copy; it was left untouched.`);
  }
}

const readJson = (name, fallback) => readJsonFile(path.join(home(), name), fallback);

function writeJson(name, value) {
  ensure();
  writeAtomic(path.join(home(), name), JSON.stringify(value, null, 2));
}

// Runs fn (synchronous) while holding <home>/<name>.lock. Re-entrant inside one process.
const held = new Set();
function withLock(name, fn) {
  const file = path.join(ensure(), `${name}.lock`);
  if (held.has(file)) return fn();
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { fs.closeSync(fs.openSync(file, 'wx')); break; } catch (e) {
      if (e.code !== 'EEXIST' && !BUSY.includes(e.code)) throw e;
      // A lock older than any real critical section belongs to a process that died.
      try { if (Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(file); continue; } } catch { /* released meanwhile */ }
      if (Date.now() > deadline) throw new Error(`The store is locked by another process: ${file}`);
      sleepSync(10 + Math.floor(Math.random() * 20));
    }
  }
  held.add(file);
  try { return fn(); } finally {
    held.delete(file);
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
}

const now = () => new Date().toISOString();
const slugify = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// ---------- projects ----------

const listProjects = () => readJson('projects.json', []);
const saveProjects = (list) => writeJson('projects.json', list);
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function getProject(ref) {
  const q = String(ref || '').trim().toLowerCase();
  if (!q) return null;
  return listProjects().find((p) => p.slug === q || p.name.toLowerCase() === q || (p.path && samePath(p.path, q))) || null;
}

function requireProject(ref) {
  const p = getProject(ref);
  if (!p) throw new Error(`Project not found: ${ref}`);
  return p;
}

const PROJECT_KEYS = ['decisions', 'goal', 'verify', 'setup', 'config', 'status', 'needs', 'plan_cycles', 'goal_met', 'final_fixes', 'branch', 'archived_tokens'];

function addProject({ name, path: dir, prefix = null, goal = '', verify = null, setup = null, config = {} }) {
  if (!name || !String(name).trim()) throw new Error('Project name is required.');
  const slug = slugify(name);
  if (!slug) throw new Error('Project name must contain letters or numbers.');
  return withLock('projects', () => {
    const list = listProjects();
    if (list.some((p) => p.slug === slug)) throw new Error(`Project already exists: ${slug}`);
    const project = {
      slug, name: String(name).trim(), path: dir ? path.resolve(dir) : null,
      prefix: prefix ? String(prefix).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6) || null : null,
      goal: String(goal || '').slice(0, 4000), verify: verify || null, setup: setup || null, config: config || {},
      created_at: now(), next_task: 1, tasks: [],
    };
    list.push(project);
    saveProjects(list);
    return project;
  });
}

function changeProject(slug, fn) {
  return withLock('projects', () => {
    const list = listProjects();
    const i = list.findIndex((p) => p.slug === slug);
    if (i < 0) throw new Error(`Project not found: ${slug}`);
    const out = fn(list[i]);
    saveProjects(list);
    return out;
  });
}

function updateProject(slug, patch) {
  return changeProject(slug, (p) => {
    for (const k of PROJECT_KEYS) if (patch[k] !== undefined) p[k] = k === 'config' ? { ...(p.config || {}), ...patch.config } : patch[k];
    return p;
  });
}

// ---------- tasks ----------

// Public ticket id: PREFIX-12 when the project has a prefix, otherwise the internal id (t12).
const ticketId = (p, t) => (p.prefix ? `${p.prefix}-${t.id.slice(1)}` : t.id);

function parseTicketId(s) {
  const m = /^([A-Z]{1,6})-(\d+)$/i.exec(String(s || '').trim());
  return m ? { prefix: m[1].toUpperCase(), num: Number(m[2]) } : null;
}

// Finds a task by internal id (t3), public id (ABC-3) or a unique piece of its title.
function findTask(p, ref) {
  const q = String(ref || '').trim();
  if (!q) return null;
  const pub = parseTicketId(q);
  if (pub && p.prefix === pub.prefix) return p.tasks.find((t) => t.id === `t${pub.num}`) || null;
  const byId = p.tasks.find((t) => t.id === q.toLowerCase());
  if (byId) return byId;
  const hits = p.tasks.filter((t) => t.title.toLowerCase().includes(q.toLowerCase()));
  return hits.length === 1 ? hits[0] : null;
}

// Resolves a public ticket id across all projects.
function resolveTicket(ref) {
  const pub = parseTicketId(ref);
  if (!pub) throw new Error(`Not a ticket id: ${ref}`);
  const p = listProjects().find((x) => x.prefix === pub.prefix);
  const t = p && p.tasks.find((x) => x.id === `t${pub.num}`);
  if (!t) throw new Error(`Ticket not found: ${ref}`);
  return { project: p, task: t };
}

const lines = (v, max) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((s) => String(s).trim()).filter(Boolean).slice(0, 20).map((s) => s.slice(0, max));

// A new task can only depend on tasks that already exist, so the graph can never have a cycle.
function addTask(slug, { title, body = '', owner = null, complexity = 'medium', depends_on = [], acceptance = [], verify = null, priority = 0, role = 'dev', created_by = null }) {
  if (!title || !String(title).trim()) throw new Error('Task title is required.');
  if (!COMPLEXITY.includes(complexity)) throw new Error(`Invalid complexity: ${complexity}`);
  return changeProject(slug, (p) => {
    const deps = [...new Set((depends_on || []).map((ref) => {
      const d = findTask(p, ref);
      if (!d) throw new Error(`Dependency not found: ${ref}`);
      return d.id;
    }))];
    const task = {
      id: `t${p.next_task++}`, title: String(title).trim().slice(0, 200), body: String(body || '').slice(0, 4000),
      status: 'todo', owner, complexity, role: String(role || 'dev'), priority: Number(priority) || 0,
      depends_on: deps, acceptance: lines(acceptance, 300), verify: verify ? String(verify).slice(0, 500) : null,
      attempts: 0, returns: 0, created_by, created_at: now(), updated_at: now(), comments: [],
    };
    p.tasks.push(task);
    return task;
  });
}

const TASK_KEYS = ['loop_base', 'conflicts', 'status', 'owner', 'title', 'body', 'complexity', 'branch', 'commit', 'delivered_by', 'priority', 'role', 'verify',
  'attempts', 'returns', 'review_fails', 'needs', 'session', 'integrate', 'merged'];

function updateTask(slug, ref, patch) {
  return changeProject(slug, (p) => {
    const t = findTask(p, ref);
    if (!t) throw new Error(`Task not found: ${ref}`);
    if (patch.status !== undefined && !TASK_STATUS.includes(patch.status)) throw new Error(`Invalid status: ${patch.status}`);
    for (const k of TASK_KEYS) if (patch[k] !== undefined) t[k] = patch[k];
    if (patch.acceptance !== undefined) t.acceptance = lines(patch.acceptance, 300);
    t.updated_at = now();
    return t;
  });
}

function commentTask(slug, ref, { by, text }) {
  if (!text || String(text).trim().length < 3) throw new Error('Comment is too short.');
  return changeProject(slug, (p) => {
    const t = findTask(p, ref);
    if (!t) throw new Error(`Task not found: ${ref}`);
    const c = { at: now(), by: by || 'user', text: String(text).trim().slice(0, 2000) };
    t.comments.push(c);
    t.updated_at = c.at;
    return c;
  });
}

const openTasks = (p) => p.tasks.filter((t) => t.status !== 'done');

// Finished for good: approved and, when the orchestrator owns its branch, merged.
const settled = (t) => t.status === 'done' && (!t.integrate || t.merged === true);
const depsSettled = (p, t) => (t.depends_on || []).every((id) => { const d = p.tasks.find((x) => x.id === id); return !d || settled(d); });

function progress(p) {
  if (!p.tasks.length) return 0;
  return Math.round((p.tasks.filter((t) => t.status === 'done').length / p.tasks.length) * 100);
}

// ---------- agents ----------

const DEFAULT_AGENT = { id: 'dev', name: 'Developer', engine: 'claude', model: 'default', effort: 'default', fullAccess: false, role: 'Software developer', roles: ['dev', 'planner'] };
// Work is never reviewed by the agent that delivered it, so a second agent exists from the start.
const DEFAULT_REVIEWER = { ...DEFAULT_AGENT, id: 'reviewer', name: 'Reviewer', role: 'Code reviewer', roles: ['reviewer'] };

// The agent the person talks to in the chat. It plans and relays; it never builds.
const DEFAULT_ASSISTANT = { ...DEFAULT_AGENT, id: 'assistant', name: 'Jairo', role: 'CTO and the person\'s contact', roles: ['chat'], model: 'sonnet' };
// The agent that promotes each project: drafts posts and publishes the approved ones on the phone.
const DEFAULT_MARKETING = { ...DEFAULT_AGENT, id: 'marketing', name: 'Nina', role: 'Promotion', roles: ['marketing'], model: 'sonnet' };
const DEFAULTS = [DEFAULT_AGENT, DEFAULT_REVIEWER, DEFAULT_ASSISTANT, DEFAULT_MARKETING];

// Saved agents replace the defaults with the same id; "disabled" switches one off.
function listAgents() {
  const saved = readJson('agents.json', null);
  const byId = new Map(DEFAULTS.map((a) => [a.id, a]));
  for (const a of Array.isArray(saved) ? saved : []) byId.set(a.id, a);
  return [...byId.values()].filter((a) => !a.disabled);
}

const rolesOf = (a) => (Array.isArray(a.roles) && a.roles.length ? a.roles : ['dev']);

function getAgent(id) {
  return listAgents().find((a) => a.id === id) || null;
}

function saveAgent(agent) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(String(agent.id || ''))) throw new Error('Agent id must be lowercase letters, numbers or dashes.');
  return withLock('agents', () => {
    const saved = readJson('agents.json', []);
    const base = saved.find((a) => a.id === agent.id) || DEFAULTS.find((a) => a.id === agent.id) || DEFAULT_AGENT;
    const full = { ...base, ...agent };
    writeJson('agents.json', [...saved.filter((a) => a.id !== agent.id), full]);
    return full;
  });
}

module.exports = {
  TASK_STATUS, COMPLEXITY, DEFAULT_AGENT, DEFAULT_REVIEWER, DEFAULT_ASSISTANT, home, ensure, writeAtomic, readJson, readJsonFile, writeJson, withLock, slugify, samePath,
  listProjects, getProject, requireProject, addProject, updateProject,
  ticketId, parseTicketId, findTask, resolveTicket, addTask, updateTask, commentTask, openTasks, settled, depsSettled, progress,
  listAgents, getAgent, saveAgent, rolesOf,
};
