'use strict';
const test = require('node:test');
const assert = require('node:assert');
const root = require('./helpers').tempHome();
const store = require('../src/store');

test('projects and tasks round-trip through the store', () => {
  const p = store.addProject({ name: 'Sample app', path: root, prefix: 'SMP' });
  const t = store.addTask(p.slug, { title: 'Add a login page', complexity: 'high' });
  assert.strictEqual(store.ticketId(p, t), 'SMP-1');
  assert.strictEqual(store.findTask(store.requireProject(p.slug), 'SMP-1').id, t.id);
  assert.strictEqual(store.findTask(store.requireProject(p.slug), 'login').id, t.id);
  assert.strictEqual(store.resolveTicket('smp-1').task.title, 'Add a login page');
  store.commentTask(p.slug, t.id, { by: 'dev', text: 'Started.' });
  store.updateTask(p.slug, t.id, { status: 'doing' });
  const again = store.findTask(store.requireProject(p.slug), t.id);
  assert.strictEqual(again.status, 'doing');
  assert.strictEqual(again.comments.length, 1);
});

test('a task needs a title and agents need a safe id', () => {
  const p = store.listProjects()[0];
  assert.throws(() => store.addTask(p.slug, { title: '  ' }));
  assert.throws(() => store.saveAgent({ id: 'Bad Id' }));
  assert.strictEqual(store.saveAgent({ id: 'reviewer', model: 'opus' }).engine, 'claude');
});
