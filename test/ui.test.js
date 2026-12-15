'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tempHome, fakeEngine, report } = require('./helpers');
const root = tempHome();
const store = require('../src/store');
const tools = require('../src/tools');
const { serve } = require('../src/ui');

test('the control panel drives a project from the browser API', async () => {
  const dir = path.join(root, 'panel');
  fs.mkdirSync(dir);
  const missionEngine = fakeEngine(({ mission, ctx }) => {
    if (mission.kind === 'review') { tools.approveTask(ctx, { task: mission.task, result: 'checked' }); return report('done'); }
    const answered = store.findTask(store.requireProject('panel'), mission.task).comments.some((c) => c.text.startsWith('Answer:'));
    return answered ? report('done', 'built') : report('question', '', 'Blue or green?');
  });
  // Chat turns have no mission: the fake agent adds a task and says so.
  const engine = {
    run(opts, emit) {
      if (!opts.key.startsWith('chat:')) return missionEngine.run(opts, emit);
      assert.match(opts.system, /You do not write or change project files/);
      const answer = tools.addTask({ agent: opts.agent.id, key: opts.key }, { title: 'A second coat' });
      return { done: Promise.resolve({ answer, session: 'chat-1', files: [], commands: 0, live: 10 }), stop() {} };
    },
  };
  const ui = await serve({ port: 0, engine, config: { tickMs: 20 } });
  const call = async (p, body, headers = { 'x-token': ui.token }) => {
    const r = await fetch(`${ui.url}api/${p}`, { method: body ? 'POST' : 'GET', headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { code: r.status, ...(await r.json()) };
  };
  const until = async (ok) => { for (let i = 0; i < 200; i++) { const s = (await call('state')).projects[0]; if (ok(s)) return s; await new Promise((r) => setTimeout(r, 25)); } throw new Error('timed out'); };
  try {
    const page = await (await fetch(ui.url)).text();
    assert.ok(page.includes(ui.token) && !page.includes('__TOKEN__'));
    assert.strictEqual((await call('state', null, {})).code, 403, 'no token, no access');
    assert.strictEqual((await call('start/panel', {}, { 'x-token': 'wrong' })).code, 403);
    assert.match((await call('projects', { name: 'Ghost', path: path.join(root, 'nope') })).error, /Folder not found/);

    assert.strictEqual((await call('projects', { name: 'Panel', path: dir, prefix: 'PAN' })).message, 'panel');
    await call('set/panel', { values: { verify: '', concurrency: '2', review: 'agent' } });
    assert.match((await call('tasks/panel', { title: 'Paint the wall', acceptance: ['the wall has a colour'] })).message, /PAN-1 added/);
    assert.strictEqual((await call('plan/panel', {})).error, 'Write a goal first.');
    assert.strictEqual((await call('start/panel', {})).ok, true);
    assert.match((await call('start/panel', {})).error, /already running/);

    const waiting = await until((s) => s.inbox.length === 1);
    assert.strictEqual(waiting.orchestrating, true, 'the panel keeps watching while it waits for the person');
    assert.deepStrictEqual([waiting.inbox[0].task, waiting.inbox[0].kind, waiting.inbox[0].text], ['PAN-1', 'question', 'Blue or green?']);
    assert.strictEqual(waiting.config.concurrency, 2);
    await call('answer/panel', { task: 'PAN-1', text: 'Green.' });
    const done = await until((s) => s.state === 'done');
    assert.strictEqual(done.progress, 100);
    assert.strictEqual(done.tasks[0].status, 'done');
    assert.ok(done.events.some((e) => e.type === 'project.done'));
    // The chat: the agent answers in the project's conversation and can put work on the board.
    assert.strictEqual((await call('chat/panel')).agent.id, 'assistant');
    assert.strictEqual((await call('chat/panel', { text: 'add a second coat' })).ok, true);
    let talk;
    for (let i = 0; i < 200 && !(talk && !talk.busy && talk.messages.length === 2); i++) { talk = await call('chat/panel'); await new Promise((r) => setTimeout(r, 25)); }
    assert.deepStrictEqual(talk.messages.map((m) => m.role), ['user', 'agent']);
    assert.match(talk.messages[1].text, /PAN-2 added/);
    assert.strictEqual(store.requireProject('panel').tasks[1].created_by, 'assistant');
    assert.strictEqual((await call('chat-reset/panel', {})).ok, true);
    assert.deepStrictEqual((await call('chat/panel')).messages, []);
    await call('stop/panel', {});
    assert.strictEqual((await fetch(`${ui.url}api/nothing`, { headers: { 'x-token': ui.token } })).status, 404);
    await until((s) => !s.orchestrating);
  } finally { await ui.close(); }
});

test('the app window reaches the same panel without a server', async (t) => {
  const dir = path.join(root, 'direct');
  fs.mkdirSync(dir);
  store.addProject({ name: 'Direct', path: dir, prefix: 'DIR' });
  const panel = await require('../src/ui').createPanel({ engine: { run: () => { throw new Error('not used'); } } });
  t.after(() => panel.close());
  assert.strictEqual(panel.call('tasks/direct', { title: 'One thing' }).message, 'DIR-1 added.');
  assert.deepStrictEqual(panel.call('state').projects.find((p) => p.slug === 'direct').tasks.map((x) => x.id), ['DIR-1']);
  assert.strictEqual(panel.call('chat/direct').agent.id, 'assistant');
  assert.throws(() => panel.call('nothing/direct', {}), /not found/);
  assert.throws(() => panel.call('constructor/direct', {}), /not found/);
});

test('project folders list what is on the machine and add it with one call', async (t) => {
  const base = path.join(root, 'code');
  for (const d of ['alpha', 'beta/.git', '.hidden', 'node_modules']) fs.mkdirSync(path.join(base, d), { recursive: true });
  fs.writeFileSync(path.join(base, 'alpha', 'package.json'), '{}');
  const panel = await require('../src/ui').createPanel({});
  t.after(() => panel.close());
  assert.throws(() => panel.call('roots-add', { path: path.join(base, 'missing') }), /Folder not found/);
  panel.call('roots-add', { path: base });
  panel.call('roots-add', { path: base });
  let r = panel.call('state').roots;
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(r[0].found.map((f) => [f.name, f.kind]), [['beta', 'git'], ['alpha', 'code']]);
  assert.strictEqual(panel.call('projects', { path: path.join(base, 'alpha') }).message, 'alpha');
  assert.throws(() => panel.call('projects', { path: path.join(base, 'alpha') }), /already a project/);
  fs.mkdirSync(path.join(root, 'other', 'alpha'), { recursive: true });
  assert.strictEqual(panel.call('projects', { path: path.join(root, 'other', 'alpha') }).message, 'alpha-2');
  r = panel.call('state').roots;
  assert.deepStrictEqual(r[0].found.map((f) => f.name), ['beta']);
  panel.call('roots-remove', { path: base });
  assert.deepStrictEqual(panel.call('state').roots, []);
});

test('the panel registers accounts, queues posts and refuses to publish what is not approved', async (t) => {
  const dir = path.join(root, 'promo');
  fs.mkdirSync(dir);
  store.addProject({ name: 'Promo', path: dir });
  const panel = await require('../src/ui').createPanel({ engine: { run: () => { throw new Error('not used'); } } });
  t.after(() => panel.close());
  const s0 = panel.call('state');
  assert.deepStrictEqual([s0.usage.off, s0.phone.devices, s0.higgsfield.logged], [true, [], false]);
  assert.deepStrictEqual(s0.projects.find((p) => p.slug === 'promo').marketing, { accounts: 0, waiting: 0, approved: 0, frequency: 0, week: 0, busy: false });
  assert.deepStrictEqual(s0.pending.filter((x) => x.slug === 'promo').map((x) => x.kind), ['goal']);
  assert.throws(() => panel.call('mk-draft/promo', {}), /Register at least one account/);
  panel.call('mk-account/promo', { network: 'tiktok', handle: '@promo' });
  panel.call('mk-profile/promo', { about: 'A demo', pillars: 'tips, news', frequency: 2 });
  panel.call('mk-post/promo', { account: 'a1', type: 'text', caption: 'Hello' });
  let m = panel.call('marketing/promo');
  assert.deepStrictEqual([m.agent.name, m.accounts[0].handle, m.profile.pillars, m.posts[0].status], ['Nina', 'promo', ['tips', 'news'], 'waiting']);
  assert.throws(() => panel.call('mk-publish/promo', { post: 'p1' }), /only an approved post/);
  panel.call('mk-decide/promo', { post: 'p1', decision: 'approve' });
  assert.strictEqual(panel.call('state').projects.find((p) => p.slug === 'promo').marketing.approved, 1);
  await assert.rejects(panel.call('mk-video-cost/promo', { post: 'p1' }), /no video request/);
  panel.call('mk-remove/promo', { post: 'p1' });
  m = panel.call('marketing/promo');
  assert.deepStrictEqual(m.posts, []);
});

test('a new project is created from nothing: folder, first commit and goal', async (t) => {
  const panel = await require('../src/ui').createPanel({ engine: { run: () => { throw new Error('not used'); } } });
  t.after(() => panel.close());
  const parent = path.join(root, 'fresh');
  fs.mkdirSync(parent);
  assert.throws(() => panel.call('projects-new', { name: '', parent }), /Give the project a name/);
  assert.throws(() => panel.call('projects-new', { name: 'X', parent: path.join(parent, 'missing') }), /Folder not found/);
  assert.strictEqual(panel.call('projects-new', { name: 'Soap: Shop?', goal: 'Sell soap online', parent }).message, 'soap-shop');
  const p = store.requireProject('soap-shop');
  assert.deepStrictEqual([p.path, p.goal], [path.join(parent, 'Soap-Shop'), 'Sell soap online']);
  assert.match(fs.readFileSync(path.join(p.path, 'README.md'), 'utf8'), /^# Soap: Shop\?\n\nSell soap online\n$/);
  assert.strictEqual(panel.call('state').projects.find((x) => x.slug === 'soap-shop').git, true, 'ready for agents to work in parallel');
  assert.throws(() => panel.call('projects-new', { name: 'Soap Shop', parent }), /already/);
  assert.ok(fs.existsSync(panel.call('state').newBase));
});
