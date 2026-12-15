'use strict';
const test = require('node:test');
const assert = require('node:assert');
require('./helpers').tempHome();
const guard = require('../src/guard');

test('heavy commands are classified', () => {
  assert.strictEqual(guard.kindOf('rm -rf build'), 'Delete files or history');
  assert.strictEqual(guard.kindOf('psql -c "select 1"'), 'Database access');
  assert.strictEqual(guard.kindOf('git push origin main'), 'Server or production');
  assert.ok(guard.ASK_RULES.includes('Bash(git push:*)'));
  assert.deepStrictEqual(guard.permissionsFor(true), {});
});

test('only a plain push to a work branch is free', () => {
  assert.strictEqual(guard.isFreePush('git push origin test'), true);
  assert.strictEqual(guard.isFreePush('git push -u origin t12-login'), true);
  assert.strictEqual(guard.isFreePush('git push origin main'), false);
  assert.strictEqual(guard.isFreePush('git push --force origin test'), false);
  assert.strictEqual(guard.isFreePush('git push origin test && rm -rf x'), false);
  assert.strictEqual(guard.isFreePush('git push'), false);
  assert.strictEqual(guard.isFreePush('git push live test'), false);
});

test('host answers through the pipe; free pushes skip the prompt; silence denies', async () => {
  const asked = [];
  const g = guard.createGuard({ answerMs: 300, onAsk: (req) => { asked.push(req); if (req.command === 'rm -rf dist') g.answer(req.id, true); } });
  await g.start();
  try {
    assert.strictEqual(await guard.askPipe(g.pipe, { key: 'k', tool: 'Bash', input: { command: 'rm -rf dist' } }), true);
    assert.strictEqual(await guard.askPipe(g.pipe, { key: 'k', tool: 'Bash', input: { command: 'git push origin test' } }), true);
    assert.strictEqual(await guard.askPipe(g.pipe, { key: 'k', tool: 'Bash', input: { command: 'psql' } }), false);
    assert.strictEqual(asked.length, 2);
    assert.strictEqual(asked[1].kind, 'Database access');
  } finally { await g.stop(); }
  assert.strictEqual(await guard.askPipe(null, {}), false);
});
