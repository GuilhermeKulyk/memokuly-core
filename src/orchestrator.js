'use strict';
// The orchestrator: takes a project from a goal to finished, merged, verified work.
//
// It is a reconciler, not an agent. Each pass it reads the board and the missions, decides what
// should be happening that is not (decide), and makes it happen (apply): plan the goal, start
// ready tasks on free agents, send delivered work to a reviewer, merge approved work, retry
// what failed, and hand a person what only a person can settle. It spends no tokens itself;
// models only run inside missions.
//
// What it chases, so nobody has to:
//   a task whose dependencies finished          -> starts it
//   a mission that died, stalled or gave up     -> counts the attempt, retries on a stronger model
//   a delivery                                  -> verified by command, then reviewed by another agent
//   a review without a verdict, a merge conflict -> sent back with the reason
//   too many attempts or returns, a question, a spent budget -> the inbox, and a reminder
//   every task finished                         -> checks the goal again before calling it done
const fs = require('fs');
const { spawn } = require('child_process');
const store = require('./store');
const { commandOf } = require('./guard');
const missions = require('./missions');
const workspace = require('./workspace');
const journal = require('./journal');
const git = require('./git');
const verifier = require('./verify');
const tools = require('./tools');

const CONFIG = {
  concurrency: 3, // missions at the same time (1 when the project is not a git repository)
  rounds: 8, // rounds per mission
  maxAttempts: 3, // work missions that end without a delivery before a person is asked
  maxReturns: 3, // times a task may come back from review or from a merge conflict
  maxPlanCycles: 3, // the first plan plus goal checks after everything is done
  maxFinalFixes: 2, // fix tasks created when the final verification fails
  review: 'agent', // agent | human | none
  deliver: 'branch', // branch: leave the integration branch for the user; merge: fast-forward the checkout
  tokenBudget: null, // total tokens for the project; null means no budget
  notify: null, // shell command that receives inbox and completion events as JSON on stdin
  tickMs: 2000,
  remindMs: 15 * 60 * 1000,
};

const config = (p, over = {}) => ({ ...CONFIG, ...(p.config || {}), ...over });
const num = (t) => Number(String(t.id).slice(1)) || 0;
const spent = (all, p) => all.filter((m) => m.project === p.slug).reduce((sum, m) => sum + missions.tokensOf(m), p.archived_tokens || 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- decide ----------

// Pure: from the state of a project, the list of things that should happen now.
// ctx: { missions, agents, cfg, git }
function decide(p, ctx) {
  const { cfg, agents } = ctx;
  const open = ctx.missions.filter((m) => m.project === p.slug && missions.OPEN.includes(m.status));
  // An agent runs one mission at a time unless it says otherwise (parallel: n).
  const load = new Map();
  for (const m of open) load.set(m.agent, (load.get(m.agent) || 0) + 1);
  const idle = (a) => (load.get(a.id) || 0) < Math.max(1, Number(a.parallel) || 1);
  const busyTasks = new Set(open.map((m) => m.task).filter(Boolean));
  const actions = [];
  let slots = (ctx.git ? Math.max(1, cfg.concurrency) : 1) - open.length;
  const withRole = (role, not) => agents.filter((a) => store.rolesOf(a).includes(role) && a.id !== not);
  const free = (role, { not = null, prefer = null } = {}) => {
    const pool = withRole(role, not).filter(idle);
    return pool.find((a) => a.id === prefer) || pool[0] || null;
  };
  const start = (action, agent) => { actions.push({ ...action, agent: agent.id }); load.set(agent.id, (load.get(agent.id) || 0) + 1); slots -= 1; };
  const idleTask = (t) => !t.needs && !busyTasks.has(t.id);

  // Merging approved work needs no agent and no slot.
  for (const t of p.tasks) if (t.status === 'done' && t.integrate && !t.merged && idleTask(t)) actions.push({ type: 'integrate', task: t.id });

  // A task that keeps failing goes to a person instead of burning more tokens.
  const escalated = new Set();
  for (const t of p.tasks) {
    if (!idleTask(t) || !['todo', 'doing'].includes(t.status)) continue;
    const why = (t.attempts || 0) >= cfg.maxAttempts ? `${t.attempts} attempts ended without a delivery`
      : (t.returns || 0) >= cfg.maxReturns ? `it was sent back ${t.returns} times` : null;
    if (why) { escalated.add(t.id); actions.push({ type: 'need', task: t.id, kind: 'escalation', text: `Stopped retrying: ${why}. Read the comments, then answer with a decision or a hint.` }); }
  }

  // What only the person can do (an account, a payment, a key, a legal decision) is shown to
  // them from the moment it is planned, not when the work reaches it.
  for (const t of p.tasks) if (t.role === 'person' && t.status === 'todo' && !t.needs) actions.push({ type: 'need', task: t.id, kind: 'person', text: t.body || t.title });

  const used = spent(ctx.missions, p);
  if (cfg.tokenBudget && used >= cfg.tokenBudget && !p.needs) {
    actions.push({ type: 'need', kind: 'budget', text: `The token budget is spent (${used} of ${cfg.tokenBudget}). Raise config.tokenBudget and resume, or stop here.` });
  }
  if (p.needs || (cfg.tokenBudget && used >= cfg.tokenBudget)) return actions; // paused until a person resumes

  for (const t of p.tasks) {
    if (t.status !== 'review' || !idleTask(t)) continue;
    if (cfg.review === 'none') { actions.push({ type: 'approve', task: t.id }); continue; }
    if (cfg.review === 'human' || !withRole('reviewer', t.delivered_by).length) {
      actions.push({ type: 'need', task: t.id, kind: 'review', text: cfg.review === 'human' ? 'Delivered and verified. Check it, then run approve or return.' : 'No reviewer agent other than the author exists. Check it, then run approve or return.' });
      continue;
    }
    const reviewer = slots > 0 ? free('reviewer', { not: t.delivered_by }) : null;
    if (reviewer) start({ type: 'review', task: t.id }, reviewer);
  }

  const ready = p.tasks
    .filter((t) => idleTask(t) && !escalated.has(t.id) && (t.status === 'doing' || (t.status === 'todo' && store.depsSettled(p, t))))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0) || num(a) - num(b));
  for (const t of ready) {
    const role = t.role || 'dev';
    if (role === 'person') continue;
    if (!withRole(role).length) { actions.push({ type: 'need', task: t.id, kind: 'agent', text: `No agent has the role "${role}". Add one with add-agent --roles ${role}, then answer.` }); continue; }
    if (slots <= 0) continue;
    const agent = free(role, { prefer: t.owner });
    if (agent) start({ type: 'work', task: t.id }, agent);
  }

  // Nothing running and nothing to start: plan, check the goal, or finish.
  if (!open.length && !actions.length) {
    const allSettled = p.tasks.every(store.settled);
    const mayPlan = p.goal && !p.goal_met && (p.plan_cycles || 0) < cfg.maxPlanCycles;
    if (mayPlan && allSettled) {
      const planner = free('planner') || free('dev');
      if (planner) start({ type: 'plan', check: p.tasks.length > 0 }, planner);
      else actions.push({ type: 'need', kind: 'agent', text: 'No agent can plan. Add one with add-agent --roles planner, then resume.' });
    } else if (p.tasks.length && allSettled && p.status !== 'done') {
      actions.push({ type: 'finish' });
    }
  }
  return actions;
}

// ---------- inbox ----------

// Everything that waits for a person.
function inbox(p) {
  const items = [];
  if (p.needs) items.push({ scope: 'project', ...p.needs });
  for (const t of p.tasks) {
    if (t.needs) items.push({ scope: 'task', task: store.ticketId(p, t), title: t.title, ...t.needs });
    else if (t.status === 'blocked') items.push({ scope: 'task', task: store.ticketId(p, t), title: t.title, kind: 'blocked', text: (t.comments[t.comments.length - 1] || {}).text || 'Blocked without a reason.', at: t.updated_at });
  }
  return items;
}

// A person answers a task: the answer goes on the ticket and the task is released again.
function answer(slug, ref, text, by = 'user') {
  const p = store.requireProject(slug);
  const t = store.findTask(p, ref);
  if (!t) throw new Error(`Task not found: ${ref}`);
  const kind = t.needs ? t.needs.kind : 'blocked';
  if (kind === 'review') throw new Error(`${store.ticketId(p, t)} waits for a review: use approve or return.`);
  if (kind === 'person') {
    store.commentTask(p.slug, t.id, { by, text: `Done by the person: ${text || 'done'}` });
    store.updateTask(p.slug, t.id, { status: 'done', needs: null });
    journal.append(p, 'inbox.answered', { task: t.id, kind, by });
    return `${store.ticketId(p, t)} is done.`;
  }
  store.commentTask(p.slug, t.id, { by, text: `Answer: ${text}` });
  const status = t.status === 'blocked' ? (t.owner ? 'doing' : 'todo') : t.status;
  // After an escalation the next attempt starts fresh; after a question the agent resumes where it asked.
  store.updateTask(p.slug, t.id, { status, needs: null, attempts: 0, returns: 0, conflicts: 0, review_fails: 0, ...(kind === 'question' ? {} : { session: null }) });
  journal.append(p, 'inbox.answered', { task: t.id, kind, by });
  return `${store.ticketId(p, t)} is released (${status}).`;
}

// A person clears a project-level stop (budget, planning, final verification).
function resume(slug, by = 'user') {
  const p = store.requireProject(slug);
  store.updateProject(p.slug, { needs: null });
  journal.append(p, 'inbox.answered', { kind: p.needs ? p.needs.kind : 'none', by });
  return `${p.slug} resumed.`;
}

function notify(p, cfg, event) {
  if (!cfg.notify) return;
  try {
    const child = spawn(cfg.notify, { cwd: p.path, shell: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, MEMOKULY_EVENT: event.type } });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(event));
    setTimeout(() => verifier.kill(child), 30000).unref();
  } catch { /* a broken notifier never stops the work */ }
}

// Changes one setting of a project: goal, verify, setup or a key of CONFIG. A new goal reopens
// the project so it is planned again.
function configure(slug, key, value) {
  const p = store.requireProject(slug);
  const v = value === undefined || value === null ? '' : String(value).trim();
  if (key === 'goal') {
    if (v !== (p.goal || '')) store.updateProject(p.slug, { goal: v.slice(0, 4000), goal_met: false, plan_cycles: 0, status: 'active', needs: null });
  } else if (['verify', 'setup'].includes(key)) store.updateProject(p.slug, { [key]: v || null });
  else if (Object.keys(CONFIG).includes(key)) {
    const parsed = /^-?\d+$/.test(v) ? Number(v) : ['', 'null'].includes(v) || (v === 'none' && key !== 'review') ? null : v;
    store.updateProject(p.slug, { config: { [key]: parsed } });
  } else throw new Error(`Unknown key: ${key}. Use goal, verify, setup or one of: ${Object.keys(CONFIG).join(', ')}.`);
  return store.requireProject(slug);
}

function status(slug) {
  const p = store.requireProject(slug);
  const all = missions.list().filter((m) => m.project === p.slug);
  const count = (s) => p.tasks.filter((t) => t.status === s).length;
  return {
    project: p.slug, name: p.name, goal: p.goal || '', state: p.status || 'active', progress: store.progress(p),
    tasks: Object.fromEntries(store.TASK_STATUS.map((s) => [s, count(s)])),
    running: all.filter((m) => missions.OPEN.includes(m.status)).map((m) => ({ mission: m.id, kind: m.kind || 'work', agent: m.agent, task: m.task, rounds: m.rounds.length })),
    tokens: spent(all, p), budget: config(p).tokenBudget, inbox: inbox(p),
    orchestrator: p.path && fs.existsSync(p.path) ? workspace.orchestratorPid(p) : null,
  };
}

// Policy for the permission guard of an orchestrated run: a file tool aimed outside the
// agent's folders is always refused, and an unattended run refuses every heavy action.
function guardPolicy({ unattended = false } = {}) {
  return (request) => {
    const id = /^mission:(.+)$/.exec(request.key || '');
    const m = id && missions.get(id[1]);
    const file = request.input && (request.input.file_path || request.input.notebook_path);
    const p = m && store.getProject(m.project);
    if (p && file) {
      const cwd = m.cwd || p.path;
      return workspace.outside([file], [cwd, workspace.agentDir(p, m.agent)], cwd).length === 0;
    }
    // A shell command that is none of the known heavy ones (installing packages, running tests,
    // starting a local server, writing a file) is the ordinary work of a developer: not asked.
    // The known heavy ones are still asked, and refused when nobody is there to answer.
    const command = request.input && request.input.command;
    if (typeof command === 'string' && !commandOf(command)) return true;
    return unattended ? false : undefined;
  };
}

// ---------- run ----------

// Drives a project until it is done, until only a person can move it ("waiting"), or until
// stop() is called. With watch it keeps waiting for the person instead of returning. With
// planOnly it runs one planning mission for the goal and returns ("planned").
// Returns { done: Promise<{ status, inbox, tokens }>, stop() }.
function run(slug, { engine = null, emit = () => {}, guardPipe = null, watch = false, planOnly = false, options = {}, config: over = {} } = {}) {
  let p = store.requireProject(slug);
  const release = workspace.lockOrchestrator(p);
  const gitMode = workspace.gitMode(p);
  const running = new Map();
  const failures = new Map();
  let stopping = false;
  let cfg = config(p, over);

  const say = (type, data = {}) => { journal.append(p, type, data); try { emit({ type, ...data }); } catch { /* a listener never stops the work */ } };
  const task = (id) => store.findTask(store.requireProject(slug), id);
  const ticket = (t) => store.ticketId(p, t);
  const shared = () => workspace.tmpEnv(workspace.sharedTmp(p));

  function need(action) {
    const needs = { kind: action.kind, text: action.text, at: new Date().toISOString() };
    if (action.task) {
      const t = task(action.task);
      store.commentTask(slug, t.id, { by: 'orchestrator', text: `Needs a person (${action.kind}): ${action.text}` });
      store.updateTask(slug, t.id, { needs, ...(action.kind === 'escalation' ? { status: 'blocked' } : {}) });
    } else {
      store.updateProject(slug, { needs });
    }
    const event = { project: slug, task: action.task ? ticket(task(action.task)) : null, kind: action.kind, text: action.text };
    say('inbox.added', event);
    notify(p, cfg, { type: 'inbox.added', ...event });
  }

  function failAttempt(id, how, error) {
    const t = task(id);
    if (!t) return;
    const attempts = (t.attempts || 0) + 1;
    store.commentTask(slug, t.id, { by: 'orchestrator', text: `Attempt ${attempts} ended without a delivery (${how}${error ? `: ${String(error).slice(0, 500)}` : ''}). The next attempt starts with a fresh context.` });
    store.updateTask(slug, t.id, { attempts, session: null });
    say('task.attempt_failed', { task: t.id, attempts, how });
  }

  async function setup(dir) {
    if (!p.setup) return;
    const r = await verifier.run(p.setup, dir, { env: shared() });
    say(r.ok ? 'setup.ok' : 'setup.failed', { dir, command: p.setup, code: r.code, ...(r.ok ? {} : { output: r.output.slice(-600) }) });
  }

  async function integration() {
    const made = workspace.ensureIntegration(p);
    if (made.created) await setup(made.dir);
    return made;
  }

  // The folder and branch a mission on this task works in.
  async function tree(t) {
    if (!gitMode) return { cwd: p.path, branch: null, base: null };
    const base = await integration();
    const made = workspace.ensureTaskTree(p, t);
    if (made.created) await setup(made.dir);
    if (t.branch !== made.branch || !t.integrate) store.updateTask(slug, t.id, { branch: made.branch, integrate: true, merged: false });
    return { cwd: made.dir, branch: made.branch, base: base.branch };
  }

  function launch(spec, after) {
    const m = missions.enqueue({ maxRounds: cfg.rounds, ...spec, project: slug });
    say('mission.dispatched', { mission: m.id, kind: m.kind, agent: m.agent, task: m.task });
    const done = missions.execute(m.id, { ...(engine ? { engine } : {}), emit, guardPipe, options })
      .catch((e) => ({ ...m, status: 'failed', error: e.message }))
      .then(async (end) => {
        try { await after(end); } catch (e) { say('error', { text: `after mission ${m.id}: ${e.message}` }); } finally { running.delete(m.id); }
      });
    running.set(m.id, done);
  }

  function afterWork(end) {
    const t = task(end.task);
    if (!t) return;
    const session = end.session ? { agent: end.agent, id: end.session } : null;
    if (end.status === 'done') { store.updateTask(slug, t.id, { session, attempts: 0 }); say('task.delivered', { task: t.id, agent: end.agent }); return; }
    if (end.status === 'stopped') { store.updateTask(slug, t.id, { session }); return; }
    if (end.status === 'blocked' && end.question) {
      store.updateTask(slug, t.id, { session });
      const event = { project: slug, task: ticket(t), kind: 'question', text: end.question };
      say('inbox.added', event);
      notify(p, cfg, { type: 'inbox.added', ...event });
      return;
    }
    failAttempt(t.id, end.status, end.error);
  }

  function afterReview(end) {
    const t = task(end.task);
    if (!t) return;
    if (t.status === 'review' && end.status !== 'stopped') {
      const fails = (t.review_fails || 0) + 1;
      store.updateTask(slug, t.id, { review_fails: fails });
      if (fails >= 2) need({ task: t.id, kind: 'review', text: 'The reviewer agent ended twice without a verdict. Check the work, then run approve or return.' });
      return;
    }
    say(t.status === 'done' ? 'task.approved' : 'task.returned', { task: t.id, by: end.agent });
  }

  function afterPlan(end, before, check) {
    if (end.status === 'stopped') return;
    const cur = store.requireProject(slug);
    const added = cur.tasks.length - before;
    const patch = { plan_cycles: (cur.plan_cycles || 0) + 1 };
    if (end.status === 'done' && check && added === 0) patch.goal_met = true;
    store.updateProject(slug, patch);
    say('plan.ended', { status: end.status, added, check });
    if (end.status === 'blocked' && end.question) need({ kind: 'question', text: end.question });
    else if (end.status !== 'done') need({ kind: 'plan', text: `Planning ended ${end.status}${end.error ? `: ${end.error}` : ''}. Add tasks yourself or resume to try again.` });
    else if (!check && added === 0) need({ kind: 'plan', text: 'The planner created no tasks for the goal. Add tasks yourself or rewrite the goal, then resume.' });
  }

  async function integrate(t) {
    const base = await integration();
    // The integration tree belongs to the orchestrator: whatever a command or an agent left
    // modified in it is dropped, or it would block every merge.
    if (git.dirty(base.dir)) git.git(base.dir, ['reset', '--hard']);
    const r = git.merge(base.dir, t.branch, `Merge ${ticket(t)}: ${t.title}`);
    if (r.ok) {
      store.updateTask(slug, t.id, { merged: true });
      workspace.releaseTaskTree(p, t);
      say('task.merged', { task: t.id, branch: t.branch, into: base.branch, commit: r.commit });
    } else if (r.conflicts.length) {
      store.commentTask(slug, t.id, { by: 'orchestrator', text: `Merge conflict with ${base.branch} in: ${r.conflicts.join(', ').slice(0, 1200)}. Merge ${base.branch} into this branch, resolve the conflicts, run the verification and deliver again.` });
      // A conflict is not a rejection of the work: it has its own count, so approved work is not
      // escalated as "sent back too many times" because other tasks were merged first.
      const conflicts = (t.conflicts || 0) + 1;
      store.updateTask(slug, t.id, { status: 'doing', conflicts });
      say('task.conflict', { task: t.id, files: r.conflicts });
      if (conflicts >= 3) need({ task: t.id, kind: 'integration', text: `${ticket(t)} conflicted with ${base.branch} ${conflicts} times in: ${r.conflicts.join(', ').slice(0, 400)}. Resolve it by hand or say which side wins.` });
    } else {
      need({ task: t.id, kind: 'integration', text: `Could not merge ${t.branch} into ${base.branch}: ${r.output}` });
    }
  }

  // Every task is finished: prove the whole thing once more where it was all merged.
  async function finish() {
    let branch = null;
    let delivered = null;
    if (gitMode) {
      const base = await integration();
      branch = base.branch;
      if (p.verify) {
        const r = await verifier.run(p.verify, base.dir, { env: shared() });
        say(r.ok ? 'verify.passed' : 'verify.failed', { final: true, command: p.verify, code: r.code });
        if (!r.ok) {
          const fixes = p.final_fixes || 0;
          if (fixes >= cfg.maxFinalFixes) { need({ kind: 'verify', text: `The project verification still fails on ${branch} after ${fixes} fix tasks: ${p.verify}` }); return false; }
          store.addTask(slug, {
            title: 'Fix the project verification after integration', complexity: 'medium', priority: 10, created_by: 'orchestrator',
            body: `Every task is merged into ${branch}, but the project verification fails there.\nCommand: ${p.verify}\nOutput:\n${r.output.slice(-2500)}`,
            acceptance: [`${p.verify} passes on ${branch}`],
          });
          store.updateProject(slug, { final_fixes: fixes + 1 });
          return false;
        }
      }
      delivered = cfg.deliver === 'merge' && git.fastForward(p.path, branch).ok ? 'merged' : 'branch';
      workspace.releaseIntegration(p);
    }
    store.updateProject(slug, { status: 'done' });
    workspace.gc(store.requireProject(slug));
    const event = { project: slug, tasks: p.tasks.length, tokens: spent(missions.list(), store.requireProject(slug)), branch, delivered };
    say('project.done', event);
    notify(p, cfg, { type: 'project.done', ...event });
    return true;
  }

  async function apply(a) {
    const t = a.task ? task(a.task) : null;
    switch (a.type) {
      case 'work': {
        const where = await tree(t);
        const session = t.session && t.session.agent === a.agent ? t.session.id : null;
        return launch({ kind: 'work', agent: a.agent, task: t.id, session, ...where }, afterWork);
      }
      case 'review': {
        const where = await tree(t);
        return launch({ kind: 'review', agent: a.agent, task: t.id, ...where, branch: null }, afterReview);
      }
      case 'plan': {
        const cwd = gitMode ? (await integration()).dir : p.path;
        const before = p.tasks.length;
        return launch({ kind: 'plan', agent: a.agent, goal: p.goal, check: a.check, cwd }, (end) => afterPlan(end, before, a.check));
      }
      case 'integrate': return integrate(t);
      case 'approve': {
        tools.approveTask({ agent: 'orchestrator', key: '' }, { project: slug, task: t.id, result: 'The verification passed and review is switched off for this project.' });
        return say('task.approved', { task: t.id, by: 'orchestrator' });
      }
      case 'need': return need(a);
      case 'finish': return finish();
      default: throw new Error(`Unknown action: ${a.type}`);
    }
  }

  const result = (state) => {
    const cur = store.requireProject(slug);
    return { status: state, project: cur, inbox: inbox(cur), tokens: spent(missions.list(), cur) };
  };

  async function loop() {
    if (p.status === 'done' && p.tasks.some((t) => !store.settled(t))) store.updateProject(slug, { status: 'active' });
    for (const [project, tokens] of Object.entries(missions.prune())) {
      const owner = store.getProject(project);
      if (owner) store.updateProject(project, { archived_tokens: (owner.archived_tokens || 0) + tokens });
    }
    for (const m of missions.recover({ project: slug, orphans: true })) {
      say('mission.interrupted', { mission: m.id, task: m.task });
      if ((m.kind || 'work') === 'work' && m.task) failAttempt(m.task, 'interrupted', m.error);
    }
    say('orchestrator.started', { git: gitMode, concurrency: gitMode ? cfg.concurrency : 1 });
    let reminded = Date.now();
    let planned = false;
    for (;;) {
      if (stopping || workspace.stopRequested(p)) {
        for (const id of running.keys()) missions.stop(id);
        await Promise.allSettled([...running.values()]);
        return result('stopped');
      }
      p = store.requireProject(slug);
      cfg = config(p, over);
      let actions;
      if (planOnly) {
        if (planned) { if (!running.size) return result('planned'); actions = []; } else {
          planned = true;
          if (!p.goal) throw new Error(`${slug} has no goal to plan.`);
          const planner = store.listAgents().find((a) => store.rolesOf(a).includes('planner')) || store.listAgents().find((a) => store.rolesOf(a).includes('dev'));
          if (!planner) throw new Error('No agent can plan.');
          actions = [{ type: 'plan', check: false, agent: planner.id }];
        }
      } else actions = decide(p, { missions: missions.list(), agents: store.listAgents(), cfg, git: gitMode });
      for (const a of actions) {
        const key = `${a.type}:${a.task || ''}`;
        try {
          if (a.type === 'finish') { if (await apply(a)) return result('done'); } else await apply(a);
          failures.delete(key);
        } catch (e) {
          // The same action failing over and over must not spin: after three tries a person is told.
          const n = (failures.get(key) || 0) + 1;
          failures.set(key, n);
          say('error', { action: a.type, task: a.task || null, text: e.message });
          if (n >= 3) { failures.delete(key); try { need({ task: a.task, kind: 'error', text: `The orchestrator could not ${a.type} (${e.message}).` }); } catch { /* reported above */ } }
        }
      }
      if (!actions.length && !running.size) {
        if (!watch) return result('waiting');
        if (Date.now() - reminded >= cfg.remindMs) {
          reminded = Date.now();
          const waiting = inbox(p);
          say('inbox.reminder', { project: slug, waiting: waiting.length });
          notify(p, cfg, { type: 'inbox.reminder', project: slug, items: waiting });
        }
      }
      // After acting, look again at once: the board changed. Otherwise wait for a mission or a tick.
      await Promise.race([...running.values(), sleep(actions.length ? 20 : cfg.tickMs)]);
    }
  }

  const done = loop().finally(() => { say('orchestrator.stopped'); release(); });
  return { done, stop() { stopping = true; for (const id of running.keys()) missions.stop(id); } };
}

module.exports = { CONFIG, config, decide, inbox, answer, resume, configure, status, guardPolicy, run };
