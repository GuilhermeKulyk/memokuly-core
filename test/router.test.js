'use strict';
const test = require('node:test');
const assert = require('node:assert');
require('./helpers').tempHome();
const router = require('../src/router');

test('task complexity picks the model; an agent model wins', () => {
  assert.strictEqual(router.pick({ task: { complexity: 'low' } }).model, 'haiku');
  assert.strictEqual(router.pick({ task: { complexity: 'high' } }).model, 'opus');
  assert.strictEqual(router.pick({ agent: { model: 'custom-1' }, task: { complexity: 'low' } }).model, 'custom-1');
  assert.throws(() => router.pick({ agent: { model: 'bad model; rm' } }));
});

test('an exhausted model falls back to the reserve until the cooldown ends', () => {
  router.markExhausted('opus', 60 * 1000);
  const r = router.pick({ task: { complexity: 'high' } });
  assert.strictEqual(r.model, 'sonnet');
  assert.strictEqual(r.fallback, true);
  assert.deepStrictEqual(router.modelArgs('opus'), ['--model', 'sonnet']);
  assert.deepStrictEqual(router.modelArgs('haiku'), ['--model', 'haiku', '--fallback-model', 'sonnet']);
  assert.strictEqual(router.isExhausted('opus', Date.now() + 2 * 60 * 1000), false);
});

test('usage limits are recognised', () => {
  assert.strictEqual(router.usageLimited({ error: 'Error 429: Too Many Requests' }), true);
  assert.strictEqual(router.usageLimited({ error: 'SyntaxError in file' }), false);
});
