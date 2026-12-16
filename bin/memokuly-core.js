#!/usr/bin/env node
'use strict';
// Command line for the orchestrator.
const readline = require('readline');
const store = require('../src/store');
const missions = require('../src/missions');
const orchestrator = require('../src/orchestrator');
const workspace = require('../src/workspace');
const journal = require('../src/journal');
const { createGuard } = require('../src/guard');

const USAGE = `Usage:
  memokuly-core app                               opens the desktop app
  memokuly-core ui [--port 4477] [--no-open]      the same panel in a browser tab
  memokuly-core shortcut [--dir folder]           puts a "Memokuly" shortcut on the desktop (Windows)

  Set up
    memokuly-core init <name> [folder] [--prefix ABC] [--goal text] [--verify cmd] [--setup cmd]
    memokuly-core set <project> <key> <value>     goal, verify, setup, or a config key:
                                                  concurrency, rounds, review (agent|human|none), deliver (branch|merge),
                                                  tokenBudget, maxAttempts, maxReturns, maxPlanCycles, notify
    memokuly-core add-agent <id> [--name N] [--engine claude|codex] [--model M] [--roles dev,planner,reviewer] [--parallel n] [--instructions file] [--full-access] [--disable]
    memokuly-core add-task <project> <title> [--body text] [--complexity low|medium|high] [--after T1,T2]
                                             [--accept "criterion; criterion"] [--verify cmd] [--priority n] [--role dev]
  Run
    memokuly-core plan <project> [goal]           the planner breaks the goal into tasks, then stops
    memokuly-core up <project> [--goal text] [--watch] [--unattended] [--concurrency n] [--rounds n] [--budget tokens] [--verbose]
                                                  plan, build, verify, review and merge until done or until a person is needed
    memokuly-core stop <project>                  asks a running orchestrator to stop
    memokuly-core run <project> <task> [--agent dev] [--rounds 8] [--goal text]      one agent on one task, nothing else
  Follow
    memokuly-core status [project]
    memokuly-core list [project]
    memokuly-core inbox [project]                 what waits for you
    memokuly-core answer <project> <task> <text>  answer a question or an escalation; the task is released
    memokuly-core decide <project> <text>         a decision every agent of the project reads from now on
    memokuly-core resume <project>                clear a project-level stop (budget, planning, final verification)
    memokuly-core approve <project> <task> --agent <id> --result text
    memokuly-core return <project> <task> --agent <id> --reason text
    memokuly-core log <project> [--limit 40] [--type prefix]
    memokuly-core gc <project>                    remove leftover run folders, scratch folders and merged worktrees`;

function parse(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else { flags[key] = next; i++; }
  }
  return { pos, flags };
}

const text = (v) => (typeof v === 'string' ? v : '');
const csv = (v) => text(v).split(',').map((s) => s.trim()).filter(Boolean);

function list(ref) {
  const projects = ref ? [store.requireProject(ref)] : store.listProjects();
  if (!projects.length) return console.log('No projects yet. Start with init.');
  for (const p of projects) {
    console.log(`${p.name} (${p.slug}) ${store.progress(p)}% - ${p.path || 'no folder'}`);
    for (const t of p.tasks) {
      const after = (t.depends_on || []).length ? ` (after ${t.depends_on.map((id) => store.ticketId(p, { id })).join(', ')})` : '';
      console.log(`  ${store.ticketId(p, t)} [${t.status}${t.needs ? `, needs you: ${t.needs.kind}` : ''}]${t.owner ? ` @${t.owner}` : ''} ${t.title}${after}`);
    }
  }
}

function printInbox(items, slug) {
  if (!items.length) return console.log('Nothing waits for you.');
  for (const i of items) {
    console.log(`- ${i.scope === 'project' ? `project ${slug}` : i.task} [${i.kind}] ${i.title ? `${i.title}\n    ` : ''}${String(i.text).replace(/\n/g, '\n    ')}`);
    if (i.scope === 'project') console.log(`    -> memokuly-core resume ${slug}`);
    else if (i.kind === 'review') console.log(`    -> memokuly-core approve ${slug} ${i.task} --agent user --result "..."   or   return ... --reason "..."`);
    else console.log(`    -> memokuly-core answer ${slug} ${i.task} "..."`);
  }
}

function status(ref) {
  const projects = ref ? [store.requireProject(ref)] : store.listProjects();
  if (!projects.length) return console.log('No projects yet. Start with init.');
  for (const p of projects) {
    const s = orchestrator.status(p.slug);
    console.log(`${s.name} (${s.project}) ${s.progress}% ${s.state}${s.orchestrator ? `, orchestrator running (pid ${s.orchestrator})` : ''}`);
    if (s.goal) console.log(`  goal: ${s.goal.split('\n')[0].slice(0, 120)}`);
    console.log(`  ${store.TASK_STATUS.map((k) => `${k} ${s.tasks[k]}`).join(' | ')}   tokens ${s.tokens.toLocaleString('en-US')} (${(s.fresh || 0).toLocaleString('en-US')} new, the rest is cache read again)${s.budget ? ` of ${Number(s.budget).toLocaleString('en-US')}` : ''}`);
    for (const m of s.running) console.log(`  running: ${m.kind} by ${m.agent}${m.task ? ` on ${m.task}` : ''}, round ${m.rounds + 1} (${m.mission})`);
    if (s.inbox.length) { console.log(`  waiting for you (${s.inbox.length}):`); printInbox(s.inbox, s.project); }
  }
}

// Asks the terminal user before every heavy action the agent wants to run.
function terminalGuard(options = {}) {
  const queue = [];
  let busy = false;
  let guard = null;
  const next = () => {
    if (busy || !queue.length) return;
    busy = true;
    const req = queue.shift();
    if (!guard.isOpen(req.id)) { busy = false; next(); return; }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\n[${req.kind}] The agent wants to run:\n  ${req.command}\nAllow? [y/N] `, (a) => {
      rl.close();
      guard.answer(req.id, /^y(es)?$/i.test(a.trim()));
      busy = false;
      next();
    });
  };
  guard = createGuard({ ...options, onAsk: (req) => { queue.push(req); next(); } });
  return guard;
}

async function run(project, task, flags) {
  const m = missions.enqueue({ agent: text(flags.agent) || 'dev', project, task, goal: text(flags.goal), maxRounds: flags.rounds });
  const guard = terminalGuard();
  await guard.start();
  console.log(`Mission ${m.id}: ${m.agent} on ${m.project}${m.task ? ` / ${m.task}` : ''}, up to ${m.max_rounds} rounds.`);
  const emit = (ev) => {
    if (ev.type === 'round') console.log(`\n-- round ${ev.n} (${ev.model}: ${ev.reason})`);
    else if (ev.type === 'notice') console.log(`! ${ev.text}`);
    else if (ev.type === 'progress' && ev.event.type === 'tool') process.stdout.write(`  > ${ev.event.name}\n`);
    else if (ev.type === 'round_end') console.log(`   ${ev.round.status || 'no report'}: ${ev.round.done || ev.round.error || ''}`);
  };
  try {
    const end = await missions.execute(m.id, { emit, guardPipe: guard.pipe });
    console.log(`\nMission ${end.id} finished: ${end.status}${end.error ? ` (${end.error})` : ''}${end.question ? `\nQuestion: ${end.question}` : ''}`);
  } finally {
    await guard.stop();
  }
}

// One line per event, with the mission's agent and task in front of what its rounds say.
function printer(verbose) {
  const labels = new Map();
  const clock = () => new Date().toTimeString().slice(0, 8);
  const quiet = new Set(['mission.started', 'orchestrator.started', 'orchestrator.stopped', 'verify.passed', 'verify.failed']);
  return (ev) => {
    if (ev.type === 'mission.dispatched') labels.set(ev.mission, `${ev.agent}${ev.task ? `/${ev.task}` : ''} ${ev.kind}`);
    const who = ev.mission ? `[${labels.get(ev.mission) || ev.mission}]` : '';
    if (ev.type === 'round') console.log(`${clock()} ${who} round ${ev.n} on ${ev.model}`);
    else if (ev.type === 'round_end') console.log(`${clock()} ${who} ${ev.round.status || 'no report'}: ${ev.round.done || ev.round.error || ''}`);
    else if (ev.type === 'notice') console.log(`${clock()} ${who} ${ev.text}`);
    else if (ev.type === 'verify') console.log(`${clock()} ${who} verification ${ev.ok ? 'passed' : `FAILED (exit ${ev.code})`}: ${ev.command}`);
    else if (ev.type === 'progress') { if (verbose && ev.event.type === 'tool') console.log(`${clock()} ${who}   > ${ev.event.name}`); } else if (!quiet.has(ev.type)) {
      const { type, mission, ...rest } = ev;
      console.log(`${clock()} ${type} ${Object.entries(rest).filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ').slice(0, 300)}`);
    }
  };
}

function setGoal(slug, goal) {
  if (goal) orchestrator.configure(slug, 'goal', goal);
}

async function up(ref, flags, planOnly = false) {
  const p = store.requireProject(ref);
  setGoal(p.slug, text(flags.goal));
  const unattended = flags.unattended === true || !process.stdin.isTTY;
  const guard = terminalGuard({
    policy: orchestrator.guardPolicy({ unattended }),
    onDecision: (d) => { if (!d.allow) console.log(`! denied (${d.kind}): ${String(d.command).split('\n')[0].slice(0, 160)}`); },
  });
  await guard.start();
  const over = {};
  if (flags.concurrency) over.concurrency = Number(flags.concurrency);
  if (flags.rounds) over.rounds = Number(flags.rounds);
  if (flags.budget) over.tokenBudget = Number(flags.budget);
  let handle;
  try {
    handle = orchestrator.run(p.slug, { emit: printer(flags.verbose === true), guardPipe: guard.pipe, watch: flags.watch === true, planOnly, config: over });
    console.log(`Orchestrating ${p.slug}${unattended ? ' (unattended: heavy actions are denied)' : ''}. Ctrl+C stops it; the work resumes with the next "up".`);
    let asked = false;
    process.on('SIGINT', () => { if (asked) process.exit(130); asked = true; console.log('\nStopping the agents...'); handle.stop(); });
    const end = await handle.done;
    console.log(`\n${p.slug}: ${end.status}. ${store.progress(end.project)}% of ${end.project.tasks.length} tasks done, ${end.tokens.toLocaleString('en-US')} tokens.`);
    if (planOnly) list(p.slug);
    if (end.status === 'done' && workspace.gitMode(end.project)) console.log(`The finished work is on the branch ${workspace.integrationBranch(end.project)}.`);
    if (end.inbox.length) { console.log('Waiting for you:'); printInbox(end.inbox, p.slug); }
    if (end.status === 'waiting') process.exitCode = 2;
  } finally {
    await guard.stop();
  }
}

function set(ref, key, value) {
  const p = store.requireProject(ref);
  if (value === undefined) throw new Error('A value is required.');
  orchestrator.configure(p.slug, key, value);
  console.log(`${p.slug}: ${key} set.`);
}

// --instructions <file>: a skill or prompt file whose text the chat agent follows.
function instructionsOf(flags) {
  if (!text(flags.instructions)) return {};
  const file = require('path').resolve(flags.instructions);
  if (!require('fs').existsSync(file)) throw new Error(`File not found: ${file}`);
  return { instructions: file };
}

// The app runs on Electron, an optional dependency: the framework works without it.
function electronPath() {
  try { return require('electron'); } catch { throw new Error('The app window needs Electron. In the memokuly-core folder run: npm install electron\nWithout it, "memokuly-core ui" shows the same page in a browser tab.'); }
}

// A desktop shortcut that starts the app window. Windows only: other systems have their own launchers.
function shortcut(dir) {
  if (process.platform !== 'win32') throw new Error('Shortcuts are created on Windows only. Elsewhere, run: memokuly-core app');
  const { execFileSync } = require('child_process');
  const path = require('path');
  const folder = dir ? path.resolve(dir) : execFileSync('powershell', ['-NoProfile', '-Command', '[Environment]::GetFolderPath("Desktop")'], { encoding: 'utf8' }).trim();
  const link = path.join(folder, 'Memokuly.lnk');
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  // The shortcut starts the app itself, so no console window appears.
  const appMain = path.resolve(__dirname, '..', 'app', 'main.js');
  const script = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${q(link)});$s.TargetPath=${q(electronPath())};$s.Arguments=${q(`"${appMain}"`)};$s.WorkingDirectory=${q(path.dirname(appMain))};$s.Description='Memokuly';$s.Save()`;
  execFileSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore' });
  return link;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parse(rest);
  switch (cmd) {
    case 'init':
    case 'add-project': {
      const p = store.addProject({ name: pos[0], path: pos[1] || process.cwd(), prefix: text(flags.prefix) || null, goal: text(flags.goal), verify: text(flags.verify) || null, setup: text(flags.setup) || null });
      return console.log(`Project ${p.slug} added at ${p.path}${workspace.gitMode(p) ? ' (git: each task gets its own worktree)' : ' (not a git repository with a commit: agents work one at a time in the folder)'}.`);
    }
    case 'decide': return console.log(`Decision recorded for ${pos[0]}: ${orchestrator.addDecision(pos[0], pos.slice(1).join(' '))}`);
    case 'set': return set(pos[0], pos[1], pos.slice(2).join(' ') || undefined);
    case 'add-task': {
      const p = store.requireProject(pos[0]);
      const t = store.addTask(p.slug, {
        title: pos.slice(1).join(' '), body: text(flags.body), complexity: text(flags.complexity) || 'medium', depends_on: csv(flags.after),
        acceptance: text(flags.accept).split(';'), verify: text(flags.verify) || null, priority: Number(flags.priority) || 0, role: text(flags.role) || 'dev', created_by: 'user',
      });
      return console.log(`Task ${store.ticketId(p, t)} added.`);
    }
    case 'list': return list(pos[0]);
    case 'status': return status(pos[0]);
    case 'add-agent': {
      const a = store.saveAgent({
        id: pos[0], ...(text(flags.name) ? { name: flags.name } : {}), ...(text(flags.engine) ? { engine: flags.engine } : {}), ...(text(flags.model) ? { model: flags.model } : {}),
        ...(csv(flags.roles).length ? { roles: csv(flags.roles) } : {}), ...(Number(flags.parallel) > 0 ? { parallel: Number(flags.parallel) } : {}), ...instructionsOf(flags), ...(flags['full-access'] === true ? { fullAccess: true } : {}), disabled: flags.disable === true,
      });
      return console.log(`Agent ${a.id} saved (${a.engine}, model ${a.model}, roles ${store.rolesOf(a).join(', ')}${a.disabled ? ', disabled' : ''}).`);
    }
    case 'approve':
    case 'return': {
      const tools = require('../src/tools');
      if (!flags.agent || flags.agent === true) throw new Error('--agent <id> is required: the reviewer.');
      const ctx = { agent: flags.agent, key: '' };
      if (cmd === 'approve') return console.log(tools.approveTask(ctx, { project: pos[0], task: pos[1], result: flags.result }));
      return console.log(tools.returnTask(ctx, { project: pos[0], task: pos[1], reason: flags.reason }));
    }
    case 'inbox': {
      const projects = pos[0] ? [store.requireProject(pos[0])] : store.listProjects();
      for (const p of projects) { console.log(`${p.name} (${p.slug})`); printInbox(orchestrator.inbox(p), p.slug); }
      return undefined;
    }
    case 'answer': return console.log(orchestrator.answer(pos[0], pos[1], pos.slice(2).join(' ')));
    case 'resume': return console.log(orchestrator.resume(pos[0]));
    case 'plan': { setGoal(store.requireProject(pos[0]).slug, pos.slice(1).join(' ')); return up(pos[0], flags, true); }
    case 'up': return up(pos[0], flags);
    case 'stop': {
      const p = store.requireProject(pos[0]);
      if (!workspace.orchestratorPid(p)) return console.log(`No orchestrator is running for ${p.slug}.`);
      workspace.requestStop(p);
      return console.log(`Asked the orchestrator of ${p.slug} to stop.`);
    }
    case 'log': {
      const events = journal.read(store.requireProject(pos[0]), { limit: Number(flags.limit) || 40, type: text(flags.type) || null });
      for (const { at, type, ...data } of events) console.log(`${at.slice(0, 19).replace('T', ' ')} ${type} ${JSON.stringify(data)}`);
      return undefined;
    }
    case 'gc': {
      const p = store.requireProject(pos[0]);
      if (workspace.orchestratorPid(p)) throw new Error(`Stop the orchestrator of ${p.slug} first.`);
      const open = missions.list().filter((m) => m.project === p.slug && missions.OPEN.includes(m.status) && !missions.isStale(m)).map((m) => m.id);
      const removed = workspace.gc(p, open);
      return console.log(removed.length ? `Removed:\n${removed.map((r) => `  ${r}`).join('\n')}` : 'Nothing to remove.');
    }
    case 'run': return run(pos[0], pos[1], flags);
    case 'shortcut': return console.log(`Shortcut created: ${shortcut(text(flags.dir) || null)}`);
    case 'app': {
      // A window of its own, detached from this terminal. No server: the page talks to the core inside the app.
      const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
      require('child_process').spawn(electronPath(), [require('path').resolve(__dirname, '..', 'app', 'main.js')], { detached: true, stdio: 'ignore', env }).unref();
      return console.log('Memokuly is opening in its own window. Closing it stops the agents it started; the work resumes next time.');
    }
    case 'ui': {
      const ui = await require('../src/ui').serve({ port: Number(flags.port) || 4477, open: flags['no-open'] !== true });
      console.log(`Control panel: ${ui.url}\nCtrl+C stops the panel and the agents it started; the work resumes next time.`);
      process.on('SIGINT', async () => { await ui.close(); process.exit(0); });
      return undefined;
    }
    default: return console.log(USAGE);
  }
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
