'use strict';
// The pilot: what makes the app act without being asked. When it is on, it looks at every
// project a few times a minute and does the next obvious thing: starts the agents where there
// is work, asks the promotion agent for launch posts when a project is finished, keeps the
// weekly rhythm of posts, and holds everything when the plan is almost used up.
//
// What it never does: publish a post, spend credits, answer for the person or approve
// anything. Those wait in "needs you", which the pilot only points at.
//
// `decide` is pure: (snapshot, memory, now) -> actions. `apply` is in the panel, which owns the
// running orchestrators. Every action goes to <home>/pilot.jsonl.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const BRAKE_AT = 95; // percent of the session window or of the week
const RESTART_MS = 30 * 60 * 1000; // after a run ends, the pilot waits before starting it again
const DRAFT_MS = 24 * 60 * 60 * 1000; // at most one automatic request for posts per project per day
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const settings = () => store.readJson('settings.json', {}).pilot || {};
const isOn = () => settings().on === true;
const projectOn = (slug) => (settings().off || []).includes(slug) === false;
function configure({ on, project, projectOn: value }) {
  const all = store.readJson('settings.json', {});
  const cur = { on: false, off: [], ...(all.pilot || {}) };
  if (on !== undefined) cur.on = on === true;
  if (project) cur.off = value === false ? [...new Set([...cur.off, project])] : cur.off.filter((s) => s !== project);
  store.writeJson('settings.json', { ...all, pilot: cur });
  return cur;
}

// Why nothing may start, or null. The plan is the person's money: at the limit, wait for renewal.
function brake(usage) {
  if (!usage) return null;
  if (usage.subscription === false) return 'Claude Code is not using the subscription (usage would be billed)';
  if (usage.session && usage.session.percent >= BRAKE_AT) return `the plan session is at ${usage.session.percent}%`;
  if (usage.week && usage.week.percent >= BRAKE_AT) return `the plan week is at ${usage.week.percent}%`;
  return null;
}

// projects: [{ slug, exists, goal, state, running, blocked, openTasks, tasks, endedAt, endedStatus,
//              marketing: { accounts, waiting, approved, week, frequency, busy } }]
// memory: { [slug]: { startedAt, draftedAt, launched } }
function decide({ projects, usage }, memory = {}, now = Date.now()) {
  const held = brake(usage);
  if (held) return { held, actions: [] };
  const actions = [];
  for (const p of projects) {
    if (!p.exists || p.auto === false) continue;
    const m = memory[p.slug] || {};
    const mk = p.marketing || {};
    // 1. Work to do and nobody on it: start the agents.
    const hasWork = p.goal && p.state !== 'done' && !p.blocked && (p.openTasks > 0 || p.tasks === 0);
    const rested = !p.endedAt || now - Date.parse(p.endedAt) > RESTART_MS;
    if (hasWork && !p.running && rested && p.endedStatus !== 'error') actions.push({ type: 'start', slug: p.slug, reason: p.tasks === 0 ? 'the goal has no tasks yet' : `${p.openTasks} task(s) to do` });
    // 2. Promotion: launch posts when the project is finished, then the weekly rhythm.
    if (!mk.accounts || mk.busy) continue;
    const quiet = !m.draftedAt || now - m.draftedAt > DRAFT_MS;
    if (p.state === 'done' && !m.launched && mk.waiting === 0) {
      actions.push({ type: 'draft', slug: p.slug, launch: true, reason: 'the project is finished', request: 'The project was just finished. Draft the posts that announce it: what was built, for whom, and how to try it. One per registered account.' });
    } else if (mk.frequency > 0 && quiet && mk.week < mk.frequency && mk.waiting + mk.approved < mk.frequency) {
      const n = Math.min(mk.frequency - mk.week, mk.frequency - mk.waiting - mk.approved);
      actions.push({ type: 'draft', slug: p.slug, reason: `${mk.week} of ${mk.frequency} posts this week`, request: `Draft ${n} post(s) to keep the plan of ${mk.frequency} per week. Look at what changed in the project recently and at the posts already in the queue, and do not repeat them.` });
    }
  }
  return { held: null, actions };
}

// Remembers what was done, so the same thing is not done twice.
function remember(memory, action, now = Date.now()) {
  const m = { ...(memory[action.slug] || {}) };
  if (action.type === 'start') m.startedAt = now;
  if (action.type === 'draft') { m.draftedAt = now; if (action.launch) m.launched = true; }
  return { ...memory, [action.slug]: m };
}
// A project that is no longer finished (new tasks came in) gets a new launch when it finishes again.
function forget(memory, projects) {
  const out = { ...memory };
  for (const p of projects) if (out[p.slug] && out[p.slug].launched && p.state !== 'done') out[p.slug] = { ...out[p.slug], launched: false };
  return out;
}

const logFile = () => path.join(store.ensure(), 'pilot.jsonl');
function log(entry) {
  try { fs.appendFileSync(logFile(), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); } catch { /* the log never stops the pilot */ }
}
function recent(limit = 30) {
  let text = '';
  try { text = fs.readFileSync(logFile(), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n').slice(-limit * 2)) { if (line) { try { out.push(JSON.parse(line)); } catch { /* a cut line */ } } }
  return out.slice(-limit).reverse();
}
const loadMemory = () => store.readJson('pilot.json', {});
const saveMemory = (m) => store.writeJson('pilot.json', m);

module.exports = { BRAKE_AT, RESTART_MS, DRAFT_MS, WEEK_MS, isOn, projectOn, configure, brake, decide, remember, forget, log, recent, loadMemory, saveMemory };
