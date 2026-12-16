'use strict';
// What this machine has, asked once before planning so the plan knows it from the start
// instead of finding out task by task ("no JDK here", "Docker is installed but not running").
const { execFileSync } = require('child_process');
const fs = require('fs');

const PROBES = [
  ['Node.js', 'node', ['--version']],
  ['git', 'git', ['--version']],
  ['Java (JDK)', 'java', ['-version']],
  ['Python', 'python', ['--version']],
  ['Gradle', 'gradle', ['--version']],
  ['Docker client', 'docker', ['--version']],
];

function probe(exe, args, timeout = 5000) {
  try {
    execFileSync(exe, args, { timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' });
    return true;
  } catch { return false; }
}

let cached = null;
function facts() {
  if (cached) return cached;
  const has = [];
  const lacks = [];
  for (const [label, exe, args] of PROBES) (probe(exe, args) ? has : lacks).push(label);
  if (has.includes('Docker client')) (probe('docker', ['info'], 8000) ? has : lacks).push('a running Docker daemon');
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  (sdk && fs.existsSync(sdk) ? has : lacks).push('Android SDK');
  cached = { has, lacks };
  return cached;
}

// One paragraph for the planner.
function describe() {
  const f = facts();
  return `On this machine (${process.platform}): available: ${f.has.join(', ') || 'nothing checked'}. Not available: ${f.lacks.join(', ') || 'nothing missing'}. Plan with what is available; a tool that is missing and needed is a person task asking to allow installing it inside the project, and no task may depend on a tool that is not here.`;
}

module.exports = { facts, describe, _reset: () => { cached = null; } };
