'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
require('./helpers').tempHome();
const engine = require('../src/engine');

const agent = { id: 'dev', name: 'Developer', engine: 'claude', fullAccess: false };

test('claude command writes a per-run config with the guard', () => {
  const c = engine.claudeCommand({ agent, key: 'm1-r1', system: 'Be brief.', prompt: 'Hi', model: 'haiku', effort: 'low', cwd: process.cwd() });
  assert.ok(c.args.includes('--permission-prompt-tool'));
  const mcp = JSON.parse(fs.readFileSync(c.args[c.args.indexOf('--mcp-config') + 1], 'utf8'));
  assert.deepStrictEqual(Object.keys(mcp.mcpServers), ['orchestrator', 'guard']);
  const settings = JSON.parse(fs.readFileSync(c.args[c.args.indexOf('--settings') + 1], 'utf8'));
  assert.strictEqual(settings.disableAllHooks, true);
  assert.ok(settings.permissions.ask.length > 0);
  assert.strictEqual(JSON.parse(c.stdin).message.content[0].text, 'Hi');
});

test('codex command moves a huge system prompt to stdin', () => {
  const small = engine.codexCommand({ agent, key: 'k', system: 'short', prompt: 'p', cwd: process.cwd() });
  assert.ok(small.args.some((a) => a.startsWith('developer_instructions=')));
  const big = engine.codexCommand({ agent, key: 'k', system: 'x'.repeat(engine.COMMAND_LINE_LIMIT + 10), prompt: 'p', cwd: process.cwd() });
  assert.ok(!big.args.some((a) => a.startsWith('developer_instructions=')));
  assert.match(big.stdin, /^<system_instructions>/);
});

test('arguments reach a Windows .cmd shim unchanged', { skip: process.platform !== 'win32' }, async () => {
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly core shim & co '));
  fs.writeFileSync(path.join(dir, 'echo.js'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  fs.writeFileSync(path.join(dir, 'agent.cmd'), '@ECHO off\r\nnode "%~dp0\\echo.js" %*\r\n');
  const args = ['--mcp-config', path.join(dir, 'a b', 'mcp.json'), 'mcp_servers.x.args=["C:\\\\dir with space\\\\s.js","--agent","dev"]', 'a&b|c', '100%', 'x^y', 'trailing\\', ''];
  const child = engine.start(path.join(dir, 'agent'), args, { windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => child.on('close', r));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepStrictEqual(JSON.parse(out), args);
});
