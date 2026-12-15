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
