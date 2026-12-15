#!/usr/bin/env node
'use strict';
// Command line for the orchestrator.
//   memokuly-core add-project <name> <folder> [--prefix ABC]
//   memokuly-core add-task <project> <title> [--body text] [--complexity low|medium|high]
//   memokuly-core list [project]
//   memokuly-core add-agent <id> [--name N] [--engine claude|codex] [--model M] [--full-access]
//   memokuly-core approve <project> <task> --agent <id> --result text
//   memokuly-core return <project> <task> --agent <id> --reason text
//   memokuly-core run <project> <task> [--agent dev] [--rounds 8] [--goal text]
const readline = require('readline');
const store = require('../src/store');
const missions = require('../src/missions');
const { createGuard } = require('../src/guard');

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

const USAGE = `Usage:
  memokuly-core add-project <name> <folder> [--prefix ABC]
  memokuly-core add-task <project> <title> [--body text] [--complexity low|medium|high]
  memokuly-core list [project]
  memokuly-core add-agent <id> [--name N] [--engine claude|codex] [--model M] [--full-access]
  memokuly-core approve <project> <task> --agent <id> --result text
  memokuly-core return <project> <task> --agent <id> --reason text
  memokuly-core run <project> <task> [--agent dev] [--rounds 8] [--goal text]`;

function list(ref) {
  const projects = ref ? [store.requireProject(ref)] : store.listProjects();
  if (!projects.length) return console.log('No projects yet. Start with add-project.');
  for (const p of projects) {
    console.log(`${p.name} (${p.slug}) ${store.progress(p)}% - ${p.path || 'no folder'}`);
    for (const t of p.tasks) console.log(`  ${store.ticketId(p, t)} [${t.status}] ${t.title}`);
  }
}

// Asks the terminal user before every heavy action the agent wants to run.
function terminalGuard() {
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
  guard = createGuard({ onAsk: (req) => { queue.push(req); next(); } });
  return guard;
}

async function run(project, task, flags) {
  const m = missions.enqueue({ agent: flags.agent || 'dev', project, task, goal: flags.goal || '', maxRounds: flags.rounds });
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

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parse(rest);
  switch (cmd) {
    case 'add-project': {
      const p = store.addProject({ name: pos[0], path: pos[1] || process.cwd(), prefix: flags.prefix || null });
      return console.log(`Project ${p.slug} added at ${p.path}.`);
    }
    case 'add-task': {
      const p = store.requireProject(pos[0]);
      const t = store.addTask(p.slug, { title: pos.slice(1).join(' '), body: flags.body || '', complexity: flags.complexity || 'medium' });
      return console.log(`Task ${store.ticketId(p, t)} added.`);
    }
    case 'list': return list(pos[0]);
    case 'add-agent': {
      const a = store.saveAgent({ id: pos[0], ...(flags.name ? { name: flags.name } : {}), ...(flags.engine ? { engine: flags.engine } : {}), ...(flags.model ? { model: flags.model } : {}), fullAccess: flags['full-access'] === true });
      return console.log(`Agent ${a.id} saved (${a.engine}, model ${a.model}).`);
    }
    case 'approve':
    case 'return': {
      const tools = require('../src/tools');
      if (!flags.agent || flags.agent === true) throw new Error('--agent <id> is required: the reviewer.');
      const ctx = { agent: flags.agent, key: '' };
      if (cmd === 'approve') return console.log(tools.approveTask(ctx, { project: pos[0], task: pos[1], result: flags.result }));
      return console.log(tools.returnTask(ctx, { project: pos[0], task: pos[1], reason: flags.reason }));
    }
    case 'run': return run(pos[0], pos[1], flags);
    default: return console.log(USAGE);
  }
}

main().catch((e) => { console.error(`Error: ${e.message}`); process.exitCode = 1; });
