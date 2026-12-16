'use strict';
// Missions: one agent on one task, round after round, until it reports it is done, asks a
// question, or hits a safety limit (round count, token cap, idle rounds, round timeout, stall).
//
// Every round ends with one line of JSON written by the agent:
//   {"status": "continue" | "question" | "done", "done": "what was done", "question": "..."}
// The orchestrator reads that line to decide the next step; the agent never decides alone to
// loop forever, and "done" is only accepted after the orchestrator's own checks:
//   work    the leftover changes are committed and the verification command passes
//   review  a verdict was recorded (approve_task or return_task)
//   plan    nothing more: the tasks it created are the result
// A failed check goes back to the agent as feedback in the next round, in the same session.
const crypto = require('crypto');
const os = require('os');
const store = require('./store');
const router = require('./router');
const workspace = require('./workspace');
const journal = require('./journal');
const git = require('./git');
const verifier = require('./verify');

const FILE = 'missions.json';
const OPEN = ['queued', 'running'];
const KINDS = ['work', 'review', 'plan'];
const DEFAULTS = {
  maxRounds: 8,
  roundLimit: 100,
  roundMs: 45 * 60 * 1000,
  stallMs: 15 * 60 * 1000, // no event at all from the agent for this long: the round is stuck
  tokenCap: 4000000, // for the whole mission, all rounds together
  idleRounds: 3,
  limitRetryMs: 20 * 60 * 1000,
  limitGiveUpMs: 8 * 60 * 60 * 1000,
  leaseMs: 2 * 60 * 1000,
  heartbeatMs: 30 * 1000,
  verifyMs: 15 * 60 * 1000,
};

const readAll = () => store.readJson(FILE, []);
const writeAll = (list) => store.writeJson(FILE, list);
const stamp = () => new Date().toISOString();
const controls = new Map(); // missions running in this process: id -> { stop, current }

function change(id, fn) {
  return store.withLock('missions', () => {
    const list = readAll();
    const m = list.find((x) => x.id === id);
    if (!m) throw new Error(`Mission not found: ${id}`);
    fn(m);
    m.updated_at = stamp();
    writeAll(list);
    return m;
  });
}

const get = (id) => readAll().find((m) => m.id === id) || null;
const list = (agentId = null) => readAll().filter((m) => !agentId || m.agent === agentId);
const tokensOf = (m) => m.tokens || 0;

function enqueue({ agent, project, task, goal = '', kind = 'work', maxRounds = DEFAULTS.maxRounds, tokenCap = DEFAULTS.tokenCap, cwd = null, branch = null, base = null, session = null, check = false }) {
  if (!KINDS.includes(kind)) throw new Error(`Invalid mission kind: ${kind}`);
  const a = store.getAgent(agent);
  if (!a) throw new Error(`Agent not found: ${agent}`);
  const p = store.requireProject(project);
  if (!p.path) throw new Error(`Project ${p.slug} has no folder.`);
  const t = task ? store.findTask(p, task) : null;
  if (task && !t) throw new Error(`Task not found: ${task}`);
  if (kind === 'review' && (!t || t.status !== 'review')) throw new Error('A review mission needs a task in review.');
  return store.withLock('missions', () => {
    const all = readAll();
    if (t && all.some((m) => OPEN.includes(m.status) && m.project === p.slug && m.task === t.id)) throw new Error(`Task ${t.id} already has an open mission.`);
    const m = {
      id: `m${crypto.randomBytes(4).toString('hex')}`, kind, agent: a.id, project: p.slug, task: t ? t.id : null, goal: String(goal || '').slice(0, 4000),
      status: 'queued', max_rounds: Math.max(1, Math.min(DEFAULTS.roundLimit, Math.floor(Number(maxRounds) || DEFAULTS.maxRounds))),
      token_cap: Math.max(1000, Math.floor(Number(tokenCap) || DEFAULTS.tokenCap)), tokens: 0,
      cwd, branch, base, check: !!check, session, rounds: [], created_at: stamp(), updated_at: stamp(),
    };
    all.push(m);
    writeAll(all);
    return m;
  });
}

// ---------- leases ----------
// A running mission holds a lease that its process renews. When the process dies the lease is
// what lets the next start see the mission as interrupted instead of "running" forever.

const newLease = (token, ms) => ({ token, pid: process.pid, host: os.hostname(), expires: new Date(Date.now() + ms).toISOString() });

function isStale(m, at = Date.now()) {
  const l = m.lease;
  if (!l) return at - Date.parse(m.updated_at) > DEFAULTS.leaseMs;
  if (l.host !== os.hostname()) return at > Date.parse(l.expires);
  return l.pid === process.pid ? !controls.has(m.id) : !workspace.pidAlive(l.pid);
}

// Marks missions whose process is gone as interrupted and returns them. With orphans, missions
// of the project that were queued but never started count too.
function recover({ project = null, orphans = false } = {}) {
  return store.withLock('missions', () => {
    const all = readAll();
    const lost = all.filter((m) => (!project || m.project === project)
      && ((m.status === 'running' && isStale(m)) || (orphans && m.status === 'queued' && !controls.has(m.id))));
    if (!lost.length) return [];
    for (const m of lost) { m.status = 'interrupted'; m.error = 'the process running this mission ended'; m.lease = null; m.updated_at = stamp(); }
    writeAll(all);
    return lost;
  });
}

// Keeps the store small: closed missions beyond the newest `keep` are dropped. Returns the tokens
// they had spent per project, so a budget still counts them.
function prune({ keep = 400 } = {}) {
  return store.withLock('missions', () => {
    const all = readAll();
    const closed = all.filter((m) => !OPEN.includes(m.status));
    if (closed.length <= keep) return {};
    const drop = new Set(closed.slice(0, closed.length - keep).map((m) => m.id));
    const tokens = {};
    for (const m of all) if (drop.has(m.id)) tokens[m.project] = (tokens[m.project] || 0) + tokensOf(m);
    writeAll(all.filter((m) => !drop.has(m.id)));
    return tokens;
  });
}

// Stops a mission: directly when it runs in this process, otherwise by changing its status, which
// the owning process notices at its next heartbeat.
function stop(id) {
  const ctl = controls.get(id);
  if (ctl) { ctl.stop = true; if (ctl.current) ctl.current.stop(); return true; }
  const m = get(id);
  if (!m || !OPEN.includes(m.status)) return false;
  change(id, (x) => { x.status = 'stopped'; });
  return true;
}

// ---------- prompts ----------

// Reads the last {"status": ...} JSON object in the answer.
function parseReport(answer) {
  const found = String(answer || '').match(/\{[^{}]*"status"[^{}]*\}/g);
  if (!found) return {};
  try {
    const r = JSON.parse(found[found.length - 1]);
    const status = String(r.status || '').toLowerCase();
    return { status: ['continue', 'question', 'done'].includes(status) ? status : '', done: String(r.done || '').trim(), question: String(r.question || '').trim() };
  } catch { return {}; }
}

const REPORT_RULE = 'End every answer with one line of JSON only: {"status":"continue"|"question"|"done","done":"what you did and where you stopped","question":"only when status is question"}. Use "question" only for a decision you cannot make yourself (spending money, publishing, credentials, deleting user data, product direction). Use "done" when the task is delivered with proof.';

const ROLE_RULES = {
  work: (m) => [
    'Work on one task at a time until it is finished. Decide technical questions yourself and record the decision on the task with comment_task.',
    'Stay inside the task. Other work you notice goes on the task as a comment, not into this change.',
    'Never delete or convert user data, never remove a feature on your own, and never write passwords, tokens or keys into tasks or notes.',
    'Done means proven: a command that runs, a test that passes, a file or a link. Meet every acceptance criterion and hand the work in with deliver_task.',
    m.branch ? 'Commit your work on the current branch before you report done. Do not push, merge, rebase or switch branches: the orchestrator merges approved work.' : '',
  ],
  review: (m) => [
    'You are reviewing, not building: do not change project files.',
    `Check the delivered work against the task and every acceptance criterion. Read the change${m.base ? ` (git diff ${m.base}...HEAD)` : ''}, run the proof yourself, and try at least one case the author may have missed.`,
    'Be skeptical: a claim without evidence is not proof, and "looks fine" is not a result.',
    'Then call approve_task with what you ran and saw, or return_task with what failed and how to repeat it. One of the two is required before you report done.',
  ],
  plan: () => [
    'You are planning, not building: do not change project files.',
    'Read the project, then break the goal into tasks with add_task. Each task must be small enough for one agent to finish and prove in one sitting, carry acceptance criteria that can be checked (a command, a test, a behaviour someone can observe), name the tasks it depends on, and have a complexity (low, medium, high).',
    'What only the person can do is a task with role "person": creating an account somewhere, paying, giving a key or a credential, signing, deciding a legal or business matter, publishing to a store. Its title says what to do, its body gives the exact steps and what to write back (never ask for a secret to be pasted: say where to put it, such as a file the project ignores). The tasks that need the result depend on it; everything else goes on without it, with a stand-in that is clearly marked. Never fake one of these, and never create an account or accept terms yourself.',
    'Prefer few tasks with clear boundaries that do not edit the same files. Do not create tasks for work that already exists, and do not pad the plan.',
  ],
};

// The language of the person: what they read on the board is written in it. It comes from
// settings.json ("language": "pt-BR") or from the machine.
const LANGUAGES = { pt: 'Brazilian Portuguese', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian', ja: 'Japanese', zh: 'Chinese', ko: 'Korean' };
function personLanguage() {
  if (process.env.MEMOKULY_CORE_LANGUAGE) return process.env.MEMOKULY_CORE_LANGUAGE;
  const set = store.readJson('settings.json', {}).language;
  let tag = typeof set === 'string' && set.trim() ? set.trim() : '';
  if (!tag) { try { tag = Intl.DateTimeFormat().resolvedOptions().locale || ''; } catch { tag = ''; } }
  return LANGUAGES[tag.slice(0, 2).toLowerCase()] || 'English';
}
function languageRule() {
  const lang = personLanguage();
  if (lang === 'English') return '';
  return `The person reads ${lang}. Write in ${lang} everything they read: task titles and bodies, acceptance criteria, comments, questions, delivery summaries and proofs, review results, tasks for the person. Code, file names, identifiers, commit messages and the project's own documentation stay as the project has them.`;
}

// Decisions made for the whole project: every agent reads them, so an answer is given once.
function decisionsText(p) {
  const list = (p.decisions || []).map((d) => `- ${d.text}`).join('\n');
  return list ? `Decisions already made for this project. Follow them and do not ask about them again:\n${list}` : '';
}

function systemPrompt(agent, p, m = {}, ws = null) {
  const kind = KINDS.includes(m.kind) ? m.kind : 'work';
  const cwd = m.cwd || p.path;
  return [
    `You are ${agent.name}, ${agent.role || 'an agent'} working on the project "${p.name}" (folder: ${cwd}).`,
    ...ROLE_RULES[kind](m),
    kind === 'plan' ? '' : 'Stop every server or background process you start before you report, and say in your report if one could not be stopped.',
    decisionsText(p),
    languageRule(),
    ...(ws ? [
      `Workspace rules. Change project files only inside ${cwd}${m.branch ? ` (git branch ${m.branch})` : ''}.`,
      `Scratch files (logs, downloads, experiments, throwaway scripts) go in ${ws.tmp}; TMPDIR, TEMP and TMP already point there and it is deleted when the mission ends.`,
      `Notes you want to find again in a later mission go in ${ws.notes}; read it first if it exists.`,
      'Create nothing anywhere else: not in the home folder, not in the system temp folder, not next to the project.',
    ] : []),
    REPORT_RULE,
  ].filter(Boolean).join('\n');
}

// The card shows the start of a comment; get_task has the whole text when the agent needs it.
const commentLine = (c) => `- ${c.at.slice(0, 16).replace('T', ' ')} ${c.by}: ${c.text.length > 700 ? `${c.text.slice(0, 700)}...` : c.text}`;

function taskCard(p, t) {
  if (!t) return '';
  const comments = t.comments.slice(-5).map(commentLine).join('\n');
  const criteria = (t.acceptance || []).map((a) => `- ${a}`).join('\n');
  return `## ${store.ticketId(p, t)} · ${t.title}\nStatus: ${t.status} | Complexity: ${t.complexity}\n${t.body ? `\n${t.body}\n` : ''}${criteria ? `\nAcceptance criteria:\n${criteria}\n` : ''}${comments ? `\nRecent comments:\n${comments}\n` : ''}`;
}

function goalText(m, p) {
  if (m.kind !== 'plan') return m.goal ? `Goal: ${m.goal}` : '';
  const board = p.tasks.map((t) => `- ${store.ticketId(p, t)} [${t.status}] ${t.title}`).join('\n');
  return [
    `Goal of the project: ${m.goal}`,
    require('./machine').describe(),
    board ? `Tasks on the board:\n${board}` : 'The board is empty.',
    m.check
      ? 'Every task on the board is finished. Check the goal against the real state of the project: run it, run its tests. If something is missing or broken, add tasks for exactly that. If the goal is met, add nothing and report done.'
      : 'Create the tasks that take the project from its current state to the goal, then report done.',
  ].join('\n\n');
}

// compact: a later round of a mission whose session is alive. The agent already has the task
// and the rules in its context, so repeating them every round would only spend tokens; it gets
// what is new (feedback, comments written by others since the last round).
function roundPrompt(m, n, p, t, { compact = false, agentId = null } = {}) {
  const feedback = m.feedback ? `The orchestrator did not accept the last round. Fix this first:\n${m.feedback}` : '';
  if (compact) {
    const since = (m.rounds[m.rounds.length - 1] || {}).at || '';
    const fresh = t ? t.comments.filter((c) => c.at > since && c.by !== agentId).slice(-5).map(commentLine).join('\n') : '';
    return [
      `Round ${n} of at most ${m.max_rounds}. Continue ${t ? store.ticketId(p, t) : 'the goal'}: the task and the rules are unchanged.`,
      fresh ? `New comments on the task:\n${fresh}` : '',
      feedback,
    ].filter(Boolean).join('\n\n');
  }
  const last = m.rounds.slice(-3).map((r) => `- Round ${r.n}: ${r.done || r.error || '(no report)'}`).join('\n');
  return [
    `Round ${n} of at most ${m.max_rounds}.`,
    taskCard(p, t),
    goalText(m, p),
    last ? `Previous rounds:\n${last}` : 'Start.',
    feedback,
  ].filter(Boolean).join('\n\n');
}

// ---------- rounds ----------

// Sleeps in short steps so a stop request is noticed.
async function pause(ms, ctl) {
  const end = Date.now() + ms;
  while (!ctl.stop && Date.now() < end) await new Promise((r) => setTimeout(r, Math.min(500, Math.max(1, end - Date.now()))));
}

// Runs one round with the token cap, the round timeout and the stall watchdog.
async function runRound(engine, opts, ctl, cfg, emit) {
  let capped = false;
  let cut = null;
  let lastEvent = Date.now();
  const handle = engine.run(opts, (ev) => {
    lastEvent = Date.now();
    if (ev && ev.type === 'tokens' && ev.total > opts.tokenCap && !capped) { capped = true; handle.stop(); }
    emit(ev);
  });
  ctl.current = handle;
  const timer = setTimeout(() => { cut = `the round took longer than ${Math.round(cfg.roundMs / 60000)} minutes`; handle.stop(); }, cfg.roundMs);
  const watch = setInterval(() => {
    if (!cut && Date.now() - lastEvent > cfg.stallMs) { cut = `the agent gave no sign of life for ${Math.round(cfg.stallMs / 60000)} minutes`; handle.stop(); }
  }, Math.max(50, Math.min(5000, cfg.stallMs / 4)));
  let result;
  try { result = await handle.done; } catch (e) { result = { error: e.message }; } finally {
    clearTimeout(timer);
    clearInterval(watch);
    ctl.current = null;
  }
  result = { files: [], commands: 0, ...result };
  // A round the orchestrator cut short is a failed round, not a stop asked for by a person.
  if (cut) return { ...result, error: cut, stopped: false, capped };
  return { ...result, capped };
}

// ---------- acceptance of "done" ----------

async function acceptWork({ m, p, t, agent, cwd, ws, report, cfg, emit }) {
  if (!t) return { ok: true };
  const ticket = store.ticketId(p, t);
  let commit = null;
  if (m.branch) {
    if (git.dirty(cwd)) git.commitAll(cwd, `${ticket}: ${t.title}`);
    commit = git.head(cwd);
  }
  const command = t.verify || p.verify;
  if (command) {
    emit({ mission: m.id, type: 'notice', text: `Verifying ${ticket}: ${command}` });
    const r = await verifier.run(command, cwd, { timeoutMs: cfg.verifyMs, env: ws ? ws.env : {} });
    journal.append(p, r.ok ? 'verify.passed' : 'verify.failed', { task: t.id, mission: m.id, command, code: r.code, ms: r.ms });
    emit({ mission: m.id, type: 'verify', ok: r.ok, command, code: r.code });
    if (!r.ok) {
      store.commentTask(p.slug, t.id, { by: 'orchestrator', text: `Verification failed (${command}, exit ${r.code}):\n${r.output.slice(-600)}` });
      if (t.status === 'review') store.updateTask(p.slug, t.id, { status: 'doing' });
      return { ok: false, feedback: `The verification command failed: ${command} (exit ${r.code}). The task is not delivered until it passes. Output:\n${r.output}` };
    }
  }
  const fresh = store.findTask(store.requireProject(p.slug), t.id);
  if (fresh.status !== 'review' || fresh.delivered_by !== agent.id) {
    store.commentTask(p.slug, t.id, { by: agent.id, text: `Delivered: ${report.done || '(no summary)'}${command ? `\nProof: ${command} passed` : ''}${commit ? `\nCommit: ${commit}` : ''}` });
  }
  store.updateTask(p.slug, t.id, { status: 'review', delivered_by: agent.id, ...(commit ? { commit } : {}), ...(m.branch ? { branch: m.branch } : {}) });
  return { ok: true };
}

function acceptReview({ p, t }) {
  if (!t || store.findTask(store.requireProject(p.slug), t.id).status !== 'review') return { ok: true };
  return { ok: false, feedback: 'No verdict was recorded. Call approve_task (with what you ran and saw) or return_task (with what failed and how to repeat it).' };
}

const ACCEPT = { work: acceptWork, review: acceptReview, plan: () => ({ ok: true }) };

// ---------- execution ----------

// Runs a mission to the end. engine defaults to the real engine; tests inject a fake one.
// Returns the final mission record.
async function execute(id, { engine = require('./engine'), emit = () => {}, guardPipe = null, options = {} } = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const ctl = { current: null, stop: false };
  const token = crypto.randomBytes(6).toString('hex');
  controls.set(id, ctl);
  let m = change(id, (x) => { x.status = 'running'; x.lease = newLease(token, cfg.leaseMs); x.error = undefined; });
  const kind = KINDS.includes(m.kind) ? m.kind : 'work';
  const agent = store.getAgent(m.agent);
  const project = store.requireProject(m.project);
  if (!agent) {
    controls.delete(id);
    return change(id, (x) => { x.status = 'failed'; x.lease = null; x.error = `agent ${m.agent} no longer exists or is disabled`; });
  }
  const ws = project.path ? workspace.prepareRun(project, agent, m.id) : null;
  const cwd = m.cwd || project.path;
  const ours = (x) => x.status === 'running' && x.lease && x.lease.token === token;
  // The lease is renewed here. If the mission is no longer ours (stopped from another process,
  // or declared interrupted), this process must stop touching it.
  const beat = setInterval(() => {
    try {
      const cur = change(id, (x) => { if (ours(x)) x.lease = newLease(token, cfg.leaseMs); });
      if (!ours(cur)) { ctl.stop = true; if (ctl.current) ctl.current.stop(); }
    } catch { /* a busy store: the next beat renews */ }
  }, cfg.heartbeatMs);
  beat.unref();
  const finish = (status, extra = {}) => {
    const end = change(id, (x) => { if (ours(x)) { x.status = status; x.lease = null; Object.assign(x, extra); } });
    journal.append(project, 'mission.ended', { mission: id, kind, agent: agent.id, task: m.task, status: end.status, rounds: end.rounds.length, tokens: tokensOf(end), error: end.error || undefined });
    return end;
  };
  journal.append(project, 'mission.started', { mission: id, kind, agent: agent.id, task: m.task });

  try {
    let idle = 0;
    let limitedSince = null;
    for (let n = m.rounds.length + 1; n <= m.max_rounds; n++) {
      if (ctl.stop) return finish('stopped');
      const p = store.requireProject(m.project);
      const t = m.task ? store.findTask(p, m.task) : null;
      if (tokensOf(m) >= m.token_cap) return finish('limit', { error: `token cap reached (${m.token_cap})` });
      if (kind === 'work' && t && t.status === 'todo') store.updateTask(p.slug, t.id, { status: 'doing', owner: agent.id });
      // A plan decides everything that follows, so it is routed as the hardest kind of work.
      const route = router.pick({ agent, task: t || (kind === 'plan' ? { complexity: 'high' } : null), mode: 'mission', boost: kind === 'work' && t ? t.attempts || 0 : 0 });
      const opts = {
        agent, key: `mission:${m.id}`, cwd, system: systemPrompt(agent, p, m, ws),
        prompt: roundPrompt(m, n, p, t, { compact: !!m.session && m.rounds.length > 0, agentId: agent.id }),
        session: m.session, model: route.model, effort: route.effort, guardPipe, tokenCap: m.token_cap - tokensOf(m),
        ...(ws ? { runDir: ws.runDir, addDirs: [ws.agentDir], env: ws.env } : {}),
      };
      emit({ mission: m.id, type: 'round', n, model: route.model, reason: route.reason });
      const progress = (ev) => emit({ mission: m.id, type: 'progress', event: ev });
      let result = await runRound(engine, opts, ctl, cfg, progress);
      if (result.error && m.session && engine.lostSession && engine.lostSession(result)) {
        result = await runRound(engine, { ...opts, session: null, prompt: roundPrompt(m, n, p, t) }, ctl, cfg, progress);
      }
      if (ctl.stop || (result.stopped && !result.capped)) return finish('stopped');

      if (result.error && router.usageLimited(result)) {
        limitedSince = limitedSince || Date.now();
        if (Date.now() - limitedSince > cfg.limitGiveUpMs) return finish('failed', { error: 'usage limit did not reset in time' });
        emit({ mission: m.id, type: 'notice', text: 'Usage limit reached: waiting before retrying.' });
        await pause(cfg.limitRetryMs, ctl);
        n -= 1;
        continue;
      }
      limitedSince = null;

      const report = parseReport(result.answer);
      const stray = ws ? workspace.outside(result.files, [cwd, ws.agentDir], cwd) : [];
      const round = {
        n, at: stamp(), model: route.model, status: report.status || null, done: report.done || null,
        error: result.error || (result.capped ? `token cap reached (${m.token_cap})` : null),
        files: result.files.length, commands: result.commands, tokens: result.live || null,
      };
      m = change(id, (x) => { x.rounds.push(round); x.session = result.session || x.session; x.tokens = tokensOf(x) + (result.live || 0); x.fresh = (x.fresh || 0) + (result.usage ? (result.usage.input || 0) + (result.usage.cache_write || 0) + (result.usage.output || 0) : 0); x.feedback = null; });
      emit({ mission: m.id, type: 'round_end', round });
      if (result.error && !result.capped) return finish('failed', { error: result.error });

      const feedback = [];
      if (stray.length) {
        journal.append(p, 'hygiene.outside', { mission: m.id, agent: agent.id, task: m.task, files: stray });
        if (t) store.commentTask(p.slug, t.id, { by: 'orchestrator', text: `${agent.id} wrote outside its workspace: ${stray.join(', ').slice(0, 1500)}` });
        feedback.push(`You wrote outside your workspace: ${stray.join(', ')}. Move what is needed into the project or your scratch folder and remove the rest.`);
      }
      if (report.status === 'done') {
        let verdict;
        try { verdict = await ACCEPT[kind]({ m, p, t, agent, cwd, ws, report, cfg, emit }); } catch (e) { return finish('failed', { error: `could not accept the work: ${e.message}` }); }
        if (verdict.ok) return finish('done');
        feedback.push(verdict.feedback);
      }
      if (report.status === 'question') {
        const question = report.question || report.done || '(no text)';
        if (t) {
          store.commentTask(p.slug, t.id, { by: agent.id, text: `Question: ${question}` });
          store.updateTask(p.slug, t.id, { status: 'blocked', needs: { kind: 'question', text: question, at: stamp() } });
        }
        return finish('blocked', { question });
      }
      if (!report.status && !result.capped) feedback.push('Your last answer did not end with the status line. End every answer with it.');
      if (feedback.length) m = change(id, (x) => { x.feedback = feedback.join('\n\n').slice(0, 6000); });
      // A round with no files, no commands and no report is idle; too many in a row ends the mission.
      idle = !result.files.length && !result.commands && !report.status ? idle + 1 : 0;
      if (idle >= cfg.idleRounds) return finish('blocked', { error: `${idle} idle rounds in a row` });
    }
    return finish('limit', { error: `no result after ${m.max_rounds} rounds` });
  } catch (e) {
    return finish('failed', { error: e.message });
  } finally {
    clearInterval(beat);
    controls.delete(id);
    if (ws) workspace.finishRun(project, agent, id);
  }
}

module.exports = { languageRule, personLanguage, decisionsText, DEFAULTS, OPEN, KINDS, enqueue, execute, get, list, stop, recover, prune, isStale, tokensOf, parseReport, systemPrompt, roundPrompt, REPORT_RULE };
