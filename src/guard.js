'use strict';
// Permission guard for agent runs.
//
// Heavy actions (deleting files, touching databases, deploying, pushing) never run silently:
// Claude Code asks the guard MCP server (mcp/guard.js) through --permission-prompt-tool, the
// server forwards the request over a local pipe to the host process, and the host decides
// (a UI prompt, a CLI prompt, or a policy). No answer within the timeout means "deny".
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ANSWER_MS = 10 * 60 * 1000;

const KINDS = [
  ['Delete files or history', ['rm', 'rmdir', 'del', 'erase', 'rd', 'unlink', 'shred', 'Remove-Item', 'ri', 'Clear-Content', 'git clean', 'git reset', 'git rm']],
  ['Database access', ['mysql', 'mariadb', 'psql', 'pg_restore', 'mongo', 'mongosh', 'mongorestore', 'redis-cli', 'sqlite3', 'sqlcmd', 'prisma', 'npx prisma', 'drizzle-kit', 'npx drizzle-kit', 'sequelize', 'knex', 'supabase']],
  ['Server or production', ['ssh', 'scp', 'sftp', 'rsync', 'git push', 'vercel', 'netlify', 'flyctl', 'fly', 'heroku', 'railway', 'wrangler', 'kubectl', 'helm', 'terraform', 'pm2', 'systemctl', 'aws', 'gcloud', 'az', 'doctl', 'docker rm', 'docker rmi', 'docker system', 'docker volume', 'docker compose', 'docker-compose']],
];
const HEAVY = 'Heavy action';

const rulesFor = (commands) => commands.flatMap((c) => [`Bash(${c}:*)`, `PowerShell(${c}:*)`]);
const ASK_RULES = KINDS.flatMap(([, commands]) => rulesFor(commands));

// "permissions" block for the Claude Code settings file. Without full access every heavy command
// goes to the prompt; with full access nothing is asked (the agent is trusted).
const permissionsFor = (fullAccess) => (fullAccess ? {} : { ask: ASK_RULES });

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Only what the shell would run counts: the body of a here-document and the inside of quoted
// strings are data, and a test file that mentions "rm" is not a deletion.
function bare(command) {
  return String(command || '')
    .replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' ')
    .replace(/'[^']*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

// The known command a request is about ("git push"), or null. A standing rule names one of these.
function commandOf(command) {
  const text = bare(command);
  for (const [label, commands] of KINDS) {
    for (const c of [...commands].sort((a, b) => b.length - a.length)) {
      if (new RegExp(`(?:^|[\\s;&|(])${escapeRe(c)}(?=\\s|$)`, 'i').test(text)) return { kind: label, command: c };
    }
  }
  return null;
}
const winPath = (f) => (process.platform === 'win32' ? String(f).replace(/^\/([a-zA-Z])\//, '$1:/') : String(f));
const normPath = (f) => { const r = path.resolve(f); return process.platform === 'win32' ? r.toLowerCase() : r; };
const within = (file, dir) => { const f = normPath(file); const d = normPath(dir); return f !== d && f.startsWith(d + path.sep); };

// Shell words of one command, with simple variables filled in. Returns null when the command
// uses something this reader does not follow (command substitution, globs, an unknown variable).
function words(segment, vars) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(segment); m; m = re.exec(segment)) {
    const literal = m[2] !== undefined;
    let w = literal ? m[2] : (m[1] !== undefined ? m[1] : m[3]);
    if (!literal) {
      if (/`|\$\(/.test(w)) return null;
      let unknown = false;
      w = w.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name) => { if (vars[name] === undefined) { unknown = true; return ''; } return vars[name]; });
      if (unknown) return null;
      if (m[3] !== undefined && /[*?\[\]~]/.test(w)) return null;
    }
    out.push(w);
  }
  return out;
}

// True when the command deletes something and every deletion is of a path strictly inside one
// of `dirs` (the agent's task folder and its own scratch folder), and nothing else in it is a
// known heavy command. Anything it cannot read for certain is false: the request is then
// handled as any other deletion.
function deletesOnlyInside(command, dirs, cwd) {
  const text = String(command || '').replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' ');
  const vars = {};
  let here = cwd;
  let deleted = false;
  const ok = (target) => {
    const abs = path.resolve(here, winPath(target));
    const home = dirs.find((d) => within(abs, d));
    // Inside its own folder, the git data and the orchestrator's folder are still not the agent's to delete.
    return !!home && !path.relative(path.resolve(home), abs).split(/[\\/]/).some((part) => part === '.git' || part === '.memokuly');
  };
  for (const raw of text.split(/&&|\|\||;|\n|\|/)) {
    const seg = raw.replace(/\d*>{1,2}\s*&?\S+/g, ' ').trim();
    if (!seg) continue;
    const set = /^([A-Za-z_]\w*)=(.*)$/.exec(seg);
    if (set && !/\s/.test(set[2].replace(/"[^"]*"|'[^']*'/g, ''))) {
      const v = words(set[2], vars);
      if (!v) return false;
      vars[set[1]] = v.join('');
      continue;
    }
    const w = words(seg, vars);
    if (!w) { if (commandOf(seg) || /(^|\s)(rm|rmdir)(\s|$)/.test(seg)) return false; continue; }
    if (w[0] === 'cd') { if (!w[1]) return false; here = path.resolve(here, winPath(w[1])); continue; }
    if (w[0] === 'rm' || w[0] === 'rmdir' || /^(remove-item|ri|del|erase|rd)$/i.test(w[0])) {
      // PowerShell lists its targets with commas.
      const targets = w.slice(1).filter((x) => !x.startsWith('-')).flatMap((x) => x.split(',')).filter(Boolean);
      if (!targets.length || !targets.every(ok)) return false;
      deleted = true;
      continue;
    }
    if (w[0] === 'git' && w.includes('rm') && commandOf(seg) && commandOf(seg).command === 'git rm') {
      let i = 1;
      let base = here;
      if (w[1] === '-C') { base = path.resolve(here, winPath(w[2] || '')); i = 3; }
      if (w[i] !== 'rm') return false;
      const targets = w.slice(i + 1).filter((x) => !x.startsWith('-'));
      const keep = here;
      here = base;
      const fine = targets.length > 0 && targets.every(ok);
      here = keep;
      if (!fine) return false;
      deleted = true;
      continue;
    }
    if (commandOf(seg)) return false;
  }
  return deleted;
}

// What may never become a rule: deleting is asked every time.
const NO_RULE = 'Delete files or history';

function kindOf(command) {
  const text = bare(command);
  for (const [label, commands] of KINDS) {
    for (const c of commands) {
      if (new RegExp(`(?:^|[\\s;&|(])${escapeRe(c)}(?=\\s|$)`, 'i').test(text)) return label;
    }
  }
  return HEAVY;
}

// ---------- free push ----------
// A push without force to a "work" branch (configurable; default: "test" and ticket branches like
// t12 or t12-short-name) is allowed without a prompt. What matters is the destination. Main,
// force pushes, deletes, --all, --tags and pushes without an explicit destination still ask.
const DEFAULT_FREE_BRANCHES = /^(?:test|t\d+(?:-[\w.-]+)?)$/;
const PUSH_FLAGS = new Set(['-u', '--set-upstream', '-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '--porcelain', '-n', '--dry-run', '--atomic']);

function isFreePushWords(words, branches = DEFAULT_FREE_BRANCHES) {
  let i = 1;
  if (words[0] !== 'git') return false;
  if (words[i] === '-C') i += 2;
  if (words[i] !== 'push') return false;
  const targets = [];
  for (const w of words.slice(i + 1)) {
    if (!w.startsWith('-')) targets.push(w);
    else if (!PUSH_FLAGS.has(w)) return false;
  }
  const [remote, ...refs] = targets;
  if (!refs.length || !/^\w[\w.-]*$/.test(remote) || /^(live|prod)/i.test(remote)) return false;
  return refs.every((r) => {
    const m = /^(?:([A-Za-z0-9][\w./~^-]*):)?(?:refs\/heads\/)?([\w./-]+)$/.exec(r);
    return !!m && branches.test(m[2]);
  });
}

// A single plain command: no quotes, variables, redirection or chaining.
function isFreePush(command, branches) {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (!text || /[;&|<>`$()\n\r{}\\"'*?[\]!]/.test(text)) return false;
  return isFreePushWords(text.split(/\s+/), branches);
}

// ---------- pipe ----------

function newPipePath() {
  const id = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\memokuly-core-guard-${id}` : path.join(os.tmpdir(), `memokuly-core-guard-${id}.sock`);
}

// Client side, used by mcp/guard.js. No host, error or silence: denied.
function askPipe(pipe, request, timeoutMs = ANSWER_MS + 60 * 1000) {
  return new Promise((resolve) => {
    if (!pipe) { resolve(false); return; }
    let buffer = '';
    let settled = false;
    let socket = null;
    const settle = (allow) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket) socket.destroy();
      resolve(allow);
    };
    const timer = setTimeout(() => settle(false), timeoutMs);
    socket = net.connect(pipe, () => socket.write(`${JSON.stringify(request)}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (data) => {
      buffer += data;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { settle(JSON.parse(buffer.slice(0, end)).allow === true); } catch { settle(false); }
    });
    socket.on('error', () => settle(false));
    socket.on('close', () => settle(false));
  });
}

// Host side. onAsk({ id, key, kind, command, description }) is called for every request that is
// not settled by policy; answer it with guard.answer(id, true|false).
// policy(request) may return true or false to settle a request without asking (an unattended
// run denies everything; a write outside the agent's folders is always denied); anything else
// means "ask". onDecision is told about every request the policy settled.
function createGuard({ onAsk = () => {}, onCancel = () => {}, policy = () => undefined, onDecision = () => {}, answerMs = ANSWER_MS, freeBranches = DEFAULT_FREE_BRANCHES, pipe = newPipePath() } = {}) {
  let server = null;
  let nextId = 1;
  const open = new Map();

  function handle(socket, request) {
    const input = request.input || {};
    if (isFreePush(input.command, freeBranches)) { socket.end(`${JSON.stringify({ allow: true })}\n`); return; }
    const command = typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2);
    const ask = { key: request.key, tool: request.tool, kind: kindOf(command), command, input, description: input.description || '' };
    let verdict;
    try { verdict = policy(ask); } catch { verdict = false; }
    if (verdict === true || verdict === false) {
      socket.end(`${JSON.stringify({ allow: verdict })}\n`);
      try { onDecision({ ...ask, allow: verdict }); } catch { /* reporting only */ }
      return;
    }
    const id = nextId++;
    const finish = (allow) => {
      if (!open.has(id)) return;
      open.delete(id);
      clearTimeout(timer);
      if (!socket.destroyed) socket.end(`${JSON.stringify({ allow })}\n`);
    };
    const timer = setTimeout(() => { finish(false); onCancel(id); }, answerMs);
    open.set(id, finish);
    socket.on('close', () => { if (open.has(id)) { finish(false); onCancel(id); } });
    onAsk({ id, ...ask });
  }

  return {
    pipe,
    start() {
      return new Promise((resolve, reject) => {
        server = net.createServer((socket) => {
          let buffer = '';
          let asked = false;
          socket.setEncoding('utf8');
          socket.on('error', () => {});
          socket.on('data', (data) => {
            buffer += data;
            const end = buffer.indexOf('\n');
            if (asked || end < 0) return;
            asked = true;
            try { handle(socket, JSON.parse(buffer.slice(0, end))); } catch { socket.destroy(); }
          });
        });
        server.once('error', reject);
        server.listen(pipe, () => resolve(pipe));
      });
    },
    answer(id, allow) { const f = open.get(id); if (f) f(allow === true); },
    isOpen: (id) => open.has(id),
    stop() {
      for (const f of [...open.values()]) f(false);
      return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
    },
  };
}

module.exports = { deletesOnlyInside, bare, commandOf, NO_RULE, ANSWER_MS, KINDS, HEAVY, ASK_RULES, DEFAULT_FREE_BRANCHES, permissionsFor, kindOf, isFreePush, isFreePushWords, newPipePath, askPipe, createGuard };
