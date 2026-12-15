'use strict';
// The whole orchestrated flow without Claude Code or Codex installed: fake agents plan a goal,
// build two tasks in their own git worktrees, a second agent reviews, the orchestrator verifies
// and merges. One delivery is wrong on purpose, to show the verification gate sending it back.
//   node examples/orchestrated/demo.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly-core-demo-'));
process.env.MEMOKULY_CORE_HOME = path.join(root, 'home');
const store = require('../../src/store');
const missions = require('../../src/missions');
const tools = require('../../src/tools');
const orchestrator = require('../../src/orchestrator');

const dir = path.join(root, 'shop');
fs.mkdirSync(dir);
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'Demo');
git('config', 'user.email', 'demo@localhost');
git('config', 'core.autocrlf', 'false');
// The project's own check: every file listed in need.txt must exist and not be empty.
fs.writeFileSync(path.join(dir, 'check.js'), "const fs=require('fs');for(const f of fs.readFileSync('need.txt','utf8').split(/\\s+/).filter(Boolean)){if(!fs.existsSync(f)||!fs.readFileSync(f,'utf8').trim()){console.error('missing or empty: '+f);process.exit(1)}}\n");
fs.writeFileSync(path.join(dir, 'need.txt'), '');
git('add', '-A');
git('commit', '-q', '-m', 'init');

const project = store.addProject({ name: 'Shop', path: dir, prefix: 'SHOP', goal: 'A price list and a cart module', verify: 'node check.js' });
const say = (status, done) => JSON.stringify({ status, done });

// Same interface as src/engine.js: run(opts, emit) -> { done, stop }.
const engine = {
  run(opts, emit) {
    const mission = missions.get(opts.key.slice('mission:'.length));
    const ctx = { agent: mission.agent, key: opts.key }; // what the MCP server passes to the tools
    const done = (async () => {
      emit({ type: 'session', id: `demo-${mission.id}` });
      let answer;
      if (mission.kind === 'plan') {
        if (!mission.check) {
          tools.addTask(ctx, { title: 'Write the price list', complexity: 'low', acceptance: ['prices.txt lists at least one price'] });
          tools.addTask(ctx, { title: 'Write the cart module', depends_on: ['SHOP-1'], acceptance: ['cart.js exports total()'] });
        }
        answer = say('done', mission.check ? 'the goal is met, nothing to add' : 'two tasks created');
      } else if (mission.kind === 'review') {
        tools.approveTask(ctx, { task: mission.task, result: 'ran node check.js and read the diff' });
        answer = say('done', 'approved');
      } else {
        const file = mission.task === 't1' ? 'prices.txt' : 'cart.js';
        const firstTry = mission.rounds.length === 0;
        // The first delivery of the cart is an empty file: the agent says done, the check says no.
        const content = file === 'cart.js' && firstTry ? '' : file === 'cart.js' ? 'exports.total = (items) => items.reduce((s, i) => s + i.price, 0);\n' : 'apple 3\npear 4\n';
        fs.writeFileSync(path.join(opts.cwd, file), content);
        if (firstTry) fs.appendFileSync(path.join(opts.cwd, 'need.txt'), `${file}\n`);
        fs.writeFileSync(path.join(opts.env.TMP, 'notes.log'), 'scratch that must not survive the mission');
        answer = say('done', `wrote ${file}`);
      }
      return { answer, session: `demo-${mission.id}`, files: [], commands: 1, live: 1500 };
    })();
    return { done, stop() {} };
  },
};

const labels = new Map();
const emit = (ev) => {
  if (ev.type === 'mission.dispatched') { labels.set(ev.mission, `${ev.agent} ${ev.kind}${ev.task ? ` ${ev.task}` : ''}`); console.log(`> ${labels.get(ev.mission)}`); }
  else if (ev.type === 'round_end') console.log(`    [${labels.get(ev.mission)}] ${ev.round.status}: ${ev.round.done}`);
  else if (ev.type === 'verify') console.log(`    [${labels.get(ev.mission)}] verification ${ev.ok ? 'passed' : 'FAILED, sent back to the agent'}`);
  else if (['task.merged', 'project.done'].includes(ev.type)) console.log(`* ${ev.type} ${ev.task || ''} ${ev.branch ? `(${ev.branch})` : ''}`);
};

(async () => {
  const end = await orchestrator.run(project.slug, { engine, emit, config: { tickMs: 50 } }).done;
  console.log(`\nproject ${end.status}: ${store.progress(end.project)}% of ${end.project.tasks.length} tasks, ${end.tokens} tokens`);
  console.log(`your checkout (main):            ${fs.readdirSync(dir).filter((f) => !f.startsWith('.')).join(', ')}`);
  console.log(`branch memokuly/integration:     ${git('ls-tree', '--name-only', 'memokuly/integration').split('\n').join(', ')}`);
  console.log(`left in .memokuly:               ${fs.readdirSync(path.join(dir, '.memokuly')).join(', ')}`);
  fs.rmSync(root, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exitCode = 1; });
