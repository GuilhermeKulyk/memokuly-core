'use strict';
const test = require('node:test');
const assert = require('node:assert');
const root = require('./helpers').tempHome();
const store = require('../src/store');
const tools = require('../src/tools');

const setup = () => {
  const p = store.listProjects()[0] || store.addProject({ name: 'Rev', path: root, prefix: 'REV' });
  const t = store.addTask(p.slug, { title: 'Thing ' + p.next_task });
  return { p, id: store.ticketId(p, t) };
};
const status = (p, id) => store.findTask(store.requireProject(p.slug), id).status;

test('review handoff: return, rework, then approve', () => {
  const { p, id } = setup();
  const dev = { agent: 'dev', key: '' }; const rev = { agent: 'reviewer', key: '' };
  tools.deliverTask(dev, { project: p.slug, task: id, summary: 'first try', proof: 'npm test' });
  assert.strictEqual(status(p, id), 'review');
  tools.returnTask(rev, { project: p.slug, task: id, reason: 'fails on empty input' });
  assert.strictEqual(status(p, id), 'doing');
  tools.deliverTask(dev, { project: p.slug, task: id, summary: 'fixed', proof: 'npm test' });
  tools.approveTask(rev, { project: p.slug, task: id, result: 'ran npm test, green' });
  const t = store.findTask(store.requireProject(p.slug), id);
  assert.strictEqual(t.status, 'done');
  assert.ok(t.comments.some((c) => c.by === 'reviewer' && c.text.startsWith('Returned: fails')));
  assert.ok(t.comments.some((c) => c.text.startsWith('Approved:')));
});

test('the deliverer cannot review and only review tickets can be judged', () => {
  const { p, id } = setup();
  assert.throws(() => tools.approveTask({ agent: 'dev' }, { project: p.slug, task: id, result: 'looks fine' }), /not in review/);
  tools.deliverTask({ agent: 'dev' }, { project: p.slug, task: id, summary: 'done it', proof: 'npm test' });
  assert.throws(() => tools.approveTask({ agent: 'dev' }, { project: p.slug, task: id, result: 'self ok' }), /another agent/);
  assert.throws(() => tools.returnTask({ agent: 'dev' }, { project: p.slug, task: id, reason: 'self no' }), /another agent/);
  assert.strictEqual(status(p, id), 'review');
});
