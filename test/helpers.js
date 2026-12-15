'use strict';
// Every test file runs in its own process with its own temporary data folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

function tempHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-test-'));
  process.env.AGENT_ORCHESTRATOR_HOME = path.join(root, 'home');
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

module.exports = { tempHome };
