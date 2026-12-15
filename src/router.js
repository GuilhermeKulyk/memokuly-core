'use strict';
// Model router: decides which model and reasoning effort a run uses, and falls back to a
// reserve model while the preferred one is rate limited.
//
// Rules, in order:
//   1. An agent with an explicit model always gets that model.
//   2. Otherwise the task complexity picks the model from the routing table.
//   3. A task that already failed climbs one tier per failed attempt (boost): a cheap model
//      gets the first try, a stronger one gets the retry.
//   4. A model marked as exhausted (usage limit hit) is swapped for the reserve model until
//      its cooldown ends. Trying again costs nothing: a limited model answers immediately.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const DEFAULT_TABLE = { low: 'haiku', medium: 'sonnet', high: 'opus' };
const DEFAULT_RESERVE = 'sonnet';
const COOLDOWN_MS = 60 * 60 * 1000;
// Model ids end up as command line arguments, so only a safe character set is accepted.
const SAFE_ID = /^[A-Za-z0-9._:-]{1,60}$/;

const exhaustedFile = () => path.join(store.home(), 'exhausted-models.json');

function readExhausted() {
  try { return JSON.parse(fs.readFileSync(exhaustedFile(), 'utf8')) || {}; } catch { return {}; }
}

function isExhausted(model, now = Date.now()) {
  const until = readExhausted()[model];
  return !!until && now < Date.parse(until);
}

function markExhausted(model, ms = COOLDOWN_MS, now = Date.now()) {
  if (!SAFE_ID.test(String(model || ''))) return;
  const all = readExhausted();
  for (const [k, v] of Object.entries(all)) if (Date.parse(v) <= now) delete all[k];
  all[model] = new Date(now + ms).toISOString();
  store.ensure();
  store.writeAtomic(exhaustedFile(), JSON.stringify(all, null, 2));
}

function config() {
  const c = store.readJson('router.json', {});
  return {
    table: { ...DEFAULT_TABLE, ...(c.table || {}) },
    reserve: SAFE_ID.test(String(c.reserve || '')) ? c.reserve : DEFAULT_RESERVE,
    missionEffort: c.missionEffort || 'medium',
  };
}

// The model that actually runs: an exhausted model becomes the reserve.
function effective(model, cfg = config()) {
  if (!model || model === 'default') return model;
  return model !== cfg.reserve && isExhausted(model) ? cfg.reserve : model;
}

const TIERS = ['low', 'medium', 'high'];

function pick({ agent = {}, task = null, mode = 'mission', boost = 0 } = {}, cfg = config()) {
  let model = agent.model && agent.model !== 'default' ? agent.model : null;
  let reason = 'agent setting';
  if (!model && task) {
    const asked = task.complexity || 'medium';
    const tier = TIERS[Math.min(TIERS.length - 1, Math.max(0, TIERS.indexOf(asked)) + Math.max(0, Number(boost) || 0))];
    model = cfg.table[tier] || cfg.table.medium;
    reason = `task complexity: ${asked}${tier !== asked ? `, raised to ${tier} after ${boost} failed attempt(s)` : ''}`;
  }
  if (model && !SAFE_ID.test(model)) throw new Error(`Unsafe model id: ${model}`);
  const chosen = model || 'default';
  const runs = effective(chosen, cfg);
  // Missions run many rounds in a row: "default" effort becomes the configured mission effort so a
  // long mission does not drain the usage limit at the highest effort.
  const effort = agent.effort && agent.effort !== 'default' ? agent.effort : mode === 'mission' ? cfg.missionEffort : null;
  return { model: runs, requested: chosen, fallback: runs !== chosen, effort, reason: runs !== chosen ? `${chosen} is rate limited, using ${runs}` : reason };
}

// Claude Code arguments for the chosen model. The reserve also covers transient overload.
function modelArgs(model, cfg = config()) {
  if (!model || model === 'default') return [];
  const runs = effective(model, cfg);
  return ['--model', runs, ...(runs !== cfg.reserve ? ['--fallback-model', cfg.reserve] : [])];
}

// Usage limit or overload: not an agent error, just wait or switch models.
const usageLimited = (result) => /usage limit|limit reached|hit your [\w -]{0,20}limit|\blimit\b.{0,40}\bresets?\b|rate[ _-]?limit|too many requests|\b429\b|overloaded|quota/i
  .test(`${(result && result.error) || ''} ${(result && result.stderr) || ''}`.slice(-4000));

module.exports = { DEFAULT_TABLE, DEFAULT_RESERVE, COOLDOWN_MS, SAFE_ID, config, pick, effective, modelArgs, isExhausted, markExhausted, usageLimited };
