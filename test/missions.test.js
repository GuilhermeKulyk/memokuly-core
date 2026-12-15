'use strict';
const test = require('node:test');
const assert = require('node:assert');
const root = require('./helpers').tempHome();
const store = require('../src/store');
const missions = require('../src/missions');

function scriptedEngine(answers) {
  const calls = [];
  return {
    calls,
    run(opts) {
      calls.push(opts);
      const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
      return { done: Promise.resolve({ answer, session: 's1', files: [], commands: 0, live: 100 }), stop() {} };
    },
  };
}

test('parseReport reads the last status line', () => {
  assert.deepStrictEqual(missions.parseReport('x\n{"status":"continue","done":"a"}\n{"status":"DONE","done":"b"}'), { status: 'done', done: 'b', question: '' });
  assert.deepStrictEqual(missions.parseReport('no report'), {});
  assert.strictEqual(missions.parseReport('{"status":"maybe"}').status, '');
});

test('a mission runs until the agent reports done', async () => {
  const p = store.addProject({ name: 'Mission app', path: root, prefix: 'MSN' });
  const t = store.addTask(p.slug, { title: 'Write docs', complexity: 'low' });
  const engine = scriptedEngine(['{"status":"continue","done":"outline"}', '{"status":"done","done":"docs written"}']);
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id, maxRounds: 5 });
  const end = await missions.execute(m.id, { engine });
  assert.strictEqual(end.status, 'done');
  assert.strictEqual(end.rounds.length, 2);
  assert.strictEqual(engine.calls.length, 2);
  assert.match(engine.calls[0].system, /End every answer with one line of JSON/);
  assert.match(engine.calls[0].prompt, /MSN-1 · Write docs/);
});

test('a mission stops at the round limit', async () => {
  const p = store.listProjects()[0];
  const t = store.addTask(p.slug, { title: 'Endless task' });
  const engine = scriptedEngine(['{"status":"continue","done":"still going"}']);
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id, maxRounds: 2 });
  const end = await missions.execute(m.id, { engine });
  assert.notStrictEqual(end.status, 'done');
  assert.strictEqual(engine.calls.length, 2);
});

// ---------- gates, watchdogs and recovery ----------
const fs = require('fs');
const path = require('path');
const journal = require('../src/journal');
const { fakeEngine, report, tree } = require('./helpers');

test('done is only accepted when the verification command passes', async () => {
  const p = store.listProjects()[0];
  const flag = path.join(root, 'fixed.flag');
  store.updateProject(p.slug, { verify: `node -e "process.exit(require('fs').existsSync('fixed.flag')?0:1)"` });
  const t = store.addTask(p.slug, { title: 'Gated task', acceptance: ['fixed.flag exists'] });
  let seen = null;
  const engine = fakeEngine(({ opts, mission }) => {
    if (mission.rounds.length === 0) return report('done', 'claimed without doing it');
    seen = opts.prompt;
    fs.writeFileSync(flag, 'x');
    return report('done', 'really fixed');
  });
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id, maxRounds: 4 });
  const end = await missions.execute(m.id, { engine });
  assert.strictEqual(end.status, 'done');
  assert.strictEqual(end.rounds.length, 2);
  assert.match(seen, /The verification command failed/);
  assert.doesNotMatch(seen, /Acceptance criteria|Gated task/, 'a later round of a live session does not repeat the ticket');
  assert.match(engine.calls[0].prompt, /Acceptance criteria:\n- fixed\.flag exists/);
  const after = store.findTask(store.requireProject(p.slug), t.id);
  assert.strictEqual(after.status, 'review');
  assert.strictEqual(after.delivered_by, 'dev');
  assert.ok(after.comments.some((c) => c.by === 'orchestrator' && c.text.startsWith('Verification failed')));
  assert.deepStrictEqual(journal.read(p, { type: 'verify' }).map((e) => e.type), ['verify.failed', 'verify.passed']);
  store.updateProject(p.slug, { verify: null });
  fs.unlinkSync(flag);
});

test('each run gets its own folders inside the project, and they are gone afterwards', async () => {
  const p = store.listProjects()[0];
  const t = store.addTask(p.slug, { title: 'Tidy task' });
  let env = null;
  const stray = path.join(root, '..', 'stray-file.txt');
  const engine = fakeEngine(({ opts }) => {
    env = { ...opts.env, runDir: opts.runDir, existed: fs.existsSync(opts.env.TMP) && fs.existsSync(opts.runDir) };
    fs.writeFileSync(path.join(opts.env.TMP, 'scratch.log'), 'junk');
    return { answer: report('done', 'tidy'), files: [stray, path.join(opts.env.TMP, 'scratch.log')] };
  });
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id });
  await missions.execute(m.id, { engine });
  const base = path.join(root, '.memokuly', 'agents', 'dev');
  assert.ok(env.existed && env.TMP.startsWith(base) && env.runDir.startsWith(base) && env.TMP === env.TEMP);
  assert.match(engine.calls[0].system, /Create nothing anywhere else/);
  assert.deepStrictEqual(engine.calls[0].addDirs, [base]);
  assert.ok(!tree(path.join(root, '.memokuly')).some((f) => f.includes('scratch.log') || f.includes(m.id)), 'run and scratch folders are removed');
  const outside = journal.read(p, { type: 'hygiene' });
  assert.deepStrictEqual(outside[outside.length - 1].files, [path.resolve(stray)]);
});

test('a round with no sign of life is cut and the mission fails instead of hanging', async () => {
  const p = store.listProjects()[0];
  const t = store.addTask(p.slug, { title: 'Stuck task' });
  const engine = { run() { let end; const done = new Promise((r) => { end = r; }); return { done, stop() { end({ stopped: true, files: [], commands: 0 }); } }; } };
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id });
  const end = await missions.execute(m.id, { engine, options: { stallMs: 150 } });
  assert.strictEqual(end.status, 'failed');
  assert.match(end.error, /no sign of life/);
});

test('a mission whose process died is recovered as interrupted; a live one is left alone', async () => {
  const p = store.listProjects()[0];
  const dead = missions.enqueue({ agent: 'dev', project: p.slug, task: store.addTask(p.slug, { title: 'Orphan' }).id });
  const all = store.readJson('missions.json', []);
  Object.assign(all.find((x) => x.id === dead.id), { status: 'running', lease: { token: 'x', pid: 2147483646, host: require('os').hostname(), expires: new Date(Date.now() + 60000).toISOString() } });
  store.writeJson('missions.json', all);
  let during = null;
  const engine = fakeEngine(() => { during = missions.recover({ project: p.slug }).map((x) => x.id); return report('done'); });
  const live = missions.enqueue({ agent: 'dev', project: p.slug, task: store.addTask(p.slug, { title: 'Alive' }).id });
  await missions.execute(live.id, { engine });
  assert.deepStrictEqual(during, [dead.id]);
  assert.strictEqual(missions.get(dead.id).status, 'interrupted');
  assert.strictEqual(missions.get(live.id).status, 'done');
});

test('the token cap covers the whole mission', async () => {
  const p = store.listProjects()[0];
  const t = store.addTask(p.slug, { title: 'Costly task' });
  const engine = fakeEngine(() => ({ answer: report('continue', 'more'), live: 600 }));
  const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id, maxRounds: 9, tokenCap: 1500 });
  const end = await missions.execute(m.id, { engine });
  assert.strictEqual(end.status, 'limit');
  assert.strictEqual(end.rounds.length, 3);
  assert.strictEqual(end.tokens, 1800);
});
