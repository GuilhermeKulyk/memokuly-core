'use strict';
// How much of the Claude plan is used, read from Claude Code's own /usage (it spends no
// tokens): the current session window, the week, and when each renews.
const store = require('./store');
const engine = require('./engine');

const MIN_INTERVAL_MS = 60 * 1000;
const TIMEOUT_MS = 40 * 1000;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
let cache = null;
let inFlight = null;
let lastError = null;

// "Dec 18, 2pm", "Dec 18 at 2:30pm", "2pm" (today or tomorrow).
function parseReset(text, now = new Date()) {
  const s = String(text).trim().replace(/\s+at\s+/i, ' ').replace(/\s*\(.*$/, '');
  const m = /^(?:([A-Za-z]{3})[a-z]* (\d{1,2}),? )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(s);
  if (!m) return null;
  let hour = Number(m[3]) % 12;
  if (m[5].toLowerCase() === 'pm') hour += 12;
  if (!m[1]) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, Number(m[4] || 0));
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  const month = MONTHS.indexOf(m[1].toLowerCase());
  if (month < 0) return null;
  const date = new Date(now.getFullYear(), month, Number(m[2]), hour, Number(m[4] || 0));
  if (date.getTime() < now.getTime() - 180 * 86400000) date.setFullYear(date.getFullYear() + 1);
  return date.toISOString();
}

function readLine(text, pattern, now) {
  const m = pattern.exec(text);
  if (!m) return null;
  return { percent: Number(m[1]), resets_at: m[2] ? parseReset(m[2], now) : null, resets_text: m[2] ? m[2].trim() : '' };
}

function parseUsage(text, now = new Date()) {
  const tail = '\\s*(\\d+)%\\s*used(?:[^\\n]*?resets\\s+([^(\\n]+))?';
  let session = readLine(text, new RegExp(`Current session:${tail}`, 'i'), now);
  const week = readLine(text, new RegExp(`Current week \\(all models\\):${tail}`, 'i'), now) || readLine(text, new RegExp(`Current week[^:\\n]*:${tail}`, 'i'), now);
  // With no open window /usage leaves the session line out: that is 0%.
  if (!session && week) session = { percent: 0, resets_at: null, resets_text: '' };
  // The plan also counts some models on their own ("Current week (Opus): 71% used").
  const models = [...String(text).matchAll(/Current week \(([^)]+)\):\s*(\d+)%\s*used/gi)].filter((m) => !/all models/i.test(m[1])).map((m) => ({ name: m[1].trim(), percent: Number(m[2]) }));
  return { session, week, models, subscription: /using your subscription/i.test(text) };
}

function ask() {
  return new Promise((resolve, reject) => {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--permission-mode', 'dontAsk', '--settings', '{"disableAllHooks":true}'];
    let child;
    try { child = engine.start(process.env.CLAUDE_EXE || 'claude', args, { cwd: store.ensure(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
    let out = '';
    let err = '';
    const timer = setTimeout(() => { engine.kill(child); reject(new Error('Claude Code took too long to answer.')); }, TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(String(JSON.parse(out).result)); } catch { reject(new Error(err.trim().slice(0, 200) || 'Unexpected answer from Claude Code.')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end('/usage');
  });
}

// Reads at most once a minute; callers in between get the last reading.
async function fetchUsage({ run = ask } = {}) {
  if (cache && Date.now() - cache.at < MIN_INTERVAL_MS) return cache.value;
  if (!inFlight) {
    inFlight = run().then((text) => {
      const parsed = parseUsage(text);
      if (!parsed.session && !parsed.week) throw new Error(text.trim().slice(0, 160) || 'Usage is not available.');
      cache = { at: Date.now(), value: { ...parsed, updated_at: new Date().toISOString() } };
      lastError = null;
      return cache.value;
    }).catch((e) => { lastError = e.message; cache = cache || null; throw e; }).finally(() => { inFlight = null; });
  }
  return inFlight;
}

// For the screen: the last reading at once, and a new one requested in the background when it is old.
let failedAt = 0;
function peek() {
  if (process.env.MEMOKULY_CORE_USAGE === 'off') return { session: null, week: null, models: [], subscription: null, updated_at: null, loading: false, error: null, off: true };
  const old = !cache || Date.now() - cache.at > 5 * 60 * 1000;
  if (old && !inFlight && Date.now() - failedAt > 5 * 60 * 1000) fetchUsage().catch(() => { failedAt = Date.now(); });
  return { ...(cache ? cache.value : { session: null, week: null, models: [], subscription: null, updated_at: null }), loading: !!inFlight, error: cache ? null : lastError };
}

module.exports = { fetchUsage, parseUsage, parseReset, peek, _reset: () => { cache = null; inFlight = null; lastError = null; failedAt = 0; } };
