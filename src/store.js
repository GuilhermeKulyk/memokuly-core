'use strict';
// File-backed store for projects, tasks and missions.
// Everything lives in one JSON file per collection under the orchestrator home directory.
// Writes are atomic (write to a temp file, then rename), so a crash never leaves half a file.
const fs = require('fs');
const os = require('os');
const path = require('path');

const TASK_STATUS = ['todo', 'doing', 'review', 'done', 'blocked'];

function home() {
  return process.env.MEMOKULY_CORE_HOME || path.join(os.homedir(), '.memokuly-core');
}

function ensure() {
  fs.mkdirSync(home(), { recursive: true });
  return home();
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(home(), name), 'utf8')); } catch { return fallback; }
}

function writeJson(name, value) {
  ensure();
  writeAtomic(path.join(home(), name), JSON.stringify(value, null, 2));
}

const now = () => new Date().toISOString();
const slugify = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

// ---------- projects ----------

const listProjects = () => readJson('projects.json', []);
const saveProjects = (list) => writeJson('projects.json', list);

function getProject(ref) {
  const q = String(ref || '').trim().toLowerCase();
  if (!q) return null;
  return listProjects().find((p) => p.slug === q || p.name.toLowerCase() === q || (p.path && path.resolve(p.path).toLowerCase() === path.resolve(q).toLowerCase())) || null;
}

function requireProject(ref) {
  const p = getProject(ref);
  if (!p) throw new Error(`Project not found: ${ref}`);
  return p;
}

function addProject({ name, path: dir, prefix = null }) {
  if (!name || !String(name).trim()) throw new Error('Project name is required.');
  const slug = slugify(name);
  if (!slug) throw new Error('Project name must contain letters or numbers.');
  const list = listProjects();
  if (list.some((p) => p.slug === slug)) throw new Error(`Project already exists: ${slug}`);
  const project = {
    slug, name: String(name).trim(), path: dir ? path.resolve(dir) : null,
    prefix: prefix ? String(prefix).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6) || null : null,
    created_at: now(), next_task: 1, tasks: [],
  };
  list.push(project);
  saveProjects(list);
  return project;
}

function changeProject(slug, fn) {
  const list = listProjects();
  const i = list.findIndex((p) => p.slug === slug);
  if (i < 0) throw new Error(`Project not found: ${slug}`);
  const out = fn(list[i]);
  saveProjects(list);
  return out;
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

function addTask(slug, { title, body = '', owner = null, complexity = 'medium' }) {
  if (!title || !String(title).trim()) throw new Error('Task title is required.');
  return changeProject(slug, (p) => {
    const task = {
      id: `t${p.next_task++}`, title: String(title).trim().slice(0, 200), body: String(body || '').slice(0, 4000),
      status: 'todo', owner, complexity, created_at: now(), updated_at: now(), comments: [],
    };
    p.tasks.push(task);
    return task;
  });
}

function updateTask(slug, ref, patch) {
  return changeProject(slug, (p) => {
    const t = findTask(p, ref);
    if (!t) throw new Error(`Task not found: ${ref}`);
    if (patch.status !== undefined && !TASK_STATUS.includes(patch.status)) throw new Error(`Invalid status: ${patch.status}`);
    for (const k of ['status', 'owner', 'title', 'body', 'complexity', 'branch', 'commit', 'delivered_by']) if (patch[k] !== undefined) t[k] = patch[k];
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

function progress(p) {
  if (!p.tasks.length) return 0;
  return Math.round((p.tasks.filter((t) => t.status === 'done').length / p.tasks.length) * 100);
}

// ---------- agents ----------

const DEFAULT_AGENT = { id: 'dev', name: 'Developer', engine: 'claude', model: 'default', effort: 'default', fullAccess: false, role: 'Software developer' };

function listAgents() {
  const list = readJson('agents.json', null);
  return Array.isArray(list) && list.length ? list : [DEFAULT_AGENT];
}

function getAgent(id) {
  return listAgents().find((a) => a.id === id) || null;
}

function saveAgent(agent) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(String(agent.id || ''))) throw new Error('Agent id must be lowercase letters, numbers or dashes.');
  const list = readJson('agents.json', []).filter((a) => a.id !== agent.id);
  const full = { ...DEFAULT_AGENT, ...agent };
  list.push(full);
  writeJson('agents.json', list);
  return full;
}

module.exports = {
  TASK_STATUS, DEFAULT_AGENT, home, ensure, writeAtomic, readJson, writeJson, slugify,
  listProjects, getProject, requireProject, addProject,
  ticketId, parseTicketId, findTask, resolveTicket, addTask, updateTask, commentTask, openTasks, progress,
  listAgents, getAgent, saveAgent,
};
