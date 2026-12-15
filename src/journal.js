'use strict';
// Append-only journal: one JSON line per thing that happened in a project (a mission started,
// a verification failed, a task was merged, a person was asked). It is the record to read when
// asking "what did the agents do and why", and it never feeds back into decisions: the board
// is the state, the journal is the history.
const fs = require('fs');
const path = require('path');
const workspace = require('./workspace');

const MAX_BYTES = 5 * 1024 * 1024;
const file = (p) => path.join(workspace.root(p), 'events.jsonl');

function append(p, type, data = {}) {
  if (!p || !p.path) return null;
  const event = { at: new Date().toISOString(), type, ...data };
  try {
    const f = file(p);
    try { if (fs.statSync(f).size > MAX_BYTES) fs.renameSync(f, f.replace(/\.jsonl$/, '.1.jsonl')); } catch { /* no file yet */ }
    fs.appendFileSync(f, `${JSON.stringify(event)}\n`, 'utf8');
  } catch { /* the journal must never break the work */ }
  return event;
}

function read(p, { limit = 50, type = null } = {}) {
  let text = '';
  try { text = fs.readFileSync(file(p), 'utf8'); } catch { return []; }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { const e = JSON.parse(line); if (!type || e.type.startsWith(type)) events.push(e); } catch { /* a line cut by a crash */ }
  }
  return events.slice(-limit);
}

module.exports = { append, read, file };
