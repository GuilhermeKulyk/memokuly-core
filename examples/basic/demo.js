'use strict';
// Runs a whole mission without Claude Code or Codex installed: a fake engine plays the agent.
// It writes a file in a temporary project, reports progress, and finishes on round 2.
//   node examples/basic/demo.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly-core-demo-'));
process.env.MEMOKULY_CORE_HOME = path.join(root, 'home');
const store = require('../../src/store');
const missions = require('../../src/missions');

const folder = path.join(root, 'hello-project');
fs.mkdirSync(folder, { recursive: true });
const project = store.addProject({ name: 'Hello project', path: folder, prefix: 'HELLO' });
const task = store.addTask(project.slug, { title: 'Write a greeting file', body: 'Create greeting.txt with a friendly message.', complexity: 'low' });

// A fake engine: same interface as src/engine.js (run(opts, emit) -> { done, stop }).
let round = 0;
const fakeEngine = {
  run(opts, emit) {
    round += 1;
    const done = (async () => {
      emit({ type: 'session', id: 'demo-session' });
      emit({ type: 'tool', name: 'Write' });
      const file = path.join(opts.cwd, 'greeting.txt');
      if (round === 1) {
        fs.writeFileSync(file, 'Hello');
        return { answer: 'Started the file.\n{"status":"continue","done":"created greeting.txt"}', session: 'demo-session', files: [file], commands: 0, live: 1200 };
      }
      fs.appendFileSync(file, ', world!\n');
      return { answer: 'Finished.\n{"status":"done","done":"greeting.txt is complete"}', session: 'demo-session', files: [file], commands: 1, live: 900 };
    })();
    return { done, stop() {} };
  },
};

(async () => {
  const m = missions.enqueue({ agent: 'dev', project: project.slug, task: task.id, maxRounds: 5 });
  const end = await missions.execute(m.id, {
    engine: fakeEngine,
    emit: (ev) => {
      if (ev.type === 'round') console.log(`round ${ev.n} on model ${ev.model}`);
      if (ev.type === 'round_end') console.log(`  -> ${ev.round.status}: ${ev.round.done}`);
    },
  });
  const t = store.findTask(store.requireProject(project.slug), task.id);
  console.log(`mission ${end.status} after ${end.rounds.length} rounds; task ${store.ticketId(project, t)} is ${t.status}`);
  // Review handoff: a second agent returns the work once, then approves it.
  const tools = require('../../src/tools');
  const reviewer = { agent: 'reviewer', key: '' };
  const show = (what) => console.log(`${what}: ${store.ticketId(project, task)} is ${store.findTask(store.requireProject(project.slug), task.id).status}`);
  tools.returnTask(reviewer, { project: project.slug, task: task.id, reason: 'greeting.txt has no trailing newline check' });
  show('reviewer returned it');
  tools.deliverTask({ agent: 'dev', key: '' }, { project: project.slug, task: task.id, summary: 'Added the check', proof: 'cat greeting.txt' });
  tools.approveTask(reviewer, { project: project.slug, task: task.id, result: 'greeting.txt reads correctly' });
  show('reviewer approved it');
  console.log(`greeting.txt: ${fs.readFileSync(path.join(folder, 'greeting.txt'), 'utf8').trim()}`);
  fs.rmSync(root, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exitCode = 1; });
