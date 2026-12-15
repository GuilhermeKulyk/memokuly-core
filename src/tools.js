'use strict';
// Task board tools shared by the MCP server and the tests. Each function takes the caller
// context ({ agent, key }) and the tool arguments, and returns plain data or text.
const store = require('./store');

function projectFor(ctx, ref) {
  if (ref) return store.requireProject(ref);
  const chat = /^chat:(.+)$/.exec(ctx.key || '');
  if (chat) return store.requireProject(chat[1]);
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

// A person (the command line) may do anything; an agent only what its role allows.
const isPerson = (ctx) => !ctx.agent || ctx.agent === 'user';
const MAX_OPEN_TASKS = 60;

function listTasks(ctx, { project, all = false } = {}) {
  const p = projectFor(ctx, project);
  const deps = (t) => ((t.depends_on || []).length ? ` (after ${t.depends_on.map((id) => store.ticketId(p, { id })).join(', ')})` : '');
  const rows = (all ? p.tasks : store.openTasks(p)).map((t) => `${store.ticketId(p, t)} [${t.status}]${t.owner ? ` @${t.owner}` : ''} ${t.title}${deps(t)}`);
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

// Only planners add tasks, and the board has a ceiling: an agent that keeps inventing work is
// a known way for a project to never end.
function addTask(ctx, { project, title, body, complexity, depends_on, acceptance, verify, priority, role }) {
  const p = projectFor(ctx, project);
  if (!isPerson(ctx)) {
    const agent = store.getAgent(ctx.agent);
    if (!agent || !store.rolesOf(agent).some((r) => r === 'planner' || r === 'chat')) throw new Error(`${ctx.agent} is not a planner: describe the extra work in a comment on your task instead.`);
    if (store.openTasks(p).length >= MAX_OPEN_TASKS) throw new Error(`The board already has ${MAX_OPEN_TASKS} open tasks. Finish some before adding more.`);
  }
  // A verification command is run by the orchestrator outside the agent's guard and sandbox,
  // so only a person may set one.
  const t = store.addTask(p.slug, { title, body, complexity: complexity || 'medium', depends_on, acceptance, verify: isPerson(ctx) ? verify : null, priority, role: role || 'dev', created_by: ctx.agent || 'user' });
  return `${store.ticketId(p, t)} added.`;
}

// Every project at once, for the conversation that is about all of them.
function allProjects() {
  const orchestrator = require('./orchestrator');
  return store.listProjects().map((p) => {
    const s = orchestrator.status(p.slug);
    return { project: p.slug, name: p.name, goal: s.goal, state: s.state, progress: s.progress, tasks: s.tasks,
      working: s.running.map((m) => `${m.agent} (${m.kind}${m.task ? ` ${store.ticketId(p, { id: m.task })}` : ''})`),
      waits_for_the_person: s.inbox.map((i) => ({ kind: i.kind, task: i.task || null, text: i.title || i.text || '', since: i.at || null })) };
  });
}

// Progress, running missions and what waits for the person, for the chat agent.
function projectStatus(ctx, { project } = {}) {
  const p = projectFor(ctx, project);
  return require('./orchestrator').status(p.slug);
}

// The chat agent passes on what the person said; no other agent may answer for a person.
function answerTask(ctx, { project, task, text }) {
  const p = projectFor(ctx, project);
  const agent = isPerson(ctx) ? null : store.getAgent(ctx.agent);
  if (!isPerson(ctx) && (!agent || !store.rolesOf(agent).includes('chat'))) throw new Error(`${ctx.agent} cannot answer for a person.`);
  return require('./orchestrator').answer(p.slug, task, text, agent ? `user (via ${agent.id})` : 'user');
}

// Agents move a task between todo, doing and blocked. Review is reached by delivering and done
// by an approval, so no agent can close its own work by editing a status.
function updateTask(ctx, { project, task, status }) {
  if (!isPerson(ctx) && ['review', 'done'].includes(status)) throw new Error(`Use deliver_task to hand work in for review; only an approval closes a task. Status ${status} cannot be set directly.`);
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
  store.updateTask(p.slug, t.id, { status: 'done', needs: null });
  return `${id} approved and closed.`;
}

function returnTask(ctx, { project, task, reason }) {
  const p = projectFor(ctx, project);
  const t = taskOf(p, task);
  const id = reviewable(ctx, p, t);
  store.commentTask(p.slug, t.id, { by: ctx.agent, text: `Returned: ${reason}` });
  store.updateTask(p.slug, t.id, { status: 'doing', needs: null, returns: (t.returns || 0) + 1 });
  return `${id} returned to doing with the reason.`;
}

module.exports = { allProjects, MAX_OPEN_TASKS, projectFor, listTasks, getTask, commentTask, addTask, projectStatus, answerTask, updateTask, deliverTask, approveTask, returnTask };
