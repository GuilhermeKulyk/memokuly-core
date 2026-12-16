'use strict';
// The panel behind the app: what the screen shows (projects, board, inbox, running agents,
// approvals, chat) and what it can do, as plain functions over the same modules the command
// line uses. The app window (app/main.js) calls them directly; `serve` offers the same page
// over HTTP on the loopback address for use in a browser tab. Orchestrators started here run
// inside this process, and heavy commands their agents try show up as approvals.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const store = require('./store');
const missions = require('./missions');
const orchestrator = require('./orchestrator');
const workspace = require('./workspace');
const journal = require('./journal');
const tools = require('./tools');
const chat = require('./chat');
const marketing = require('./marketing');
const phone = require('./phone');
const usage = require('./usage');
const higgsfield = require('./higgsfield');
const studio = require('./studio');
const pilot = require('./pilot');
const brief = require('./brief');
const { createGuard, commandOf, NO_RULE } = require('./guard');

// What makes a folder look like a project, for the list of folders found on the machine.
const MARKERS = ['package.json', 'pyproject.toml', 'requirements.txt', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'composer.json', 'Gemfile', 'pubspec.yaml', 'index.html'];
const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);
function kindOf(dir) {
  try {
    if (fs.existsSync(path.join(dir, '.git'))) return 'git';
    if (MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return 'code';
  } catch { /* unreadable: just a folder */ }
  return 'folder';
}
// The folders directly inside a root (and the root itself when it is a project), projects first.
function scan(root) {
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && !SKIP.has(d.name)).map((d) => d.name); } catch { return null; }
  const rank = { git: 0, code: 1, folder: 2 };
  const found = names.map((name) => ({ name, path: path.join(root, name), kind: kindOf(path.join(root, name)) }))
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name)).slice(0, 300);
  if (kindOf(root) !== 'folder') found.unshift({ name: path.basename(root), path: root, kind: kindOf(root) });
  return found;
}

const PAGE = path.join(__dirname, '..', 'ui', 'index.html');
const MAX_BODY = 256 * 1024;

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch { /* the address is printed anyway */ }
}

// The panel: the state the screen shows and the actions it can take. engine is only for tests
// and demos; by default the real agents run.
async function createPanel({ engine = null, config = {} } = {}) {
  const runs = new Map(); // slug -> { handle, live: Map(mission -> what it is doing) }
  const ended = new Map(); // slug -> how the last run ended
  const approvals = new Map(); // id -> request waiting for the person
  const rules = () => (store.readJson('settings.json', {}).rules || []).filter((r) => r && r.project && r.command);
  const saveRules = (list) => store.writeJson('settings.json', { ...store.readJson('settings.json', {}), rules: list });

  const guard = createGuard({
    policy: orchestrator.guardPolicy(),
    onAsk: (req) => {
      const m = missions.get(String(req.key || '').replace(/^mission:/, ''));
      const known = commandOf(req.command);
      const rule = known && known.kind !== NO_RULE && m ? known.command : null;
      // A command the person allowed for good in this project is answered without asking again.
      if (rule && rules().some((r) => r.project === m.project && r.command === rule)) {
        journal.append(store.getProject(m.project), 'rule.allowed', { command: rule, agent: m.agent, task: m.task });
        setImmediate(() => guard.answer(req.id, true));
        return;
      }
      approvals.set(req.id, { id: req.id, kind: req.kind, command: String(req.command).slice(0, 2000), agent: m ? m.agent : null, project: m ? m.project : null, task: m ? m.task : null, rule });
    },
    onCancel: (id) => approvals.delete(id),
  });
  await guard.start();

  function start(slug, planOnly = false) {
    if (runs.has(slug)) throw new Error('This project is already running.');
    const live = new Map();
    const emit = (ev) => {
      if (ev.type === 'mission.dispatched') live.set(ev.mission, { mission: ev.mission, agent: ev.agent, task: ev.task, kind: ev.kind, text: 'starting' });
      const cur = ev.mission && live.get(ev.mission);
      if (!cur) return;
      if (ev.type === 'round') cur.text = `round ${ev.n} · ${ev.model}`;
      else if (ev.type === 'progress' && ev.event.type === 'tool') cur.tool = ev.event.name;
      else if (ev.type === 'notice') cur.text = ev.text.slice(0, 120);
      else if (ev.type === 'round_end') { cur.text = `${ev.round.status || 'no report'}: ${(ev.round.done || ev.round.error || '').slice(0, 160)}`; cur.tool = null; }
    };
    const handle = orchestrator.run(slug, { emit, guardPipe: guard.pipe, watch: !planOnly, planOnly, config, ...(engine ? { engine } : {}) });
    runs.set(slug, { handle, live });
    ended.delete(slug);
    handle.done
      .then((end) => ended.set(slug, { status: end.status, at: new Date().toISOString() }), (e) => ended.set(slug, { status: 'error', error: e.message, at: new Date().toISOString() }))
      .finally(() => runs.delete(slug));
  }

  function projectState(p) {
    const exists = !!p.path && fs.existsSync(p.path);
    const s = orchestrator.status(p.slug);
    const run = runs.get(p.slug);
    const open = new Set(s.running.map((m) => m.mission));
    const ticket = (id) => store.ticketId(p, { id });
    return {
      slug: p.slug, name: p.name, path: p.path, exists, git: exists && workspace.gitMode(p), goal: p.goal || '', verify: p.verify || '', setup: p.setup || '',
      marketing: mkSummary(p.slug), auto: pilot.projectOn(p.slug),
      config: orchestrator.config(p), state: s.state, progress: s.progress, counts: s.tasks, tokens: s.tokens, fresh: s.fresh, decisions: s.decisions,
      orchestrating: !!run, elsewhere: !run && !!s.orchestrator, ended: ended.get(p.slug) || null,
      branch: exists && workspace.gitMode(p) ? workspace.integrationBranch(p) : null,
      running: s.running.map((m) => ({ ...m, task: m.task ? ticket(m.task) : null, ...((run && run.live.get(m.mission)) || {}), ...(m.task ? { task: ticket(m.task) } : {}) })).filter((m) => open.has(m.mission)),
      inbox: s.inbox,
      tasks: p.tasks.map((t) => ({
        id: ticket(t.id), title: t.title, body: t.body, status: t.status, complexity: t.complexity, owner: t.owner, role: t.role || 'dev',
        after: (t.depends_on || []).map(ticket), acceptance: t.acceptance || [], needs: t.needs || null, attempts: t.attempts || 0, returns: t.returns || 0,
        merged: t.merged === true, branch: t.branch || null, comments: t.comments.slice(-12),
      })),
      events: exists ? journal.read(p, { limit: 200 }).reverse() : [],
    };
  }

  // Project folders: places on the machine where the person keeps projects. The panel lists
  // what is inside them so a project is added with one click instead of a typed path.
  const roots = () => (store.readJson('settings.json', {}).roots || []).filter((r) => typeof r === 'string');
  const saveRoots = (list) => store.writeJson('settings.json', { ...store.readJson('settings.json', {}), roots: list });
  let scanned = { at: 0, list: [] };
  function rootsState(projects) {
    if (Date.now() - scanned.at > 4000) scanned = { at: Date.now(), list: roots().map((r) => ({ path: r, found: scan(r) })) };
    const taken = (dir) => projects.some((p) => p.path && store.samePath(p.path, dir));
    return scanned.list.map((r) => ({ path: r.path, exists: r.found !== null, found: (r.found || []).filter((f) => !taken(f.path)) }));
  }

  // The phone is asked in the background, so the screen never waits for the cable.
  let phoneState = { at: 0, busy: false, value: { adb: !!phone.adbPath(), devices: [], error: null } };
  function phoneNow() {
    if (!phoneState.busy && Date.now() - phoneState.at > 4000) {
      phoneState.busy = true;
      phone.status().then((value) => { phoneState = { at: Date.now(), busy: false, value }; }, () => { phoneState.busy = false; phoneState.at = Date.now(); });
    }
    return { ...phoneState.value, chosen: store.readJson('settings.json', {}).phone || null };
  }
  marketing.recover();
  const run = (extra) => ({ guardPipe: guard.pipe, ...(engine ? { engine } : {}), ...extra });
  const mkSummary = (slug) => {
    const d = marketing.load(slug);
    const weekAgo = Date.now() - pilot.WEEK_MS;
    return { accounts: d.accounts.length, waiting: d.posts.filter((x) => x.status === 'waiting').length, approved: d.posts.filter((x) => x.status === 'approved').length,
      frequency: d.profile.frequency || 0, week: d.posts.filter((x) => Date.parse(x.created_at) > weekAgo && x.status !== 'rejected').length, busy: marketing.isBusy(slug) };
  };

  // Where a brand-new project is created unless the person chooses another place: the first
  // project folder, or Documents.
  function newBase() {
    const first = roots().find((r) => fs.existsSync(r));
    if (first) return first;
    const docs = path.join(os.homedir(), 'Documents');
    return fs.existsSync(docs) ? docs : os.homedir();
  }
  // A new project from nothing: a new folder with a README, as a git repository with one commit
  // so agents can work in parallel from the start.
  function createProject(b) {
    const name = String(b.name || '').trim();
    if (!name) throw new Error('Give the project a name.');
    const folder = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, '-').replace(/^\.+|\.+$/g, '').slice(0, 60);
    if (!folder) throw new Error('The name needs letters or numbers.');
    const parent = path.resolve(String(b.parent || '').trim() || newBase());
    if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) throw new Error(`Folder not found: ${parent}`);
    const dir = path.join(parent, folder);
    if (fs.existsSync(dir)) throw new Error(`There is already a folder named "${folder}" there. Choose another name, or add it as an existing project.`);
    if (store.listProjects().some((p) => p.slug === store.slugify(name))) throw new Error('There is already a project with this name.');
    fs.mkdirSync(dir);
    const goal = String(b.goal || '').trim();
    fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n${goal ? `\n${goal}\n` : ''}`);
    try {
      const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', windowsHide: true });
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      try { git('commit', '-q', '-m', 'Start'); } catch { git('-c', 'user.name=Memokuly', '-c', 'user.email=memokuly@localhost', 'commit', '-q', '-m', 'Start'); }
    } catch { /* without git the project still works, one agent at a time */ }
    scanned.at = 0;
    return store.addProject({ name, path: dir, goal }).slug;
  }

  // Everything that waits for the person, in every project, in one list: what the home screen
  // shows and what becomes a desktop notification.
  function pending(projects) {
    const out = [];
    for (const a of approvals.values()) out.push({ id: `approval:${a.id}`, slug: a.project, project: a.project || '', kind: 'approval', text: a.command.slice(0, 160), tab: 'board' });
    for (const p of projects) {
      for (const i of p.inbox) out.push({ id: `${p.slug}:${i.task || 'project'}:${i.kind}`, slug: p.slug, project: p.name, kind: i.kind, text: [i.task, i.title || i.text].filter(Boolean).join(' · ').slice(0, 200), tab: 'board' });
      if (p.marketing.waiting) out.push({ id: `${p.slug}:posts:${p.marketing.waiting}`, slug: p.slug, project: p.name, kind: 'posts', count: p.marketing.waiting, text: '', tab: 'promo' });
      if (p.marketing.approved) out.push({ id: `${p.slug}:publish:${p.marketing.approved}`, slug: p.slug, project: p.name, kind: 'publish', count: p.marketing.approved, text: '', tab: 'promo' });
      if (!p.goal && p.exists) out.push({ id: `${p.slug}:goal`, slug: p.slug, project: p.name, kind: 'goal', text: '', tab: 'board' });
    }
    return out;
  }

  // The pilot's round: look at everything, do the next obvious thing in each project.
  let held = null;
  function tick(now = Date.now()) {
    if (!pilot.isOn()) { held = null; return []; }
    const projects = snapshot(store.listProjects().map(projectState));
    let memory = pilot.forget(pilot.loadMemory(), projects);
    const plan = pilot.decide({ projects, usage: usage.peek() }, memory, now);
    return apply(plan, memory, now);
  }
  // What the pilot looks at in each project.
  function snapshot(list) {
    return list.map((p) => ({
      slug: p.slug, exists: p.exists, goal: p.goal, state: p.state, auto: p.auto, running: p.orchestrating || p.elsewhere, tasks: p.tasks.length,
      openTasks: p.tasks.filter((x) => ['todo', 'doing', 'review'].includes(x.status) && !x.needs).length, blocked: p.inbox.some((i) => i.scope === 'project'),
      endedAt: p.ended ? p.ended.at : null, endedStatus: p.ended ? p.ended.status : null, marketing: p.marketing,
    }));
  }
  function apply(plan, memory, now) {
    if (plan.held && plan.held !== held) pilot.log({ action: 'hold', reason: plan.held });
    held = plan.held;
    const done = [];
    for (const a of plan.actions) {
      try {
        if (a.type === 'start') start(a.slug, false);
        else if (a.type === 'draft') marketing.start(a.slug, 'draft', run({ request: a.request }));
        memory = pilot.remember(memory, a, now);
        pilot.log({ action: a.type, slug: a.slug, reason: a.reason });
        done.push(a);
      } catch (e) { memory = pilot.remember(memory, a, now); pilot.log({ action: 'error', slug: a.slug, reason: `${a.type}: ${e.message}` }); }
    }
    pilot.saveMemory(memory);
    return done;
  }
  const pilotTimer = setInterval(() => { try { tick(); } catch (e) { pilot.log({ action: 'error', reason: e.message }); } }, 30000);
  pilotTimer.unref();

  const state = () => {
    const base = baseState();
    const known = brief.loadKnown();
    const marked = brief.stamp(pending(base.projects), known);
    brief.saveKnown(marked.known, known);
    // What the pilot would do now. With the pilot off these are suggestions the person can take with one click.
    const shot = snapshot(base.projects);
    const plan = pilot.decide({ projects: shot, usage: base.usage }, pilot.forget(pilot.loadMemory(), shot));
    const posts = Object.fromEntries(base.projects.map((p) => [p.slug, marketing.load(p.slug).posts]));
    return { ...base, pending: marked.list, brief: brief.build({ projects: base.projects, pending: marked.list, posts }),
      pilot: { on: pilot.isOn(), held: pilot.isOn() ? held : plan.held, log: pilot.recent(14), next: plan.actions.map((a) => ({ type: a.type, slug: a.slug, reason: a.reason, request: a.request || '' })) } };
  };
  const baseState = () => ({
    newBase: newBase(),
    usage: usage.peek(), phone: phoneNow(), higgsfield: { ...higgsfield.status(), error: connectError },
    roots: rootsState(store.listProjects()),
    projects: store.listProjects().map(projectState),
    agents: store.listAgents().map((a) => ({ id: a.id, name: a.name, engine: a.engine, model: a.model, roles: store.rolesOf(a), parallel: a.parallel || 1 })),
    approvals: [...approvals.values()], rules: rules(),
  });

  // POST routes. Each returns a short message or nothing; errors become { error }.
  const actions = {
    'projects': (b) => {
      if (!b.path || !fs.existsSync(b.path) || !fs.statSync(b.path).isDirectory()) throw new Error(`Folder not found: ${b.path || '(empty)'}`);
      if (store.listProjects().some((p) => p.path && store.samePath(p.path, b.path))) throw new Error('This folder is already a project.');
      // The name defaults to the folder's; a second folder with the same name gets a number.
      const base = String(b.name || '').trim() || path.basename(path.resolve(b.path)) || 'project';
      const used = new Set(store.listProjects().map((p) => p.slug));
      let name = base;
      for (let n = 2; used.has(store.slugify(name)); n++) name = `${base} ${n}`;
      return store.addProject({ name, path: b.path, prefix: b.prefix || null, goal: b.goal || '', verify: b.verify || null, setup: b.setup || null }).slug;
    },
    'projects-new': (b) => createProject(b),
    'roots-add': (b) => {
      if (!b.path || !fs.existsSync(b.path) || !fs.statSync(b.path).isDirectory()) throw new Error(`Folder not found: ${b.path || '(empty)'}`);
      const dir = path.resolve(b.path);
      if (!roots().some((r) => store.samePath(r, dir))) saveRoots([...roots(), dir]);
      scanned.at = 0;
    },
    'roots-remove': (b) => { saveRoots(roots().filter((r) => !store.samePath(r, String(b.path || '')))); scanned.at = 0; },
    'set': (b, slug) => { for (const [k, v] of Object.entries(b.values || {})) orchestrator.configure(slug, k, v); },
    'tasks': (b, slug) => tools.addTask({ agent: 'user' }, { project: slug, title: b.title, body: b.body, complexity: b.complexity || 'medium', depends_on: b.after || [], acceptance: b.acceptance || [], priority: b.priority }),
    'start': (b, slug) => start(slug, false),
    'plan': (b, slug) => { if (!store.requireProject(slug).goal) throw new Error('Write a goal first.'); start(slug, true); },
    'stop': (b, slug) => {
      const run = runs.get(slug);
      if (run) run.handle.stop(); else workspace.requestStop(store.requireProject(slug));
    },
    'answer': (b, slug) => orchestrator.answer(slug, b.task, b.text, 'user', { all: b.all === true }),
    'decision-add': (b, slug) => orchestrator.addDecision(slug, b.text, 'user'),
    'decision-remove': (b, slug) => { orchestrator.removeDecision(slug, b.text); },
    'resume': (b, slug) => orchestrator.resume(slug),
    'approve': (b, slug) => tools.approveTask({ agent: 'user' }, { project: slug, task: b.task, result: b.text || 'Checked by hand.' }),
    'return': (b, slug) => tools.returnTask({ agent: 'user' }, { project: slug, task: b.task, reason: b.text }),
    'comment': (b, slug) => tools.commentTask({ agent: 'user' }, { project: slug, task: b.task, text: b.text }),
    'chat': (b, slug) => { chat.send(slug, b.text, { guardPipe: guard.pipe, ...(engine ? { engine } : {}) }); },
    'chat-stop': (b, slug) => { chat.stop(slug); },
    'chat-reset': (b, slug) => chat.reset(slug),
    // Promotion: profile, accounts and the queue of posts. Publishing starts only here, from the person.
    'mk-profile': (b, slug) => { marketing.saveProfile(slug, b); },
    'mk-account': (b, slug) => { marketing.saveAccount(slug, b); },
    'mk-account-remove': (b, slug) => { marketing.removeAccount(slug, b.id); },
    'mk-post': (b, slug) => { marketing.addPost(slug, b, 'user'); },
    'mk-edit': (b, slug) => { marketing.edit(slug, b.post, b); },
    'mk-remove': (b, slug) => { marketing.removePost(slug, b.post); },
    'mk-decide': (b, slug) => { marketing.decide(slug, b.post, b.decision, b.note); },
    'mk-draft': (b, slug) => { marketing.start(slug, 'draft', run({ request: b.request })); },
    'mk-publish': (b, slug) => { marketing.start(slug, 'publish', run({ post: b.post })); },
    'mk-stop': (b, slug) => { marketing.stop(slug); },
    'mk-video-cost': async (b, slug) => ({ data: { credits: await marketing.videoCost(slug, b.post) } }),
    'mk-video': (b, slug) => { marketing.generateVideo(slug, b.post).catch((e) => { videoErrors.set(`${slug}:${b.post}`, e.message); }); },
    'phone-select': (b) => { store.writeJson('settings.json', { ...store.readJson('settings.json', {}), phone: b.serial || null }); },
    'phone-shot': async () => ({ data: { png: (await phone.screenshot(store.readJson('settings.json', {}).phone || null)).toString('base64') } }),
    'usage-refresh': async () => { usage._reset(); await usage.fetchUsage(); },
    'hf-install': () => { higgsfield.install().catch((e) => { connectError = e.message; }); },
    'hf-login': () => { higgsfield.login().catch((e) => { connectError = e.message; }); },
    'hf-logout': () => { higgsfield.logout(); },
    'pilot': (b) => { pilot.configure({ on: b.on === true }); pilot.log({ action: b.on === true ? 'on' : 'off', reason: 'by the person' }); if (b.on === true) setTimeout(() => { try { tick(); } catch { /* next round */ } }, 50); },
    'pilot-project': (b, slug) => { pilot.configure({ project: store.requireProject(slug).slug, projectOn: b.on === true }); },
    // The video studio: brief, script, scenes; generating a clip is always the person's click.
    'vid-save': (b, slug) => { studio.saveVideo(slug, b); },
    'vid-remove': (b, slug) => { studio.removeVideo(slug, b.video); },
    'vid-script': (b, slug) => { marketing.start(slug, 'script', run({ request: studio.scriptRequest(studio.videoOf(studio.load(slug), b.video), b.note) })); },
    'vid-scene': (b, slug) => { studio.saveScene(slug, b.video, b.n, b); },
    'vid-scene-remove': (b, slug) => { studio.removeScene(slug, b.video, b.n); },
    'vid-cost': async (b, slug) => ({ data: { credits: await studio.sceneCost(slug, b.video, b.n) } }),
    'vid-generate': (b, slug) => { studio.generateScene(slug, b.video, b.n).catch(() => { /* shown on the scene */ }); },
    'vid-post': (b, slug) => { studio.toPost(slug, b.video, b.n, b.account); },
    'approval': (b) => {
      const a = approvals.get(Number(b.id));
      if (a && b.always === true && b.allow === true && a.rule && a.project && !rules().some((r) => r.project === a.project && r.command === a.rule)) saveRules([...rules(), { project: a.project, command: a.rule, at: new Date().toISOString() }]);
      guard.answer(Number(b.id), b.allow === true); approvals.delete(Number(b.id));
    },
    'rule-remove': (b) => { saveRules(rules().filter((r) => !(r.project === b.project && r.command === b.command))); },
  };

  const videoErrors = new Map();
  let connectError = null;
  function marketingState(slug) {
    const s = marketing.state(slug);
    s.studio = studio.state(slug);
    for (const x of s.posts) { x.generating = marketing.isGenerating(slug, x.id); x.video_error = videoErrors.get(`${slug}:${x.id}`) || null; if (x.generating) videoErrors.delete(`${slug}:${x.id}`); }
    return s;
  }

  // One entry point for both fronts (the app window over IPC, the browser page over HTTP):
  // call('state') and call('chat/<project>') read; call('<action>/<project>', body) acts.
  function call(route, body = null) {
    const [name, ...rest] = String(route).split('/');
    const slug = rest.length ? decodeURIComponent(rest.join('/')) : null;
    if (body === null || body === undefined) {
      if (name === 'state') return state();
      if (name === 'chat' && slug) return chat.state(slug);
      if (name === 'marketing' && slug) return marketingState(store.requireProject(slug).slug);
      throw new Error('not found');
    }
    if (!Object.prototype.hasOwnProperty.call(actions, name)) throw new Error('not found');
    const done = (out) => ({ ok: true, message: typeof out === 'string' ? out : null, ...(out && out.data ? { data: out.data } : {}) });
    const out = actions[name](body, slug);
    return out && typeof out.then === 'function' ? out.then(done) : done(out);
  }

  return {
    call, tick,
    async close() {
      clearInterval(pilotTimer);
      try { chat.stop(chat.HOME); } catch { /* nothing running */ }
      for (const p of store.listProjects()) { try { chat.stop(p.slug); marketing.stop(p.slug); } catch { /* nothing running */ } }
      for (const run of runs.values()) run.handle.stop();
      await Promise.allSettled([...runs.values()].map((r) => r.handle.done));
      await guard.stop();
    },
  };
}

// The same panel as a page in a browser tab, for machines without the app window.
// It listens only on the loopback address, checks the Host header (so another site cannot
// reach it through DNS tricks) and requires a token that only the served page knows.
async function serve({ port = 4477, open = false, engine = null, config = {} } = {}) {
  const panel = await createPanel({ engine, config });
  const token = crypto.randomBytes(16).toString('hex');
  const send = (res, code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const host = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(res, 403, { error: 'forbidden' });
    const url = new URL(req.url, `http://${host}`);
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, fs.readFileSync(PAGE, 'utf8').replace('__TOKEN__', token), 'text/html; charset=utf-8');
    if (!url.pathname.startsWith('/api/') || req.headers['x-token'] !== token) return send(res, 403, { error: 'forbidden' });
    const route = url.pathname.slice('/api/'.length);
    if (req.method === 'GET') {
      try { return send(res, 200, panel.call(route)); } catch (e) { return send(res, e.message === 'not found' ? 404 : 400, { error: e.message }); }
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > MAX_BODY) req.destroy(); });
    req.on('end', () => {
      const fail = (e) => send(res, e.message === 'not found' ? 404 : 400, { error: e.message });
      try { return Promise.resolve(panel.call(route, raw ? JSON.parse(raw) : {})).then((out) => send(res, 200, out), fail); } catch (e) { return fail(e); }
    });
    return undefined;
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  if (open) openBrowser(url);
  return {
    url, token, port: server.address().port,
    async close() {
      await panel.close();
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    },
  };
}

module.exports = { createPanel, serve };
