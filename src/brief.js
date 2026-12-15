'use strict';
// The brief: what happened in every project in the last day and what waits for the person,
// in one place. It is counted from the journals and the post queues, so reading it costs no
// tokens. Also keeps the time each waiting item first appeared, so the app can remind the
// person of what has been waiting too long instead of showing it once and going quiet.
const store = require('./store');

const DAY_MS = 24 * 60 * 60 * 1000;
const LATE_MS = 3 * 60 * 60 * 1000; // waiting this long without an answer is worth a reminder

// projects: the panel's project states (events newest first). posts: { [slug]: posts[] }.
function build({ projects, pending, posts = {} }, now = Date.now(), span = DAY_MS) {
  const from = now - span;
  const recent = (at) => { const n = Date.parse(at); return Number.isFinite(n) && n > from && n <= now; };
  const rows = [];
  const hours = new Array(24).fill(0); // missions that ended, per hour, oldest first
  for (const p of projects) for (const e of p.events || []) if (e.type === 'mission.ended' && recent(e.at)) hours[Math.min(23, Math.floor((Date.parse(e.at) - from) / (span / 24)))] += 1;
  for (const p of projects) {
    const ev = (p.events || []).filter((e) => recent(e.at));
    const ended = ev.filter((e) => e.type === 'mission.ended');
    const own = posts[p.slug] || [];
    const row = {
      slug: p.slug, name: p.name, state: p.state, progress: p.progress,
      finished: ended.filter((e) => e.status === 'done').length, stopped: ended.filter((e) => e.status !== 'done').length,
      checks: ev.filter((e) => e.type === 'verify.failed').length, asked: ev.filter((e) => e.type === 'inbox.added').length,
      drafted: own.filter((x) => recent(x.created_at)).length, posted: own.filter((x) => x.status === 'posted' && x.result && recent(x.result.at)).length,
      waiting: pending.filter((x) => x.slug === p.slug && x.kind !== 'goal').length,
    };
    if (row.finished || row.stopped || row.checks || row.asked || row.drafted || row.posted || row.waiting) rows.push(row);
  }
  const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
  return {
    since: new Date(from).toISOString(), projects: rows, hours,
    totals: { finished: sum('finished'), stopped: sum('stopped'), checks: sum('checks'), drafted: sum('drafted'), posted: sum('posted'),
      waiting: pending.filter((x) => x.kind !== 'goal').length, late: pending.filter((x) => x.late).length },
  };
}

// Stamps each waiting item with when it first appeared. `known` is { id: ms }; items that are
// gone are forgotten. Pure: returns the stamped list and the new map.
function stamp(pending, known = {}, now = Date.now()) {
  const next = {};
  const list = pending.map((x) => {
    const since = Number(known[x.id]) || now;
    next[x.id] = since;
    return { ...x, since: new Date(since).toISOString(), late: x.kind !== 'goal' && now - since >= LATE_MS };
  });
  return { list, known: next };
}

const loadKnown = () => store.readJson('waiting.json', {});
function saveKnown(next, prev) {
  const a = Object.keys(next);
  if (a.length === Object.keys(prev).length && a.every((k) => prev[k] === next[k])) return;
  store.writeJson('waiting.json', next);
}

module.exports = { DAY_MS, LATE_MS, build, stamp, loadKnown, saveKnown };
