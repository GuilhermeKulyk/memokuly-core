'use strict';
const test = require('node:test');
const assert = require('node:assert');
require('./helpers').tempHome();
const { decide, CONFIG } = require('../src/orchestrator');

const agents = [{ id: 'dev', roles: ['dev', 'planner'] }, { id: 'dev2', roles: ['dev'] }, { id: 'reviewer', roles: ['reviewer'] }];
const task = (id, extra = {}) => ({ id, title: id, status: 'todo', depends_on: [], comments: [], ...extra });
const project = (tasks, extra = {}) => ({ slug: 'p', name: 'P', path: '/p', tasks, ...extra });
const plan = (p, extra = {}) => decide(p, { missions: [], agents, cfg: CONFIG, git: true, ...extra });
const kinds = (actions) => actions.map((a) => `${a.type}:${a.task || ''}:${a.agent || ''}`);

test('ready tasks start in priority order; a task waits for its dependencies', () => {
  const p = project([task('t1'), task('t2', { depends_on: ['t1'] }), task('t3', { priority: 5 })]);
  assert.deepStrictEqual(kinds(plan(p)), ['work:t3:dev', 'work:t1:dev2']);
});

test('an agent that allows it runs several missions at once', () => {
  const p = project([task('t1'), task('t2'), task('t3')]);
  const solo = [{ id: 'dev', roles: ['dev'], parallel: 2 }];
  assert.deepStrictEqual(kinds(plan(p, { agents: solo })), ['work:t1:dev', 'work:t2:dev']);
});

test('without git, one mission runs at a time', () => {
  const p = project([task('t1'), task('t2')]);
  assert.deepStrictEqual(kinds(plan(p, { git: false })), ['work:t1:dev']);
  const busy = [{ project: 'p', status: 'running', agent: 'dev', task: 't1' }];
  assert.deepStrictEqual(plan(p, { git: false, missions: busy }), []);
});

test('delivered work goes to a reviewer who is not the author', () => {
  const p = project([task('t1', { status: 'review', delivered_by: 'dev' })]);
  assert.deepStrictEqual(kinds(plan(p)), ['review:t1:reviewer']);
  const self = project([task('t1', { status: 'review', delivered_by: 'reviewer' })]);
  assert.strictEqual(plan(self)[0].kind, 'review', 'nobody else can review: a person is asked');
  assert.deepStrictEqual(kinds(plan(p, { cfg: { ...CONFIG, review: 'none' } })), ['approve:t1:']);
  assert.strictEqual(plan(p, { cfg: { ...CONFIG, review: 'human' } })[0].type, 'need');
});

test('approved work is merged before its dependents start', () => {
  const p = project([task('t1', { status: 'done', integrate: true, merged: false, branch: 't1' }), task('t2', { depends_on: ['t1'] })]);
  assert.deepStrictEqual(kinds(plan(p)), ['integrate:t1:']);
  p.tasks[0].merged = true;
  assert.deepStrictEqual(kinds(plan(p)), ['work:t2:dev']);
});

test('a task that keeps failing or keeps coming back is escalated, not retried', () => {
  const p = project([task('t1', { status: 'doing', attempts: 3 }), task('t2', { status: 'doing', returns: 3 }), task('t3', { status: 'doing', owner: 'dev2' })]);
  const actions = plan(p);
  assert.deepStrictEqual(actions.filter((a) => a.type === 'need').map((a) => `${a.task}:${a.kind}`), ['t1:escalation', 't2:escalation']);
  assert.deepStrictEqual(kinds(actions.filter((a) => a.type === 'work')), ['work:t3:dev2'], 'the returned task goes back to its owner');
  assert.deepStrictEqual(plan(project([task('t1', { status: 'blocked', needs: { kind: 'escalation' } })])), [], 'waiting for a person is not an action');
});

test('a spent budget pauses new work and asks once', () => {
  const p = project([task('t1')]);
  const spent = [{ project: 'p', status: 'done', tokens: 500 }];
  const actions = plan(p, { missions: spent, cfg: { ...CONFIG, tokenBudget: 400 } });
  assert.deepStrictEqual(actions.map((a) => `${a.type}:${a.kind}`), ['need:budget']);
  assert.deepStrictEqual(plan({ ...p, needs: { kind: 'budget' } }, { missions: spent, cfg: { ...CONFIG, tokenBudget: 400 } }), []);
});

test('a goal is planned first, checked again when everything is done, then finished', () => {
  assert.deepStrictEqual(kinds(plan(project([], { goal: 'Ship it' }))), ['plan::dev']);
  const done = [task('t1', { status: 'done' })];
  const check = plan(project(done, { goal: 'Ship it', plan_cycles: 1 }));
  assert.strictEqual(check[0].type, 'plan');
  assert.strictEqual(check[0].check, true);
  assert.deepStrictEqual(kinds(plan(project(done, { goal: 'Ship it', plan_cycles: 2, goal_met: true }))), ['finish::']);
  assert.deepStrictEqual(kinds(plan(project(done, { goal: 'Ship it', plan_cycles: 3 }))), ['finish::'], 'plan cycles are bounded');
  assert.deepStrictEqual(kinds(plan(project(done))), ['finish::']);
  assert.deepStrictEqual(plan(project(done, { status: 'done' })), []);
});

test('a task for a role nobody has asks for an agent instead of waiting forever', () => {
  const actions = plan(project([task('t1', { role: 'designer' })]));
  assert.strictEqual(actions[0].kind, 'agent');
});
