'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tempHome, git, gitRepo, fakeEngine, report, tree } = require('./helpers');
const root = tempHome();
const store = require('../src/store');
const missions = require('../src/missions');
const tools = require('../src/tools');
const journal = require('../src/journal');
const orchestrator = require('../src/orchestrator');

const fast = { tickMs: 20 };
const CHECK = "const fs=require('fs');for(const f of fs.readFileSync('need.txt','utf8').split(/\\s+/).filter(Boolean)){if(!fs.existsSync(f)){console.error('missing '+f);process.exit(1)}}\n";
const taskOf = (slug, id) => store.findTask(store.requireProject(slug), id);

test('a goal goes from plan to merged, verified work without touching the checkout', async () => {
  const dir = gitRepo(path.join(root, 'full'), { 'check.js': CHECK, 'need.txt': '' });
  const p = store.addProject({ name: 'Full', path: dir, prefix: 'FUL', goal: 'Have a.txt and b.txt', verify: 'node check.js' });
  const engine = fakeEngine(({ opts, mission, ctx }) => {
    if (mission.kind === 'plan') {
      if (!mission.check) {
        tools.addTask(ctx, { title: 'Write a.txt', complexity: 'low', acceptance: ['a.txt exists'] });
        tools.addTask(ctx, { title: 'Write b.txt', depends_on: ['FUL-1'] });
      }
      return report('done', 'planned');
    }
    if (mission.kind === 'review') { tools.approveTask(ctx, { task: mission.task, result: 'ran node check.js: passes' }); return report('done', 'approved'); }
    const name = mission.task === 't1' ? 'a.txt' : 'b.txt';
    // The second task must already see the first one's merged work in its own worktree.
    if (name === 'b.txt') assert.ok(fs.existsSync(path.join(opts.cwd, 'a.txt')));
    fs.writeFileSync(path.join(opts.cwd, name), 'content\n');
    fs.appendFileSync(path.join(opts.cwd, 'need.txt'), `${name}\n`);
    fs.writeFileSync(path.join(opts.env.TMP, 'debug.log'), 'scratch');
    return { answer: report('done', `wrote ${name}`), files: [path.join(opts.cwd, name)] };
  });
  const seen = [];
  const end = await orchestrator.run(p.slug, { engine, emit: (e) => seen.push(e.type), config: fast }).done;

  assert.strictEqual(end.status, 'done');
  assert.deepStrictEqual(end.inbox, []);
  assert.strictEqual(end.project.status, 'done');
  assert.ok(end.project.tasks.every((t) => t.status === 'done' && t.merged));
  // The user's checkout and branch are exactly as they were; the work is on the integration branch.
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['.git', '.memokuly', 'check.js', 'need.txt']);
  assert.strictEqual(git(dir, 'status', '--porcelain'), '');
  assert.strictEqual(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.deepStrictEqual(git(dir, 'ls-tree', '--name-only', 'memokuly/integration').split('\n'), ['a.txt', 'b.txt', 'check.js', 'need.txt']);
  // Nothing is left behind: no run folders, no scratch, no worktrees.
  assert.deepStrictEqual(tree(path.join(dir, '.memokuly')), ['.gitignore', 'events.jsonl']);
  assert.strictEqual(git(dir, 'worktree', 'list').split('\n').length, 1);
  // Review never went to the author, and the mission kinds ran in order.
  const kinds = missions.list().filter((m) => m.project === p.slug).map((m) => `${m.kind}:${m.agent}`);
  assert.deepStrictEqual(kinds, ['plan:dev', 'work:dev', 'review:reviewer', 'work:dev', 'review:reviewer', 'plan:dev']);
  for (const type of ['task.delivered', 'task.approved', 'task.merged', 'project.done']) assert.ok(seen.includes(type), type);
  assert.ok(journal.read(p, { limit: 500 }).some((e) => e.type === 'verify.passed' && e.final));
  assert.deepStrictEqual((await orchestrator.run(p.slug, { engine, config: fast }).done).status, 'waiting', 'a finished project has nothing to do');
});

test('two agents work in parallel; a merge conflict goes back to its author and is resolved', async () => {
  const dir = gitRepo(path.join(root, 'clash'), { 'shared.txt': 'base\n' });
  store.saveAgent({ id: 'dev2', roles: ['dev'] });
  const p = store.addProject({ name: 'Clash', path: dir });
  store.addTask(p.slug, { title: 'Left edit' });
  store.addTask(p.slug, { title: 'Right edit' });
  let together = 0;
  let peak = 0;
  const engine = fakeEngine(async ({ opts, mission, ctx }) => {
    if (mission.kind === 'review') { tools.approveTask(ctx, { task: mission.task, result: 'read the diff' }); return report('done'); }
    together += 1; peak = Math.max(peak, together);
    await new Promise((r) => setTimeout(r, 80));
    together -= 1;
    const conflict = taskOf(p.slug, mission.task).comments.some((c) => c.text.startsWith('Merge conflict'));
    if (conflict) git(opts.cwd, 'merge', '-q', '-X', 'ours', 'memokuly/integration');
    else fs.writeFileSync(path.join(opts.cwd, 'shared.txt'), `${mission.task}\n`);
    return report('done', conflict ? 'merged the base and kept my line' : 'edited shared.txt');
  });
  const end = await orchestrator.run(p.slug, { engine, config: fast }).done;
  assert.strictEqual(end.status, 'done');
  assert.strictEqual(peak, 2, 'both developers worked at the same time, each in its own worktree');
  const tasks = end.project.tasks;
  assert.ok(tasks.every((t) => t.merged));
  assert.deepStrictEqual(tasks.map((t) => t.conflicts || 0).sort(), [0, 1]);
  assert.deepStrictEqual(tasks.map((t) => t.returns || 0), [0, 0], 'a conflict is not counted as a rejected delivery');
  assert.ok(journal.read(p, { limit: 500 }).some((e) => e.type === 'task.conflict'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'shared.txt'), 'utf8'), 'base\n');
  store.saveAgent({ id: 'dev2', disabled: true });
});

test('a task that never passes is retried on a stronger model, then handed to a person', async () => {
  const dir = path.join(root, 'plain');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Plain', path: dir, prefix: 'PLN', verify: 'node -e "process.exit(require(\'fs\').existsSync(\'ok.flag\')?0:1)"' });
  const t = store.addTask(p.slug, { title: 'Hard task', complexity: 'low' });
  let fixed = false;
  const engine = fakeEngine(({ opts, mission, ctx }) => {
    if (mission.kind === 'review') { tools.approveTask(ctx, { task: mission.task, result: 'flag is there' }); return report('done'); }
    if (fixed) fs.writeFileSync(path.join(opts.cwd, 'ok.flag'), 'x');
    return report('done', 'I think it works');
  });
  const config = { ...fast, rounds: 2, maxAttempts: 2 };
  const first = await orchestrator.run(p.slug, { engine, config }).done;
  assert.strictEqual(first.status, 'waiting');
  assert.deepStrictEqual(first.inbox.map((i) => `${i.task}:${i.kind}`), ['PLN-1:escalation']);
  assert.strictEqual(taskOf(p.slug, t.id).status, 'blocked');
  const work = missions.list().filter((m) => m.project === p.slug);
  assert.deepStrictEqual(work.map((m) => m.status), ['limit', 'limit']);
  assert.deepStrictEqual(work.map((m) => m.rounds[0].model), ['haiku', 'sonnet'], 'the retry climbed one tier');
  assert.strictEqual(engine.calls[2].session, null, 'the retry started with a fresh context');

  fixed = true;
  assert.match(orchestrator.answer(p.slug, 'PLN-1', 'Create ok.flag, that is all the check wants.'), /released/);
  const second = await orchestrator.run(p.slug, { engine, config }).done;
  assert.strictEqual(second.status, 'done');
  assert.match(engine.calls[4].prompt, /Answer: Create ok\.flag/);
  assert.strictEqual(taskOf(p.slug, t.id).status, 'done');
});

test('a question stops only that task, and the answer resumes the same session', async () => {
  const dir = path.join(root, 'ask');
  fs.mkdirSync(dir);
  store.saveAgent({ id: 'reviewer', disabled: true });
  const p = store.addProject({ name: 'Ask', path: dir, prefix: 'ASK' });
  store.addTask(p.slug, { title: 'Needs a decision' });
  store.addTask(p.slug, { title: 'Independent' });
  const engine = fakeEngine(({ mission }) => {
    const asked = taskOf(p.slug, mission.task).comments.some((c) => c.text.startsWith('Answer:'));
    return mission.task === 't1' && !asked ? report('question', '', 'Paid API or free tier?') : report('done', 'built');
  });
  const first = await orchestrator.run(p.slug, { engine, config: fast }).done;
  assert.strictEqual(first.status, 'waiting');
  // No reviewer exists, so the delivered task waits for a person too; the question is on its ticket.
  assert.deepStrictEqual(first.inbox.map((i) => `${i.task}:${i.kind}`).sort(), ['ASK-1:question', 'ASK-2:review']);
  assert.throws(() => orchestrator.answer(p.slug, 'ASK-2', 'fine'), /approve or return/);
  tools.approveTask({ agent: 'user' }, { project: p.slug, task: 'ASK-2', result: 'checked by hand' });
  orchestrator.answer(p.slug, 'ASK-1', 'Free tier.');
  const second = await orchestrator.run(p.slug, { engine, config: { ...fast, review: 'none' } }).done;
  assert.strictEqual(second.status, 'done');
  assert.match(engine.calls[engine.calls.length - 1].session, /^s-/);
  assert.strictEqual(orchestrator.status(p.slug).progress, 100);
  store.saveAgent({ id: 'reviewer', disabled: false });
});

test('a review that ends without a verdict is repeated, then handed to a person', async () => {
  const dir = path.join(root, 'mute');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Mute', path: dir, prefix: 'MUT' });
  store.addTask(p.slug, { title: 'Reviewed by nobody' });
  const engine = fakeEngine(() => report('done', 'looks fine'));
  const end = await orchestrator.run(p.slug, { engine, config: { ...fast, rounds: 1 } }).done;
  assert.strictEqual(end.status, 'waiting');
  assert.deepStrictEqual(end.inbox.map((i) => `${i.task}:${i.kind}`), ['MUT-1:review']);
  const reviews = missions.list().filter((m) => m.project === p.slug && m.kind === 'review');
  assert.deepStrictEqual(reviews.map((m) => m.status), ['limit', 'limit']);
  assert.match(reviews[0].feedback, /No verdict was recorded/);
  assert.strictEqual(taskOf(p.slug, 't1').status, 'review', 'saying done is not a verdict');
});

test('only one orchestrator runs per project, and stop ends it cleanly', async () => {
  const dir = path.join(root, 'solo');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Solo', path: dir });
  store.addTask(p.slug, { title: 'Slow task' });
  let release;
  const engine = { run() { const done = new Promise((r) => { release = () => r({ stopped: true, files: [], commands: 0 }); }); return { done, stop: () => release() }; } };
  const handle = orchestrator.run(p.slug, { engine, config: fast });
  await new Promise((r) => setTimeout(r, 150));
  assert.throws(() => orchestrator.run(p.slug, { engine }), /already running/);
  assert.strictEqual(orchestrator.status(p.slug).running.length, 1);
  handle.stop();
  const end = await handle.done;
  assert.strictEqual(end.status, 'stopped');
  assert.strictEqual(taskOf(p.slug, 't1').attempts, 0, 'a stop asked for by a person is not a failed attempt');
  assert.deepStrictEqual(tree(path.join(dir, '.memokuly')).filter((f) => f !== '.gitignore' && f !== 'events.jsonl'), []);
});

test('the guard policy refuses writes outside the agent folders and everything when unattended', () => {
  const p = store.requireProject('solo');
  const m = missions.list().find((x) => x.project === p.slug);
  const key = `mission:${m.id}`;
  const attended = orchestrator.guardPolicy();
  assert.strictEqual(attended({ key, tool: 'Write', input: { file_path: path.join(p.path, 'src', 'a.js') } }), true);
  assert.strictEqual(attended({ key, tool: 'Write', input: { file_path: path.join(root, 'elsewhere.txt') } }), false);
  const unattended = orchestrator.guardPolicy({ unattended: true });
  assert.strictEqual(attended({ key, tool: 'Bash', input: { command: 'rm -rf build' } }), true, 'deleting inside its own task folder is ordinary work');
  assert.strictEqual(unattended({ key, tool: 'Bash', input: { command: 'rm -rf build' } }), true);
  for (const command of ['rm -rf ../elsewhere', 'rm -rf .git', 'rm -rf $HOME/x', 'rm -rf *', 'rm -rf build && git push', 'git reset --hard']) {
    assert.strictEqual(attended({ key, tool: 'Bash', input: { command } }), undefined, command);
    assert.strictEqual(unattended({ key, tool: 'Bash', input: { command } }), false, command);
  }
});
