'use strict';
// Optional connection to Higgsfield (video generation) through its official command-line tool
// (github.com/higgsfield-ai/cli). The person installs it and signs in from Connections; the
// account file is kept in this app's data folder. A generation spends the person's credits,
// so it only ever starts from the person's own click on a post, after seeing the cost: agents
// can describe the video they want, never start one.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const store = require('./store');

// Pinned release and the SHA-256 of each package, so what is installed is exactly this.
const REPO = 'higgsfield-ai/cli';
const VERSION = '1.2.3';
const PACKAGES = {
  x64: { name: `hf_${VERSION}_windows_amd64.tar.gz`, hash: 'e24690776f1d438194702d1108f7f0587824023fac497c3792dfa40352fac5fd' },
  arm64: { name: `hf_${VERSION}_windows_arm64.tar.gz`, hash: '0b0c97ec8a186adc254d61529a8ff96a86022e8889a2862b3b243b97750754d6' },
};
const MODELS = ['kling3_0', 'kling3_0_turbo', 'kling2_6', 'seedance_2_5', 'seedance_2_0', 'seedance_2_0_mini', 'veo3_1', 'veo3_1_lite', 'wan2_7', 'minimax_hailuo', 'grok_video'];
const DEFAULT_MODEL = 'kling3_0';
const ASPECTS = ['9:16', '16:9', '1:1'];
const DURATION = { min: 3, max: 15 };
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const dir = () => path.join(store.home(), 'higgsfield');
const credFile = () => path.join(dir(), 'credentials.json');
function cliPath() {
  if (process.env.MEMOKULY_HF) return process.env.MEMOKULY_HF;
  const exe = process.platform === 'win32' ? 'hf.exe' : 'hf';
  const own = path.join(dir(), exe);
  if (fs.existsSync(own)) return own;
  return String(process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe)).find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}
const logged = () => fs.existsSync(credFile());

function cliEnv() {
  fs.mkdirSync(dir(), { recursive: true });
  return { ...process.env, HIGGSFIELD_CREDENTIALS_PATH: credFile(), HIGGSFIELD_CONFIG_PATH: path.join(dir(), 'config.json'), HIGGSFIELD_NO_UPDATE_CHECK: '1', HIGGSFIELD_DISABLE_TELEMETRY: '1' };
}

// Runs the tool without a shell (the prompt is one argument). Resolves { code, stdout, stderr }.
function runCli(args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const cli = cliPath();
    if (!cli) { reject(new Error('The Higgsfield tool is not installed. Install it in Connections.')); return; }
    const [cmd, full] = /\.js$/i.test(cli) ? [process.execPath, [cli, ...args]] : [cli, args]; // a .js path is a stand-in for tests
    const p = spawn(cmd, full, { windowsHide: true, env: { ...cliEnv(), ...(/\.js$/i.test(cli) && process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }, cwd: dir() });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function download(url, dest) {
  const r = await fetch(url, { headers: { 'User-Agent': 'memokuly-core' }, redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`Download failed (${r.status}).`);
  const out = fs.createWriteStream(dest);
  const hash = crypto.createHash('sha256');
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    hash.update(buf);
    if (!out.write(buf)) await new Promise((res) => out.once('drain', res));
  }
  await new Promise((res, rej) => { out.on('error', rej); out.end(res); });
  return hash.digest('hex');
}

let installing = null;
// Downloads the pinned release, checks its SHA-256 and unpacks only the program.
function install() {
  if (process.platform !== 'win32') throw new Error('Automatic install is for Windows. Elsewhere, install the "hf" tool from github.com/higgsfield-ai/cli and it is found on PATH.');
  if (!installing) {
    installing = (async () => {
      const pack = PACKAGES[process.arch === 'arm64' ? 'arm64' : 'x64'];
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memokuly-hf-'));
      try {
        const file = path.join(tmp, pack.name);
        const got = await download(`https://github.com/${REPO}/releases/download/v${VERSION}/${pack.name}`, file);
        if (got !== pack.hash) throw new Error('The downloaded file does not match the expected one (SHA-256). Nothing was installed.');
        await new Promise((resolve, reject) => {
          const p = spawn(path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe'), ['-xf', file, '-C', tmp], { windowsHide: true });
          p.on('error', reject);
          p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('Could not unpack the download.'))));
        });
        const find = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((hit, e) => hit || (e.isDirectory() ? find(path.join(d, e.name)) : /^(hf|higgsfield)\.exe$/i.test(e.name) ? path.join(d, e.name) : null), null);
        const exe = find(tmp);
        if (!exe) throw new Error('The download does not contain the program.');
        fs.mkdirSync(dir(), { recursive: true });
        fs.copyFileSync(exe, path.join(dir(), 'hf.exe'));
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    })().finally(() => { installing = null; });
  }
  return installing;
}

let loggingIn = null;
let loginProc = null;
let loginUrl = '';
// Sign-in happens in the person's browser; the tool prints the address and waits up to 5 minutes.
function login() {
  if (!cliPath()) throw new Error('Install the Higgsfield tool first.');
  if (!loggingIn) {
    loginUrl = '';
    loggingIn = new Promise((resolve, reject) => {
      const p = spawn(cliPath(), ['auth', 'login'], { windowsHide: true, env: cliEnv(), cwd: dir() });
      loginProc = p;
      let out = '';
      const read = (d) => { out += d; const m = out.match(/https:\/\/\S+/); if (m) loginUrl = m[0]; };
      p.stdout.on('data', read);
      p.stderr.on('data', read);
      const timer = setTimeout(() => p.kill(), 5 * 60 * 1000);
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', () => { clearTimeout(timer); if (logged()) resolve(); else reject(new Error('The sign-in did not finish.')); });
    }).finally(() => { loggingIn = null; loginProc = null; loginUrl = ''; });
    loggingIn.catch(() => {});
  }
  return loggingIn;
}
function logout() { if (loginProc) loginProc.kill(); fs.rmSync(credFile(), { force: true }); }

const status = () => ({ installed: !!cliPath(), installing: !!installing, logged: logged(), loggingIn: !!loggingIn, loginUrl, models: MODELS, canInstall: process.platform === 'win32' });

const parseJson = (s) => { try { return JSON.parse(s); } catch { return null; } };
function deepFind(node, keys, ok) {
  for (const key of keys) {
    const queue = [node];
    while (queue.length) {
      const n = queue.shift();
      if (!n || typeof n !== 'object') continue;
      if (!Array.isArray(n) && ok(n[key])) return n[key];
      queue.push(...Object.values(n));
    }
  }
  return undefined;
}
function jobIdOf(stdout) {
  const json = parseJson(stdout);
  const isId = (v) => typeof v === 'string' && UUID.test(v);
  const found = json && (deepFind(json, ['job_id', 'id'], isId) || deepFind(json, ['job_ids', 'ids'], (v) => Array.isArray(v) && isId(v[0])));
  if (found) return String(Array.isArray(found) ? found[0] : found);
  const m = !json && String(stdout).match(UUID);
  return m ? m[0] : '';
}
function resultOf(stdout) {
  const json = parseJson(stdout);
  const isUrl = (v) => typeof v === 'string' && v.startsWith('https://');
  const state = String((json && deepFind(json, ['status'], (v) => typeof v === 'string')) || '').toLowerCase();
  let url = json ? deepFind(json, ['result_url', 'url'], isUrl) || '' : '';
  if (!url) url = (String(stdout).match(/https:\/\/[^\s"']+\.(?:mp4|mov|webm)(?:\?[^\s"']*)?/i) || [''])[0];
  return { state, url };
}
function creditsOf(stdout) {
  const json = parseJson(stdout);
  const v = json ? deepFind(json, ['credits', 'cost', 'credits_required', 'total_credits', 'price'], (x) => typeof x === 'number' && Number.isFinite(x)) : undefined;
  return v === undefined ? null : v;
}

// A video request as an agent or the person writes it, checked and turned into tool arguments.
function spec(req = {}) {
  const prompt = String(req.prompt || '').replace(/\s+/g, ' ').trim();
  if (prompt.length < 10 || prompt.length > 2000) throw new Error('Describe the video in 10 to 2000 characters.');
  const model = req.model || DEFAULT_MODEL;
  if (!MODELS.includes(model)) throw new Error(`Unknown model: ${model}. Use one of: ${MODELS.join(', ')}.`);
  const duration = Math.round(Number(req.duration) || 5);
  if (duration < DURATION.min || duration > DURATION.max) throw new Error(`Duration goes from ${DURATION.min} to ${DURATION.max} seconds.`);
  const aspect = req.aspect || '9:16';
  if (!ASPECTS.includes(aspect)) throw new Error(`Aspect must be one of: ${ASPECTS.join(', ')}.`);
  return { prompt, model, duration, aspect, args: [model, '--prompt', prompt, '--duration', String(duration), '--aspect_ratio', aspect] };
}

const needLogin = () => { if (!logged()) throw new Error('Sign in to Higgsfield in Connections first.'); };

// What a generation would cost, in credits. Spends nothing.
async function cost(req, { run = runCli } = {}) {
  needLogin();
  const s = spec(req);
  const r = await run(['generate', 'cost', ...s.args, '--json']);
  if (r.code !== 0) throw new Error(`Higgsfield did not give a price: ${String(r.stderr || r.stdout).trim().slice(0, 200)}`);
  return creditsOf(r.stdout);
}

// Generates the video and saves it in outDir. Spends credits: call only on the person's click.
async function generate(req, outDir, { run = runCli, fetchFile = download } = {}) {
  needLogin();
  const s = spec(req);
  const created = await run(['generate', 'create', ...s.args, '--json']);
  const job = jobIdOf(created.stdout);
  if (created.code !== 0 || !job) throw new Error(`Higgsfield did not start the generation: ${String(created.stderr || created.stdout).trim().slice(0, 200)}`);
  const done = await run(['generate', 'wait', job, '--timeout', '8m', '--interval', '5s', '--quiet', '--json'], { timeoutMs: 9 * 60 * 1000 });
  const { state, url } = resultOf(done.stdout);
  if (/fail|error|cancel|nsfw|reject/.test(state)) throw new Error(`The generation ended as "${state}". Credits may have been charged.`);
  if (done.code !== 0 || !url) throw new Error(`The generation ${job} has not finished yet. It was already paid for: look for it in your Higgsfield account.`);
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `higgsfield-${job.slice(0, 8)}.mp4`);
  await fetchFile(url, file);
  return { file, job, model: s.model, duration: s.duration };
}

module.exports = { MODELS, ASPECTS, DURATION, DEFAULT_MODEL, status, install, login, logout, spec, cost, generate, jobIdOf, resultOf, creditsOf, cliPath };
