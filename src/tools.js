'use strict';
// Task board tools shared by the MCP server and the tests. Each function takes the caller
// context ({ agent, key }) and the tool arguments, and returns plain data or text.
const store = require('./store');

function projectFor(ctx, ref) {
  if (ref) return store.requireProject(ref);
  const m = /^mission:(.+)$/.exec(ctx.key || '');
  if (m) {
    const mission = require('./missions').get(m[1]);
    if (mission) return store.requireProject(mission.project);
  }
  const all = store.listProjects();
  if (all.length === 1) return all[0];
  throw new Error('Name the project: there is more than one.');
}

function taskOf(p, ref) {
  const t = store.findTask(p, ref);
  if (!t) throw new Error(`Task not found: ${ref}`);
  return t;
}

function listTasks(ctx, { project, all = false } = {}) {
  const p = projectFor(ctx, project);
  const rows = (all ? p.tasks : store.openTasks(p)).map((t) => `${store.ticketId(p, t)} [${t.status}]${t.owner ? ` @${t.owner}` : ''} ${t.title}`);
  return rows.length ? rows.join('\n') : 'No tasks.';
}

function getTask(ctx, { project, task }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  return { id: store.ticketId(p, t), project: p.slug, ...t };
}

function commentTask(ctx, { project, task, text }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  store.commentTask(p.slug, t.id, { by: ctx.agent, text });
  return `Comment added to ${store.ticketId(p, t)}.`;
}

function updateTask(ctx, { project, task, status }) {
  const p = projectFor(ctx, project);
  const t = store.updateTask(p.slug, taskOf(p, task).id, { status });
  return `${store.ticketId(p, t)} is now ${t.status}.`;
}

function deliverTask(ctx, { project, task, summary, proof, commit, branch }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  const extra = [commit ? `Commit: ${commit}` : '', branch ? `Branch: ${branch}` : ''].filter(Boolean).join(' | ');
  store.commentTask(p.slug, t.id, { by: ctx.agent, text: `Delivered: ${summary}\nProof: ${proof}${extra ? `\n${extra}` : ''}` });
  store.updateTask(p.slug, t.id, { status: 'review', ...(commit ? { commit } : {}), ...(branch ? { branch } : {}) });
  return `${store.ticketId(p, t)} delivered for review.`;
}

module.exports = { projectFor, listTasks, getTask, commentTask, updateTask, deliverTask };
