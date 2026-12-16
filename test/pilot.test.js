'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tempHome, fakeEngine, report } = require('./helpers');
const root = tempHome();
const store = require('../src/store');
const pilot = require('../src/pilot');
const studio = require('../src/studio');
const marketing = require('../src/marketing');
const higgsfield = require('../src/higgsfield');

const base = { exists: true, goal: 'Build it', state: 'active', running: false, blocked: false, openTasks: 2, tasks: 2, endedAt: null, endedStatus: null, marketing: { accounts: 0, waiting: 0, approved: 0, frequency: 0, week: 0, busy: false } };
const now = Date.parse('2026-12-15T12:00:00Z');
const types = (plan) => plan.actions.map((a) => `${a.type}:${a.slug}`);

test('the pilot starts work, keeps the rhythm of posts and holds at the plan limit', () => {
  const projects = [
    { ...base, slug: 'todo' },
    { ...base, slug: 'fresh', tasks: 0, openTasks: 0 },
    { ...base, slug: 'running', running: true },
    { ...base, slug: 'no-goal', goal: '' },
    { ...base, slug: 'needs-person', blocked: true },
    { ...base, slug: 'just-failed', endedStatus: 'error', endedAt: new Date(now - 60000).toISOString() },
    { ...base, slug: 'just-ended', endedStatus: 'waiting', endedAt: new Date(now - 60000).toISOString() },
    { ...base, slug: 'rested', endedStatus: 'waiting', endedAt: new Date(now - pilot.RESTART_MS - 1000).toISOString() },
    { ...base, slug: 'switched-off', auto: false },
    { ...base, slug: 'gone', exists: false },
  ];
  assert.deepStrictEqual(types(pilot.decide({ projects, usage: null }, {}, now)), ['start:todo', 'start:fresh', 'start:rested']);

  // The plan is almost used up: nothing starts, and the reason is said.
  const full = pilot.decide({ projects, usage: { session: { percent: 20 }, week: { percent: 96 }, subscription: true } }, {}, now);
  assert.deepStrictEqual([full.actions, full.held], [[], 'the plan week is at 96%']);
  assert.match(pilot.decide({ projects, usage: { session: { percent: 1 }, week: { percent: 1 }, subscription: false } }, {}, now).held, /would be billed/);

  // Promotion: launch posts once when finished; the weekly plan at most once a day.
  const done = { ...base, slug: 'done', state: 'done', openTasks: 0, marketing: { accounts: 2, waiting: 0, approved: 0, frequency: 3, week: 0, busy: false } };
  let memory = {};
  let plan = pilot.decide({ projects: [done], usage: null }, memory, now);
  assert.deepStrictEqual([types(plan), plan.actions[0].launch], [['draft:done'], true]);
  memory = pilot.remember(memory, plan.actions[0], now);
  assert.deepStrictEqual(types(pilot.decide({ projects: [done], usage: null }, memory, now + 1000)), [], 'not twice, and not again the same day');
  plan = pilot.decide({ projects: [done], usage: null }, memory, now + pilot.DRAFT_MS + 1000);
  assert.deepStrictEqual([types(plan), /Draft 3 post/.test(plan.actions[0].request)], [['draft:done'], true]);
  const enough = { ...done, marketing: { ...done.marketing, week: 3 } };
  assert.deepStrictEqual(types(pilot.decide({ projects: [enough], usage: null }, memory, now + pilot.DRAFT_MS + 1000)), []);
  assert.deepStrictEqual(types(pilot.decide({ projects: [{ ...done, marketing: { ...done.marketing, accounts: 0 } }], usage: null }, {}, now)), [], 'no accounts, nothing to promote');
  assert.strictEqual(pilot.forget(memory, [{ ...done, state: 'active' }]).done.launched, false, 'reopened work gets a new launch');
});

test('with the pilot on, the panel starts a project by itself and never publishes or pays', async (t) => {
  const dir = path.join(root, 'auto');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Auto', path: dir, goal: 'Paint the wall' });
  store.addTask(p.slug, { title: 'Paint', created_by: 'user' });
  const seen = [];
  const engine = fakeEngine(({ mission }) => { seen.push(mission.kind); return report('done', 'painted'); });
  const panel = await require('../src/ui').createPanel({ engine, config: { tickMs: 20, review: 'none' } });
  t.after(() => panel.close());
  assert.deepStrictEqual(panel.tick(), [], 'off by default: nothing is started on its own');
  assert.strictEqual(panel.call('state').pilot.on, false);
  panel.call('pilot-project/auto', { on: false });
  pilot.configure({ on: true });
  assert.deepStrictEqual(panel.tick(), [], 'switched off for this project');
  panel.call('pilot-project/auto', { on: true });
  assert.deepStrictEqual(panel.tick().map((a) => a.type), ['start']);
  assert.deepStrictEqual(panel.tick(), [], 'already running');
  for (let i = 0; i < 300 && store.requireProject('auto').tasks[0].status !== 'done'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(store.requireProject('auto').tasks[0].status, 'done');
  const s = panel.call('state');
  assert.deepStrictEqual([s.pilot.on, s.pilot.log.some((l) => l.action === 'start' && l.slug === 'auto')], [true, true]);
  panel.call('stop/auto', {});
});

test('a video goes from brief to script to scenes, and only the person generates', async () => {
  const dir = path.join(root, 'films');
  fs.mkdirSync(dir);
  store.addProject({ name: 'Films', path: dir });
  marketing.saveAccount('films', { network: 'tiktok', handle: 'films' });
  assert.throws(() => studio.saveVideo('films', { title: 'Launch', subject: 'short' }), /what the video is about/);
  const v = studio.saveVideo('films', { title: 'Launch', subject: 'Our soap shop opens this week', context: 'Handmade, small batches', goal: 'launch', format: 'vertical', style: 'warm morning light, macro', seconds: 15, cta: 'Order today' });
  assert.deepStrictEqual([v.id, v.format, v.model, v.scenes], ['v1', 'vertical', higgsfield.DEFAULT_MODEL, []]);

  const nina = { agent: 'marketing', key: 'marketing:films' };
  assert.throws(() => marketing.tools.videoWrite({ agent: 'dev', key: 'marketing:films' }, { video: 'v1', hook: 'x', scenes: [] }), /role "marketing"/);
  const brief = marketing.tools.videoBrief(nina, { video: 'v1' });
  assert.deepStrictEqual([brief.goal, brief.target_seconds, brief.current_script], ['launch', 15, null]);
  assert.throws(() => marketing.tools.videoWrite(nina, { video: 'v1', hook: 'Hi', scenes: [{ visual: 'too short', seconds: 30 }] }), /Each scene needs what is seen|lasts from 3 to 15/);
  assert.match(marketing.tools.videoWrite(nina, { video: 'v1', hook: 'Your skin called.', caption: 'We are open', scenes: [
    { visual: 'A bar of lavender soap on a wooden table, steam rising', narration: 'Made by hand.', text: 'Handmade', seconds: 5 },
    { visual: 'Hands wrapping the soap in brown paper, close up', narration: 'Wrapped for you.', seconds: 6 },
  ] }), /2 scene\(s\), 11 seconds/);
  const spec = studio.specOf(studio.load('films').videos[0], studio.load('films').videos[0].scenes[0]);
  assert.deepStrictEqual([spec.aspect, spec.duration, spec.prompt], ['9:16', 5, 'A bar of lavender soap on a wooden table, steam rising Style: warm morning light, macro On-screen text: "Handmade"']);

  // Paying is the person's: without sign-in nothing runs; with a stand-in tool the clip is saved.
  await assert.rejects(studio.sceneCost('films', 'v1', 1), /Sign in to Higgsfield/);
  assert.throws(() => studio.toPost('films', 'v1', 1, 'a1'), /Generate this scene first/);
  fs.mkdirSync(path.join(root, 'home', 'higgsfield'), { recursive: true });
  fs.writeFileSync(path.join(root, 'home', 'higgsfield', 'credentials.json'), '{}');
  const calls = [];
  const run = async (args) => { calls.push(args.slice(0, 2).join(' ')); return args[1] === 'cost' ? { code: 0, stdout: '{"credits":25}' } : args[1] === 'create' ? { code: 0, stdout: '{"job_id":"11111111-2222-3333-4444-555555555555"}' } : { code: 0, stdout: '{"status":"completed","result_url":"https://cdn.example/v.mp4"}' }; };
  assert.strictEqual(await studio.sceneCost('films', 'v1', 1, { run }), 25);
  const clip = await studio.generateScene('films', 'v1', 1, { run, fetchFile: async (url, dest) => fs.writeFileSync(dest, 'mp4') });
  assert.ok(clip.startsWith(path.join(dir, '.memokuly', 'media')) && fs.existsSync(clip), 'the clip stays inside the project workspace');
  assert.deepStrictEqual(calls, ['generate cost', 'generate create', 'generate wait']);

  // Editing the picture drops its clip; leaving it alone keeps it.
  studio.saveScene('films', 'v1', 2, { visual: 'Hands tying a ribbon around the wrapped soap', seconds: 6 });
  assert.strictEqual(studio.state('films').videos[0].scenes[0].clip_name, path.basename(clip));
  const post = studio.toPost('films', 'v1', 1, 'a1');
  assert.deepStrictEqual([post.status, post.type, post.caption, post.media], ['waiting', 'reel', 'We are open', clip]);
  studio.saveScene('films', 'v1', 1, { visual: 'A bar of rose soap on a marble table instead', seconds: 5 });
  assert.strictEqual(studio.load('films').videos[0].scenes[0].clip, null);
});

test('the brief counts the last day and marks what has waited too long', () => {
  const brief = require('../src/brief');
  const now = Date.parse('2026-12-15T12:00:00Z');
  const at = (h) => new Date(now - h * 3600000).toISOString();
  const projects = [
    { slug: 'a', name: 'A', state: 'active', progress: 50, events: [{ at: at(1), type: 'mission.ended', status: 'done' }, { at: at(2), type: 'mission.ended', status: 'error' }, { at: at(3), type: 'verify.failed' }, { at: at(30), type: 'mission.ended', status: 'done' }] },
    { slug: 'b', name: 'B', state: 'active', progress: 0, events: [] },
  ];
  const first = brief.stamp([{ id: 'a:T1:question', slug: 'a', kind: 'question' }, { id: 'b:goal', slug: 'b', kind: 'goal' }], {}, now - 4 * 3600000);
  assert.deepStrictEqual(first.list.map((x) => x.late), [false, false], 'new items are not late');
  const later = brief.stamp([{ id: 'a:T1:question', slug: 'a', kind: 'question' }, { id: 'a:posts:1', slug: 'a', kind: 'posts' }], first.known, now);
  assert.deepStrictEqual(later.list.map((x) => x.late), [true, false], 'four hours without an answer is late; a new item is not');
  assert.deepStrictEqual(Object.keys(later.known), ['a:T1:question', 'a:posts:1'], 'what is gone is forgotten');
  const b = brief.build({ projects, pending: later.list, posts: { a: [{ status: 'posted', created_at: at(5), result: { at: at(1) } }, { status: 'waiting', created_at: at(40) }] } }, now);
  assert.deepStrictEqual(b.projects.map((r) => r.slug), ['a'], 'a quiet project is left out');
  assert.deepStrictEqual(b.totals, { finished: 1, stopped: 1, checks: 1, drafted: 1, posted: 1, waiting: 2, late: 1 });
});

test('with the pilot off, the panel offers what it would do as suggestions', async (t) => {
  const dir = path.join(root, 'hint');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Hint', path: dir, goal: 'Sweep the floor' });
  pilot.configure({ on: false });
  const panel = await require('../src/ui').createPanel({ engine: fakeEngine(() => report('done', 'ok')), config: { tickMs: 20, review: 'none' } });
  t.after(() => panel.close());
  const s = panel.call('state');
  assert.ok(s.pilot.next.some((a) => a.type === 'start' && a.slug === p.slug), 'a project with a goal and no tasks is suggested');
  assert.deepStrictEqual(panel.tick(), [], 'and nothing is started');
  assert.ok(s.pending.every((x) => typeof x.since === 'string' && x.late === false));
  assert.strictEqual(typeof s.brief.totals.waiting, 'number');
});

test('one conversation sees every project and keeps its files in the data folder', async (t) => {
  const chat = require('../src/chat');
  const tools = require('../src/tools');
  const asked = [];
  const engine = { run(opts) { asked.push(opts); return { done: Promise.resolve({ answer: `${tools.allProjects({ agent: opts.agent.id, key: opts.key }, {}).length} projects`, session: 'h1', files: [], commands: 0, live: 5 }), stop() {} }; } };
  const panel = await require('../src/ui').createPanel({ engine, config: { tickMs: 20, review: 'none' } });
  t.after(() => panel.close());
  const count = store.listProjects().length;
  assert.ok(count >= 2);
  panel.call('chat/@home', { text: 'how is everything?' });
  let talk = null;
  for (let i = 0; i < 200 && !(talk && !talk.busy && talk.messages.length === 2); i++) { talk = panel.call('chat/@home'); await new Promise((r) => setTimeout(r, 20)); }
  assert.deepStrictEqual(talk.messages.map((m) => m.text), ['how is everything?', `${count} projects`]);
  const o = asked[0];
  assert.strictEqual(o.key, 'home:chat');
  assert.ok(store.listProjects().every((p) => o.system.includes(p.slug)), 'the agent is told every project');
  assert.ok(o.cwd.startsWith(store.home()) && fs.existsSync(path.join(o.cwd, 'chat.jsonl')), 'the conversation lives in the data folder');
  assert.ok(!fs.existsSync(path.join(o.cwd, 'run')) && !fs.existsSync(path.join(o.cwd, 'tmp')), 'run and temp folders are removed after the turn');
  assert.throws(() => tools.listTasks({ agent: 'assistant', key: 'home:chat' }, {}), /Name the project/);
  assert.match(tools.listTasks({ agent: 'assistant', key: 'home:chat' }, { project: 'auto', all: true }), /Paint/);
  panel.call('chat-reset/@home', {});
  assert.deepStrictEqual(panel.call('chat/@home').messages, []);
  assert.strictEqual(chat.HOME, '@home');
});

test('a task only the person can do is shown at once, is never given to an agent, and unblocks what depends on it', async (t) => {
  const orchestrator = require('../src/orchestrator');
  const dir = path.join(root, 'mine');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Mine', path: dir, goal: 'Sell things' });
  const key = store.addTask(p.slug, { title: 'Create the payment account', body: 'Open an account at the provider and write the key into .env', role: 'person', created_by: 'dev' });
  store.addTask(p.slug, { title: 'Charge a customer', depends_on: [key.id], created_by: 'dev' });
  const worked = [];
  const engine = fakeEngine(({ mission }) => { worked.push(mission.task); return report('done', 'ok'); });
  const panel = await require('../src/ui').createPanel({ engine, config: { tickMs: 20, review: 'none' } });
  t.after(() => panel.close());
  panel.call('start/mine', {});
  let s = null;
  for (let i = 0; i < 200 && !(s && s.pending.some((x) => x.kind === 'person')); i++) { s = panel.call('state'); await new Promise((r) => setTimeout(r, 20)); }
  assert.ok(s.pending.some((x) => x.kind === 'person' && x.slug === 'mine' && /payment account/.test(x.text)), 'it waits for the person');
  assert.deepStrictEqual(worked, [], 'no agent works on it, and what depends on it waits');
  panel.call('answer/mine', { task: key.id, text: 'account open, key is in .env' });
  for (let i = 0; i < 300 && store.requireProject('mine').tasks[1].status !== 'done'; i++) await new Promise((r) => setTimeout(r, 20));
  const tasks = store.requireProject('mine').tasks;
  assert.deepStrictEqual(tasks.map((x) => x.status), ['done', 'done']);
  assert.deepStrictEqual(worked.filter(Boolean), [tasks[1].id], 'only the dependent task went to an agent');
  panel.call('stop/mine', {});
});

test('a standing rule names one command in one project, and deleting never becomes one', () => {
  const { commandOf, NO_RULE } = require('../src/guard');
  assert.deepStrictEqual(commandOf('cd app && git push origin main'), { kind: 'Server or production', command: 'git push' });
  assert.strictEqual(commandOf('rm -rf build').kind, NO_RULE);
  assert.strictEqual(commandOf('ls'), null);
});

test('the guard reads what the shell would run, and ordinary developer commands are not refused', () => {
  const { commandOf } = require('../src/guard');
  const policy = require('../src/orchestrator').guardPolicy({ unattended: true });
  const here = "cat > test/a.test.js <<'EOF'\nfs.rm(dir); // rm the folder\nEOF";
  assert.strictEqual(commandOf(here), null, 'the body of a here-document is data');
  assert.strictEqual(commandOf('git commit -m "rm old files"'), null, 'so is a quoted message');
  assert.strictEqual(commandOf("echo 'x' && rm -rf build").command, 'rm');
  assert.deepStrictEqual(['npm test', here, 'rm -rf build', 'git push origin main'].map((command) => policy({ key: '', input: { command } })), [true, true, false, false]);
  assert.strictEqual(require('../src/orchestrator').guardPolicy()({ key: '', input: { command: 'rm -rf build' } }), undefined, 'with a person there, a heavy command is asked');
});

test('a question goes to the technical lead first; its answer releases the task and a rule reaches every agent', async (t) => {
  const missions = require('../src/missions');
  const orchestrator = require('../src/orchestrator');
  const dir = path.join(root, 'led');
  fs.mkdirSync(dir);
  const p = store.addProject({ name: 'Led', path: dir, goal: 'Ship it' });
  store.addTask(p.slug, { title: 'Build the thing', created_by: 'user' });
  store.addTask(p.slug, { title: 'Charge the card', created_by: 'user' });
  const asked = [];
  const systems = [];
  const engine = {
    run(opts, emit) {
      if (opts.key.startsWith('lead:')) {
        asked.push(opts.prompt);
        const money = /card/.test(opts.prompt);
        return { done: Promise.resolve({ answer: money ? 'This is about money.\n{"person":"spending money is the person\'s call"}' : 'Use Node.\n{"answer":"Use Node directly, no Docker.","rule":"No Docker on this machine"}', session: 'l', files: [], commands: 0, live: 5 }), stop() {} };
      }
      const mission = missions.get(opts.key.slice('mission:'.length));
      systems.push(opts.system);
      const task = store.findTask(store.requireProject('led'), mission.task);
      const answered = task.comments.some((c) => c.text.startsWith('Answer:'));
      const text = answered ? report('done', 'built') : JSON.stringify({ status: 'question', done: '', question: /card/i.test(task.title) ? 'May I charge the card?' : 'May I use Docker?' });
      return { done: Promise.resolve({ answer: text, session: `s-${mission.id}`, files: [], commands: 1, live: 10, usage: { input: 100, cache_read: 5000, cache_write: 20, output: 30 } }), stop() {} };
    },
  };
  const panel = await require('../src/ui').createPanel({ engine, config: { tickMs: 20, review: 'none' } });
  t.after(() => panel.close());
  panel.call('start/led', {});
  const tasks = () => store.requireProject('led').tasks;
  for (let i = 0; i < 400 && !(tasks()[0].status === 'done' && tasks()[1].needs && tasks()[1].needs.lead === 'person'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tasks()[0].status, 'done', 'the lead answered and the task went on');
  assert.ok(tasks()[0].comments.some((c) => c.by === 'assistant' && /no Docker/.test(c.text)));
  assert.deepStrictEqual(store.requireProject('led').decisions.map((d) => d.text), ['No Docker on this machine']);
  assert.ok(systems[systems.length - 1].includes('No Docker on this machine'), 'later missions read the decision');
  const s = panel.call('state');
  assert.deepStrictEqual(s.pending.filter((x) => x.slug === 'led').map((x) => x.kind), ['question'], 'only what the lead passed on reaches the person');
  const led = s.projects.find((x) => x.slug === 'led');
  assert.ok(led.fresh > 0 && led.fresh < led.tokens + 1000 && led.fresh % 150 === 0, 'new tokens leave cache reads out');
  assert.deepStrictEqual(orchestrator.leadVerdict('text\n{"answer":"go"}'), { answer: 'go', rule: null });
  assert.strictEqual(orchestrator.leadVerdict('no verdict here'), null);
  panel.call('answer/led', { task: tasks()[1].id, text: 'Never charge without me', all: true });
  assert.ok(store.requireProject('led').decisions.some((d) => d.text === 'Never charge without me'));
  panel.call('stop/led', {});
});

test('a task that many missions could not close is shown to the person', () => {
  const orchestrator = require('../src/orchestrator');
  const p = { slug: 'x', goal: 'g', tasks: [{ id: 't1', title: 'T', status: 'doing', comments: [] }] };
  const all = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, project: 'x', task: 't1', status: 'done' }));
  const act = orchestrator.decide(p, { cfg: orchestrator.config(p), agents: store.listAgents(), missions: all, git: true });
  assert.ok(act.some((a) => a.type === 'need' && a.kind === 'escalation' && /12 missions/.test(a.text)));
});

test('deleting inside the own folder is read for PowerShell too', () => {
  const { deletesOnlyInside } = require('../src/guard');
  const own = path.join(root, 'own');
  const d = (command) => deletesOnlyInside(command, [own], own);
  assert.strictEqual(d(`Remove-Item -Recurse -Force ${path.join(own, 'a')}, ${path.join(own, 'b')}`), true);
  assert.strictEqual(d(`Remove-Item -Recurse -Force ${path.join(own, 'a')}, ${path.join(root, 'other')}`), false);
  assert.strictEqual(d(`Remove-Item -Recurse ${own}`), false, 'not the folder itself');
});
