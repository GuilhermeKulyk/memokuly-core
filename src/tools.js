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
  store.updateTask(p.slug, t.id, { status: 'review', delivered_by: ctx.agent, ...(commit ? { commit } : {}), ...(branch ? { branch } : {}) });
  return `${store.ticketId(p, t)} delivered for review.`;
}

// Review handoff: only a task in review can be judged, and never by the agent who delivered it.
function reviewable(ctx, p, t) {
  const id = store.ticketId(p, t);
  if (t.status !== 'review') throw new Error(`${id} is ${t.status}, not in review.`);
  if (t.delivered_by && t.delivered_by === ctx.agent) throw new Error(`${id} was delivered by ${ctx.agent}: another agent must review it.`);
  return id;
}

function approveTask(ctx, { project, task, result }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  const id = reviewable(ctx, p, t);
  store.commentTask(p.slug, t.id, { by: ctx.agent, text: `Approved: ${result}` });
  store.updateTask(p.slug, t.id, { status: 'done' });
  return `${id} approved and closed.`;
}

function returnTask(ctx, { project, task, reason }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  const id = reviewable(ctx, p, t);
  store.commentTask(p.slug, t.id, { by: ctx.agent, text: `Returned: ${reason}` });
  store.updateTask(p.slug, t.id, { status: 'doing' });
  return `${id} returned to doing with the reason.`;
}

module.exports = { projectFor, listTasks, getTask, commentTask, updateTask, deliverTask, approveTask, returnTask };
