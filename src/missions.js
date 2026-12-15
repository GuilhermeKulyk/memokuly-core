'use strict';
// Missions: an agent works on one task, round after round, until it reports it is done, asks a
// question, or hits a safety limit (round count, token cap, idle rounds, round timeout).
//
// Every round ends with one line of JSON written by the agent:
//   {"status": "continue" | "question" | "done", "done": "what was done", "question": "..."}
// The orchestrator reads that line to decide the next step; the agent never decides alone to
// loop forever.
const crypto = require('crypto');
const store = require('./store');
const router = require('./router');

const FILE = 'missions.json';
const OPEN = ['queued', 'running'];
const DEFAULTS = {
  maxRounds: 8,
  roundLimit: 100,
  roundMs: 45 * 60 * 1000,
  tokenCap: 1200000,
  idleRounds: 3,
  limitRetryMs: 20 * 60 * 1000,
  limitGiveUpMs: 8 * 60 * 60 * 1000,
};

const readAll = () => store.readJson(FILE, []);
const writeAll = (list) => store.writeJson(FILE, list);

function change(id, fn) {
  const list = readAll();
  const m = list.find((x) => x.id === id);
  if (!m) throw new Error(`Mission not found: ${id}`);
  fn(m);
  m.updated_at = new Date().toISOString();
  writeAll(list);
  return m;
}

const get = (id) => readAll().find((m) => m.id === id) || null;
const list = (agentId = null) => readAll().filter((m) => !agentId || m.agent === agentId);

function enqueue({ agent, project, task, goal = '', maxRounds = DEFAULTS.maxRounds, tokenCap = DEFAULTS.tokenCap }) {
  const a = store.getAgent(agent);
  if (!a) throw new Error(`Agent not found: ${agent}`);
  const p = store.requireProject(project);
  if (!p.path) throw new Error(`Project ${p.slug} has no folder.`);
  const t = task ? store.findTask(p, task) : null;
  if (task && !t) throw new Error(`Task not found: ${task}`);
  const all = readAll();
  if (t && all.some((m) => OPEN.includes(m.status) && m.project === p.slug && m.task === t.id)) throw new Error(`Task ${t.id} already has an open mission.`);
  const m = {
    id: `m${crypto.randomBytes(4).toString('hex')}`, agent: a.id, project: p.slug, task: t ? t.id : null, goal: String(goal || '').slice(0, 2000),
    status: 'queued', max_rounds: Math.max(1, Math.min(DEFAULTS.roundLimit, Math.floor(Number(maxRounds) || DEFAULTS.maxRounds))),
    token_cap: Math.max(1000, Math.floor(Number(tokenCap) || DEFAULTS.tokenCap)),
    session: null, rounds: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  all.push(m);
  writeAll(all);
  return m;
}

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

function systemPrompt(agent, p) {
  return [
    `You are ${agent.name}, ${agent.role || 'an agent'} working on the project "${p.name}" (folder: ${p.path}).`,
    'Work on one task at a time until it is finished. Decide technical questions yourself and record the decision on the task with comment_task.',
    'Never delete or convert user data, never remove a feature on your own, and never write passwords, tokens or keys into tasks or notes.',
    'Done means proven: a command that runs, a test that passes, a file or a link.',
    REPORT_RULE,
  ].join('\n');
}

function taskCard(p, t) {
  if (!t) return '';
  const comments = t.comments.slice(-5).map((c) => `- ${c.at.slice(0, 16).replace('T', ' ')} ${c.by}: ${c.text}`).join('\n');
  return `## ${store.ticketId(p, t)} · ${t.title}\nStatus: ${t.status} | Complexity: ${t.complexity}\n${t.body ? `\n${t.body}\n` : ''}${comments ? `\nRecent comments:\n${comments}\n` : ''}`;
}

function roundPrompt(m, n, p, t) {
  const last = m.rounds.slice(-3).map((r) => `- Round ${r.n}: ${r.done || r.error || '(no report)'}`).join('\n');
  return [
    `Round ${n} of at most ${m.max_rounds}.`,
    taskCard(p, t),
    m.goal ? `Goal: ${m.goal}` : '',
    last ? `Previous rounds:\n${last}` : 'Start.',
  ].filter(Boolean).join('\n\n');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs one round with the token cap and the round timeout.
async function runRound(engine, opts, ctl, cfg, emit) {
  let capped = false;
  const handle = engine.run(opts, (ev) => {
    if (ev && ev.type === 'tokens' && ev.total > opts.tokenCap && !capped) { capped = true; handle.stop(); }
    emit(ev);
  });
  ctl.current = handle;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; handle.stop(); }, cfg.roundMs);
  const result = await handle.done;
  clearTimeout(timer);
  ctl.current = null;
  if (timedOut) result.error = `the round took longer than ${Math.round(cfg.roundMs / 60000)} minutes`;
  return { ...result, capped };
}

// Runs a mission to the end. engine defaults to the real engine; tests inject a fake one.
// Returns the final mission record.
async function execute(id, { engine = require('./engine'), emit = () => {}, guardPipe = null, options = {} } = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const ctl = { current: null, stop: false };
  let m = change(id, (x) => { x.status = 'running'; });
  const agent = store.getAgent(m.agent);
  const finish = (status, extra = {}) => change(id, (x) => { x.status = status; Object.assign(x, extra); });
  let idle = 0;
  let limitedSince = null;

  for (let n = m.rounds.length + 1; n <= m.max_rounds; n++) {
    if (ctl.stop) return finish('stopped');
    const p = store.requireProject(m.project);
    const t = m.task ? store.findTask(p, m.task) : null;
    if (t && t.status === 'todo') store.updateTask(p.slug, t.id, { status: 'doing', owner: agent.id });
    const route = router.pick({ agent, task: t, mode: 'mission' });
    const opts = {
      agent, key: `mission:${m.id}`, cwd: p.path, system: systemPrompt(agent, p), prompt: roundPrompt(m, n, p, t),
      session: m.session, model: route.model, effort: route.effort, guardPipe, tokenCap: m.token_cap,
    };
    emit({ mission: m.id, type: 'round', n, model: route.model, reason: route.reason });
    let result = await runRound(engine, opts, ctl, cfg, (ev) => emit({ mission: m.id, type: 'progress', event: ev }));
    if (result.error && m.session && engine.lostSession && engine.lostSession(result)) {
      result = await runRound(engine, { ...opts, session: null }, ctl, cfg, (ev) => emit({ mission: m.id, type: 'progress', event: ev }));
    }
    if (result.stopped && !result.capped) return finish('stopped');

    if (result.error && router.usageLimited(result)) {
      limitedSince = limitedSince || Date.now();
      if (Date.now() - limitedSince > cfg.limitGiveUpMs) return finish('failed', { error: 'usage limit did not reset in time' });
      emit({ mission: m.id, type: 'notice', text: 'Usage limit reached: waiting before retrying.' });
      await sleep(cfg.limitRetryMs);
      n -= 1;
      continue;
    }
    limitedSince = null;

    const report = parseReport(result.answer);
    const round = {
      n, at: new Date().toISOString(), model: route.model, status: report.status || null, done: report.done || null,
      error: result.error || (result.capped ? `token cap reached (${m.token_cap})` : null),
      files: result.files.length, commands: result.commands, tokens: result.live || null,
    };
    m = change(id, (x) => { x.rounds.push(round); x.session = result.session || x.session; });
    emit({ mission: m.id, type: 'round_end', round });

    if (result.error && !result.capped) return finish('failed', { error: result.error });
    if (report.status === 'done') {
      if (t) store.updateTask(p.slug, t.id, { status: 'review' });
      return finish('done');
    }
    if (report.status === 'question') {
      if (t) {
        store.commentTask(p.slug, t.id, { by: agent.id, text: `Question: ${report.question || report.done || '(no text)'}` });
        store.updateTask(p.slug, t.id, { status: 'blocked' });
      }
      return finish('blocked', { question: report.question || null });
    }
    // A round with no files, no commands and no report is idle; too many in a row ends the mission.
    idle = !result.files.length && !result.commands && !report.status ? idle + 1 : 0;
    if (idle >= cfg.idleRounds) return finish('blocked', { error: `${idle} idle rounds in a row` });
  }
  return finish('limit');
}

module.exports = { DEFAULTS, OPEN, enqueue, execute, get, list, parseReport, systemPrompt, roundPrompt, REPORT_RULE };
