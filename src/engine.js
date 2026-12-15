'use strict';
// Runs one agent turn in Claude Code or Codex without a window and translates both event
// streams into one format:
//   { type: 'session', id } | { type: 'delta', text } | { type: 'message', text }
//   { type: 'tool', name } | { type: 'tokens', total, context } | { type: 'notice', text }
// and, at the end, { answer, session, error, stopped, files, commands, usage, live }.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const store = require('./store');
const guard = require('./guard');
const router = require('./router');

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const CODEX_OFF = ['hooks', 'plugins', 'apps', 'computer_use', 'browser_use', 'in_app_browser'];
const toml = (value) => JSON.stringify(value); // JSON strings and arrays are valid TOML too
const MCP_DIR = path.join(__dirname, '..', 'mcp');

const claudeExe = () => process.env.CLAUDE_EXE || 'claude';
const codexExe = () => process.env.CODEX_EXE || 'codex';
// Inside the app process.execPath is Electron; ELECTRON_RUN_AS_NODE makes it behave as Node for
// the MCP servers, so they do not open app windows of their own.
const nodeEnv = () => ({ MEMOKULY_CORE_HOME: store.home(), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) });
const mcpEntry = (script, args) => ({ command: process.execPath, args: [script, ...args], env: nodeEnv() });

// Writes the per-run config files Claude Code reads: system prompt, MCP servers and settings.
// With runDir (a mission inside a project) they live in the agent's own run folder and are removed
// with it; without one they fall back to <home>/run-config.
function writeClaudeConfig({ key, agent, system, guardPipe, runDir }) {
  const dir = runDir || path.join(store.home(), 'run-config');
  fs.mkdirSync(dir, { recursive: true });
  const name = String(key).replace(/[^a-z0-9-]/gi, '_');
  const files = {
    system: path.join(dir, `system-${name}.md`),
    mcp: path.join(dir, `mcp-${name}.json`),
    settings: path.join(dir, agent.fullAccess ? 'settings-full.json' : 'settings.json'),
  };
  fs.writeFileSync(files.system, system, 'utf8');
  fs.writeFileSync(files.mcp, JSON.stringify({ mcpServers: {
    orchestrator: mcpEntry(path.join(MCP_DIR, 'server.js'), ['--agent', agent.id, '--key', key]),
    guard: mcpEntry(path.join(MCP_DIR, 'guard.js'), [guardPipe || '', key]),
  } }), 'utf8');
  // User hooks never run inside agents. Without full access, heavy commands go to the guard.
  fs.writeFileSync(files.settings, JSON.stringify({ disableAllHooks: true, permissions: guard.permissionsFor(agent.fullAccess) }), 'utf8');
  return files;
}

function claudeCommand(opts) {
  const { agent, key, system, session, prompt, effort, model } = opts;
  const addDirs = opts.addDirs || [];
  const files = writeClaudeConfig(opts);
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--input-format', 'stream-json',
    ...router.modelArgs(model), ...(effort ? ['--effort', effort] : []),
    ...(agent.fullAccess
      ? ['--permission-mode', 'bypassPermissions', '--allowedTools', 'mcp__orchestrator', 'mcp__guard']
      : ['--permission-mode', 'auto', '--permission-prompt-tool', 'mcp__guard__approve', '--allowedTools', 'mcp__orchestrator', 'mcp__guard']),
    ...(addDirs.length ? ['--add-dir', ...addDirs] : []),
    '--strict-mcp-config', '--mcp-config', files.mcp, '--settings', files.settings, '--append-system-prompt-file', files.system,
    ...(session ? ['--resume', session] : [])];
  const content = [{ type: 'text', text: prompt }];
  return { exe: claudeExe(), args, stdin: `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n` };
}

// Codex without the user's own config (plugins, hooks). Without full access it runs in the
// workspace-write sandbox: it only writes inside the agent folders and has no network.
function codexCommand(opts) {
  const { agent, key, system, session, cwd, prompt, effort, model } = opts;
  const args = ['exec', '--json', '--skip-git-repo-check', '--ignore-user-config', ...CODEX_OFF.flatMap((f) => ['--disable', f]),
    '-c', 'approval_policy="never"', '-s', agent.fullAccess ? 'danger-full-access' : 'workspace-write', '-C', cwd,
    ...(opts.addDirs || []).flatMap((d) => ['--add-dir', d]),
    '-c', `mcp_servers.orchestrator.command=${toml(process.execPath)}`,
    '-c', `mcp_servers.orchestrator.args=${toml([path.join(MCP_DIR, 'server.js'), '--agent', agent.id, '--key', key])}`,
    '-c', `mcp_servers.orchestrator.env={${Object.entries(nodeEnv()).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`,
    '-c', 'mcp_servers.orchestrator.default_tools_approval_mode="approve"',
    ...(model && model !== 'default' ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort=${toml(effort)}`] : []),
    '-c', `developer_instructions=${toml(system)}`];
  if (session) args.push('resume', session, '-');
  else args.push('-');
  return fitCommandLine(codexExe(), args, system, prompt);
}

// Windows caps the command line at 32,767 characters. A large system prompt in
// developer_instructions can exceed it: then the system prompt goes through stdin instead.
const COMMAND_LINE_LIMIT = 30000;
function fitCommandLine(exe, args, system, prompt) {
  const quote = (a) => (a && !/[ \t"]/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
  const length = (list) => [exe, ...list].map(quote).join(' ').length;
  const i = args.findIndex((a) => a.startsWith('developer_instructions='));
  // A line break cannot travel through cmd.exe at all, so on Windows a prompt with one goes to stdin too.
  const fits = length(args) <= COMMAND_LINE_LIMIT && !(process.platform === 'win32' && /[\r\n]/.test(system));
  if (i < 1 || fits) return { exe, args, stdin: prompt };
  const rest = args.filter((_, k) => k !== i && k !== i - 1);
  return { exe, args: rest, stdin: `<system_instructions>\n${system}\n</system_instructions>\n\n${prompt}` };
}

// ---------- starting the process on Windows ----------
// "claude" and "codex" are usually npm shims (.cmd files), which only cmd.exe can run. Handing
// the arguments to a shell as they are breaks on the first path with a space and lets an
// argument be read as a command, so the program is resolved first: a real .exe is started
// directly, and a shim goes through cmd.exe with every argument quoted and escaped.
const WIN_META = /([()\][%!^"`<>&|;, *?])/g;

function resolveWindowsExe(exe) {
  if (/\.(exe|com|cmd|bat)$/i.test(exe)) return exe;
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const folders = /[\\/]/.test(exe) ? [''] : (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of folders) {
    for (const ext of exts) {
      const file = dir ? path.join(dir, exe + ext) : exe + ext;
      if (fs.existsSync(file)) return file;
    }
  }
  return exe;
}

// One argument as cmd.exe must see it so the program receives it unchanged. A batch file reads
// its line twice, hence the second round of escaping.
function windowsArg(arg, batch) {
  let s = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  s = `"${s}"`.replace(WIN_META, '^$1');
  return batch ? s.replace(WIN_META, '^$1') : s;
}

function start(exe, args, options) {
  if (process.platform !== 'win32') return spawn(exe, args, options);
  const file = resolveWindowsExe(exe);
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, options);
  const line = [file.replace(WIN_META, '^$1'), ...args.map((a) => windowsArg(a, true))].join(' ');
  return spawn(process.env.comspec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

function lineReader(stream, onLine) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (data) => {
    buffer += data;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) { try { onLine(JSON.parse(line)); } catch { /* not JSON: ignore */ } }
    }
  });
}

// Context size of one call: everything the model read (fresh, written to cache, read from cache).
const contextOf = (u) => (u ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) : null);
const newLive = () => ({ input: 0, out: 0, done_out: 0, calls: 0 });
// Live token total for the turn so far. The final total comes from the result event; a turn cut
// by the token cap or stopped never gets one, so this sum is what counts then.
const liveTotal = (state) => state.live.input + state.live.done_out + state.live.out;

function newState() {
  return { partial: '', answer: null, error: null, lastError: null, completed: false, session: null, files: new Set(), commands: 0, stderr: '', stopped: false, usage: null, context: null, live: newLive() };
}

function claudeEvent(state, e, emit) {
  if (e.session_id && !state.session) { state.session = e.session_id; emit({ type: 'session', id: e.session_id }); }
  if (e.type === 'result') {
    if (e.is_error || e.subtype !== 'success') state.error = String(e.result || (e.errors && e.errors.join(' ')) || e.subtype);
    else state.answer = e.result || state.partial;
    const u = e.usage;
    if (u) state.usage = { input: u.input_tokens || 0, cache_read: u.cache_read_input_tokens || 0, cache_write: u.cache_creation_input_tokens || 0, output: u.output_tokens || 0, calls: e.num_turns || null };
    return;
  }
  if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
    if (e.message.usage) state.context = contextOf(e.message.usage) || state.context;
    for (const block of e.message.content) {
      if (block.type !== 'tool_use' || !block.input) continue;
      const file = block.input.file_path || block.input.notebook_path;
      if (EDIT_TOOLS.includes(block.name) && file) state.files.add(file);
      if ((block.name === 'Bash' || block.name === 'PowerShell') && block.input.command) state.commands += 1;
    }
    return;
  }
  if (e.type !== 'stream_event' || !e.event) return;
  const ev = e.event;
  if (ev.type === 'message_start' && ev.message && ev.message.usage) {
    state.partial = '';
    state.context = contextOf(ev.message.usage) || state.context;
    // Every new call re-reads the whole context: the token cap is checked here, before the
    // model asks for the next tool.
    state.live.done_out += state.live.out;
    state.live.out = 0;
    state.live.input += contextOf(ev.message.usage) || 0;
    state.live.calls += 1;
    emit({ type: 'tokens', total: liveTotal(state), context: state.context });
  } else if (ev.type === 'message_start') {
    state.partial = '';
  }
  if (ev.type === 'message_delta' && ev.usage && typeof ev.usage.output_tokens === 'number') state.live.out = ev.usage.output_tokens;
  if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'tool_use') emit({ type: 'tool', name: ev.content_block.name });
  if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
    state.partial += ev.delta.text;
    emit({ type: 'delta', text: state.partial });
  }
}

function codexEvent(state, e, emit) {
  if (e.type === 'thread.started' && e.thread_id) { state.session = e.thread_id; emit({ type: 'session', id: e.thread_id }); return; }
  if (e.type === 'turn.failed') { state.error = (e.error && e.error.message) || 'Codex failed this turn.'; return; }
  if (e.type === 'error') { state.lastError = e.message || 'Codex error.'; return; }
  if (e.type === 'turn.completed') {
    state.completed = true;
    const u = e.usage;
    if (u) state.usage = { input: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)), cache_read: u.cached_input_tokens || 0, cache_write: 0, output: u.output_tokens || 0, calls: null };
    return;
  }
  const item = e.item;
  if (!item) return;
  if (e.type === 'item.started') {
    const names = { command_execution: 'Bash', file_change: 'Edit', web_search: 'WebSearch' };
    if (item.type === 'mcp_tool_call') emit({ type: 'tool', name: `mcp__${item.server}__${item.tool}` });
    else if (names[item.type]) emit({ type: 'tool', name: names[item.type] });
    return;
  }
  if (e.type !== 'item.completed') return;
  if (item.type === 'agent_message' && item.text) {
    state.answer = item.text;
    state.partial = item.text;
    emit({ type: 'message', text: item.text });
  } else if (item.type === 'file_change' && item.status !== 'failed') {
    for (const c of item.changes || []) if (c.path) state.files.add(c.path);
  } else if (item.type === 'command_execution') {
    state.commands += 1;
  }
}

function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  } else {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

function command(opts) {
  return opts.agent.engine === 'codex' ? codexCommand(opts) : claudeCommand(opts);
}

function runOnce(opts, emit) {
  const codex = opts.agent.engine === 'codex';
  const cmd = command(opts);
  const child = start(cmd.exe, cmd.args, { cwd: opts.cwd, windowsHide: true, env: { ...process.env, ...(opts.env || {}) } });
  const state = newState();
  const done = new Promise((resolve) => {
    lineReader(child.stdout, (e) => { try { (codex ? codexEvent : claudeEvent)(state, e, emit); } catch { /* bad event */ } });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { state.stderr = (state.stderr + d).slice(-20000); });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      let error = state.error;
      if (!error && !state.stopped && !state.answer) error = state.lastError || state.stderr.trim().split('\n').filter((l) => l.trim()).slice(-3).join(' ').slice(0, 400) || 'The agent did not answer.';
      if (codex && !state.completed && !state.stopped && !error) error = state.lastError || 'Codex stopped before finishing.';
      resolve({ answer: state.answer, partial: state.partial, session: state.session, error: state.stopped ? null : error, stopped: state.stopped, files: [...state.files], commands: state.commands, stderr: state.stderr, usage: state.usage, context: state.context, live: liveTotal(state) });
    };
    child.on('error', (err) => { state.error = err.message; finish(); });
    child.on('close', finish);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(cmd.stdin);
  return { done, stop: () => { state.stopped = true; kill(child); }, state };
}

// opts: { agent, key, cwd, system, prompt, session, addDirs, model, effort, guardPipe, runDir, env }
// A rate-limited model is marked exhausted and the same turn is retried once on the reserve model.
function run(opts, emit = () => {}) {
  let current = runOnce(opts, emit);
  let stopped = false;
  const done = current.done.then((result) => {
    const model = opts.model;
    if (opts.agent.engine === 'codex' || !model || model === 'default' || stopped || result.stopped || !router.usageLimited(result)) return result;
    const reserve = router.config().reserve;
    if (model === reserve) return result;
    router.markExhausted(model);
    emit({ type: 'notice', text: `${model} hit its usage limit: continuing on ${reserve}.` });
    current = runOnce({ ...opts, model: reserve }, emit);
    return current.done;
  });
  return { done, stop: () => { stopped = true; current.stop(); }, get state() { return current.state; } };
}

// The resumed session no longer exists (deleted, or from the other engine): retry without resuming.
const lostSession = (result) => /No conversation found|no rollout found|session not found|thread not found|Could not find/i.test(`${result.error || ''} ${result.stderr || ''}`);

module.exports = { start, resolveWindowsExe, windowsArg, run, command, claudeCommand, codexCommand, fitCommandLine, COMMAND_LINE_LIMIT, claudeEvent, codexEvent, newState, liveTotal, lineReader, lostSession, kill };
