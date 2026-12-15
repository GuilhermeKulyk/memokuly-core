'use strict';
// Promotion of a project: who it is for and how it speaks (profile), where it is published
// (accounts, as they are signed in on the person's phone), and the queue of posts.
//
// The rule of the queue: nothing is published without the person. An agent with the role
// "marketing" drafts posts; each one waits until the person approves it, asks for a change or
// refuses it; and publishing an approved post starts only from the person's click, on the
// person's phone over the cable, by the same agent with the phone tools. Those tools work only
// while that one post is being published.
//
// Kept in <home>/marketing/<project>.json. No password is ever stored: the phone is already
// signed in to each account.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const router = require('./router');
const workspace = require('./workspace');
const phone = require('./phone');
const higgsfield = require('./higgsfield');
const studio = require('./studio');

const TYPES = ['image', 'video', 'reel', 'story', 'carousel', 'text'];
const STATUS = ['waiting', 'approved', 'change', 'rejected', 'publishing', 'posted', 'failed'];
const MAX_WAITING = 40;
const MAX_PHONE_ACTIONS = 90;

const file = (slug) => path.join(store.home(), 'marketing', `${slug}.json`);
const clean = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, n);
const one = (s, n) => clean(s, n).replace(/\s+/g, ' ');
const list = (v, n = 12, len = 60) => (Array.isArray(v) ? v : String(v || '').split(/[,;\n]/)).map((x) => one(x, len)).filter(Boolean).slice(0, n);
const now = () => new Date().toISOString();
const EMPTY = () => ({ profile: {}, accounts: [], posts: [], next: 1, last: null });

function load(slug) {
  const p = store.requireProject(slug);
  return { ...EMPTY(), ...store.readJsonFile(file(p.slug), {}) };
}
// App and MCP server are different processes: read, change and write under one lock.
function change(slug, fn) {
  const p = store.requireProject(slug);
  return store.withLock('marketing', () => {
    const data = { ...EMPTY(), ...store.readJsonFile(file(p.slug), {}) };
    const out = fn(data, p);
    fs.mkdirSync(path.dirname(file(p.slug)), { recursive: true });
    store.writeAtomic(file(p.slug), JSON.stringify(data, null, 2));
    return out;
  });
}

function saveProfile(slug, v = {}) {
  return change(slug, (d) => {
    d.profile = {
      about: clean(v.about, 1500), audience: clean(v.audience, 800), tone: clean(v.tone, 400), language: one(v.language, 40),
      pillars: list(v.pillars), hashtags: list(v.hashtags, 30, 40).map((h) => (h.startsWith('#') ? h : `#${h}`).replace(/\s+/g, '')),
      avoid: clean(v.avoid, 600), link: one(v.link, 300), cta: one(v.cta, 200), frequency: Math.min(21, Math.max(0, Math.round(Number(v.frequency) || 0))),
    };
    return d.profile;
  });
}

function saveAccount(slug, v = {}) {
  const network = String(v.network || '').toLowerCase();
  if (!phone.APPS[network]) throw new Error(`Unknown network: ${v.network}. Use one of: ${Object.keys(phone.APPS).join(', ')}.`);
  const handle = one(v.handle, 80).replace(/^@+/, '');
  if (!handle) throw new Error('Write the account name (the @).');
  const types = list(v.types, 6, 20).filter((t) => TYPES.includes(t));
  return change(slug, (d) => {
    let acc = v.id ? d.accounts.find((a) => a.id === v.id) : null;
    if (!acc) {
      if (d.accounts.some((a) => a.network === network && a.handle.toLowerCase() === handle.toLowerCase())) throw new Error('This account is already registered.');
      acc = { id: `a${(d.accounts.reduce((m, a) => Math.max(m, Number(a.id.slice(1)) || 0), 0)) + 1}` };
      d.accounts.push(acc);
    }
    Object.assign(acc, { network, handle, types: types.length ? types : ['image', 'video'], notes: clean(v.notes, 400) });
    return acc;
  });
}

function removeAccount(slug, id) {
  return change(slug, (d) => {
    if (d.posts.some((p) => p.account === id && ['approved', 'publishing'].includes(p.status))) throw new Error('This account has an approved post waiting to be published.');
    d.accounts = d.accounts.filter((a) => a.id !== id);
  });
}

const postOf = (d, id) => { const p = d.posts.find((x) => x.id === String(id)); if (!p) throw new Error(`Post not found: ${id}`); return p; };

function mediaOf(p, value) {
  if (!value) return null;
  const f = path.resolve(p.path || '.', String(value));
  if (!phone.mediaType(f)) throw new Error('Media must be a picture or a video file.');
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error(`Media file not found: ${f}`);
  return f;
}

function fill(d, p, post, v) {
  const acc = d.accounts.find((a) => a.id === v.account || `${a.network}:${a.handle}`.toLowerCase() === String(v.account || '').toLowerCase().replace(':@', ':'));
  if (!acc) throw new Error(`Unknown account: ${v.account || '(none)'}. Registered: ${d.accounts.map((a) => `${a.id} (${a.network}:@${a.handle})`).join(', ') || 'none'}.`);
  const type = TYPES.includes(v.type) ? v.type : 'image';
  const caption = clean(v.caption, 2200);
  if (!caption && type === 'text') throw new Error('A text post needs its text.');
  let video = null;
  if (v.video_prompt) { const s = higgsfield.spec(typeof v.video_prompt === 'string' ? { prompt: v.video_prompt } : v.video_prompt); video = { prompt: s.prompt, model: s.model, duration: s.duration, aspect: s.aspect }; }
  let when = null;
  if (v.scheduled_at) { const t = new Date(v.scheduled_at); if (Number.isNaN(t.getTime())) throw new Error('scheduled_at must be a date and time.'); when = t.toISOString(); }
  Object.assign(post, {
    account: acc.id, network: acc.network, type, caption, hashtags: list(v.hashtags, 30, 40).map((h) => (h.startsWith('#') ? h : `#${h}`).replace(/\s+/g, '')),
    idea: clean(v.idea, 600), media: mediaOf(p, v.media) || post.media || null, video, scheduled_at: when, updated_at: now(),
  });
  return post;
}

// A draft from an agent or the person. It always starts waiting for the person.
function addPost(slug, v = {}, by = 'user') {
  return change(slug, (d, p) => {
    if (d.posts.filter((x) => x.status === 'waiting').length >= MAX_WAITING) throw new Error(`There are already ${MAX_WAITING} posts waiting for the person. Wait for them to be reviewed.`);
    const post = fill(d, p, { id: `p${d.next}`, status: 'waiting', note: '', result: null, created_by: by, created_at: now() }, v);
    d.next += 1;
    d.posts.push(post);
    return post;
  });
}

// An agent rewrites a post the person asked to change; it goes back to waiting.
function revisePost(slug, id, v = {}) {
  return change(slug, (d, p) => {
    const post = postOf(d, id);
    if (!['change', 'waiting'].includes(post.status)) throw new Error(`Post ${post.id} is ${post.status}: only a post waiting or sent back for a change can be rewritten.`);
    fill(d, p, post, { account: post.account, type: post.type, caption: post.caption, hashtags: post.hashtags, idea: post.idea, scheduled_at: post.scheduled_at, ...v });
    post.status = 'waiting';
    return post;
  });
}

// The person's decision. Only the app calls this.
function decide(slug, id, decision, note = '') {
  const to = { approve: 'approved', change: 'change', reject: 'rejected' }[decision];
  if (!to) throw new Error('Decide with approve, change or reject.');
  return change(slug, (d) => {
    const post = postOf(d, id);
    if (!['waiting', 'approved', 'change', 'failed'].includes(post.status)) throw new Error(`Post ${post.id} is ${post.status}.`);
    if (to === 'change' && !clean(note, 600)) throw new Error('Say what should change.');
    Object.assign(post, { status: to, note: clean(note, 600), decided_at: now() });
    return post;
  });
}

function edit(slug, id, v = {}) {
  return change(slug, (d, p) => {
    const post = postOf(d, id);
    if (['publishing', 'posted'].includes(post.status)) throw new Error(`Post ${post.id} is ${post.status}.`);
    if (v.caption !== undefined) post.caption = clean(v.caption, 2200);
    if (v.media !== undefined) post.media = v.media ? mediaOf(p, v.media) : null;
    post.updated_at = now();
    return post;
  });
}

function removePost(slug, id) {
  return change(slug, (d) => {
    if (postOf(d, id).status === 'publishing') throw new Error('This post is being published.');
    d.posts = d.posts.filter((x) => x.id !== String(id));
  });
}

const needsMedia = (post) => post.type !== 'text';
function begin(slug, id) {
  return change(slug, (d) => {
    const post = postOf(d, id);
    if (!['approved', 'failed'].includes(post.status) || (post.status === 'failed' && !post.decided_at)) throw new Error(`Post ${post.id} is ${post.status}: only an approved post is published.`);
    if (needsMedia(post) && !post.media) throw new Error('This post needs a picture or a video first.');
    if (d.posts.some((x) => x.status === 'publishing')) throw new Error('Another post is being published. One at a time.');
    Object.assign(post, { status: 'publishing', result: null, started_at: now() });
    return post;
  });
}

function report(slug, id, { ok, link = '', note = '' } = {}) {
  return change(slug, (d) => {
    const post = postOf(d, id);
    if (post.status !== 'publishing') throw new Error(`Post ${post.id} is not being published.`);
    Object.assign(post, { status: ok ? 'posted' : 'failed', result: { link: one(link, 300), note: clean(note, 600), at: now() } });
    return post;
  });
}

// ---------- what the agent may call (through the MCP server) ----------
const isPerson = (ctx) => !ctx.agent || ctx.agent === 'user';
function projectOf(ctx, ref) {
  const m = /^(?:marketing|publish|chat):([^:]+)/.exec(ctx.key || '');
  if (m) return store.requireProject(m[1]);
  if (ref) return store.requireProject(ref);
  throw new Error('Name the project.');
}
function marketer(ctx) {
  if (isPerson(ctx)) return;
  const a = store.getAgent(ctx.agent);
  if (!a || !store.rolesOf(a).includes('marketing')) throw new Error('Only an agent with the role "marketing" does this.');
}
// The phone answers only to the agent publishing one post the person approved and sent.
const actions = new Map();
function publishing(ctx) {
  const m = /^publish:([^:]+):(p\d+)$/.exec(ctx.key || '');
  if (!m) throw new Error('The phone is used only while publishing a post the person approved.');
  marketer(ctx);
  const post = postOf(load(m[1]), m[2]);
  if (post.status !== 'publishing') throw new Error(`Post ${post.id} is ${post.status}: stop using the phone.`);
  const n = (actions.get(ctx.key) || 0) + 1;
  actions.set(ctx.key, n);
  if (n > MAX_PHONE_ACTIONS) throw new Error(`More than ${MAX_PHONE_ACTIONS} phone actions for one post. Stop and report_post with ok false and what blocked you.`);
  return { slug: m[1], post, serial: store.readJson('settings.json', {}).phone || null };
}

const brief = (d, p) => ({
  project: { name: p.name, goal: p.goal || '', folder: p.path },
  profile: d.profile,
  accounts: d.accounts.map((a) => ({ id: a.id, network: a.network, handle: `@${a.handle}`, types: a.types, notes: a.notes })),
  posts: d.posts.slice(-30).map((x) => ({ id: x.id, account: x.account, type: x.type, status: x.status, caption: x.caption.slice(0, 160), note: x.note || undefined, scheduled_at: x.scheduled_at || undefined })),
  video: higgsfield.status().logged ? { models: higgsfield.MODELS, aspects: higgsfield.ASPECTS, seconds: higgsfield.DURATION } : null,
});

const tools = {
  brief(ctx, { project } = {}) { marketer(ctx); const p = projectOf(ctx, project); return brief(load(p.slug), p); },
  draft(ctx, { project, ...v }) { marketer(ctx); const p = projectOf(ctx, project); const post = addPost(p.slug, v, ctx.agent || 'user'); return `Post ${post.id} drafted for ${post.network}. It waits for the person's approval.`; },
  revise(ctx, { project, post, ...v }) { marketer(ctx); const p = projectOf(ctx, project); const out = revisePost(p.slug, post, v); return `Post ${out.id} rewritten. It waits for the person again.`; },
  videoBrief(ctx, { project, video }) { marketer(ctx); return studio.tools.brief(ctx, { video }, projectOf(ctx, project)); },
  videoWrite(ctx, { project, ...v }) { marketer(ctx); return studio.tools.write(ctx, v, projectOf(ctx, project)); },
  report(ctx, { ok, link, note }) { const { slug, post } = publishing(ctx); report(slug, post.id, { ok: ok === true, link, note }); actions.delete(ctx.key); return ok ? `Post ${post.id} recorded as published.` : `Post ${post.id} recorded as failed.`; },
  async screen(ctx) { const { serial } = publishing(ctx); return (await phone.readScreen(serial)).slice(0, 160).map((i) => `${i.x},${i.y} ${i.clickable ? '[tap] ' : ''}${[i.text, i.label && i.label !== i.text ? `(${i.label})` : '', i.id ? `#${i.id}` : ''].filter(Boolean).join(' ')}`).join('\n') || '(nothing readable on the screen)'; },
  async screenshot(ctx) { const { serial } = publishing(ctx); return phone.screenshot(serial); },
  async tap(ctx, { x, y }) { const { serial } = publishing(ctx); await phone.tap(serial, x, y); return 'Tapped.'; },
  async swipe(ctx, { x1, y1, x2, y2, ms }) { const { serial } = publishing(ctx); await phone.swipe(serial, x1, y1, x2, y2, ms); return 'Swiped.'; },
  async type(ctx, { text }) { const { serial } = publishing(ctx); await phone.typeText(serial, text); return 'Typed.'; },
  async key(ctx, { key }) { const { serial } = publishing(ctx); await phone.key(serial, key); return 'Pressed.'; },
  async open(ctx) { const { serial, post } = publishing(ctx); await phone.openApp(serial, post.network); return `${phone.APPS[post.network].name} opened.`; },
  // Media and text are the post's own: the agent cannot send anything else to the phone.
  async share(ctx, { with_caption = true } = {}) {
    const { serial, post } = publishing(ctx);
    let pushed = {};
    if (post.media) pushed = await phone.pushMedia(serial, post.media);
    await phone.share(serial, { app: post.network, dest: pushed.dest, type: pushed.type, text: with_caption ? fullCaption(post) : '' });
    return `${phone.APPS[post.network].name} opened on its share screen${post.media ? ' with the media attached' : ''}. Read the screen to continue.`;
  },
};
const fullCaption = (post) => [post.caption, post.hashtags.join(' ')].filter(Boolean).join('\n\n');

// ---------- the agent's turns: drafting and publishing ----------
const turns = new Map(); // slug -> { kind, post, partial, tool, handle }
const agentFor = () => store.listAgents().find((a) => store.rolesOf(a).includes('marketing')) || null;

function systemPrompt(agent, p, kind, post, acc) {
  const base = `You are ${agent.name}, responsible for promoting the project "${p.name}" (folder: ${p.path}) inside Memokuly. You do not change project files.`;
  if (kind !== 'publish') return [base,
    'Your job now: draft posts for the person to approve. Call marketing_brief first: it has the profile (audience, tone, content pillars, what to avoid), the registered accounts and the posts already in the queue.',
    'Read the project (README, recent changes, what was just finished) so every post says something true and specific about it. Never invent features, numbers, testimonials or results.',
    'Write each post for its network and account: the length, format and habits of that network, in the profile\'s language and tone, with the call to action and link when they fit. Vary the content pillars and do not repeat posts already in the queue.',
    'Create each one with draft_post. For a picture or video that already exists in the project, pass its path as media. For a video that should be generated, describe it in video_prompt (only when the brief says video is available): the person decides whether to pay for it. Otherwise describe in "idea" the picture or video the person should provide.',
    'When asked for a video script: call video_brief for the subject, context, goal, format and limits, then save it with write_video_script. Open with a hook that earns the first two seconds. Each scene has "visual" (one self-contained shot a video model can generate: who or what, where, the action, camera and light; no text in the picture unless asked), "narration" (what is said), "text" (short words on screen) and "seconds". Stay near the target length, end on the call to action, and write the caption that goes with the video.',
    'A post marked "change" has the person\'s note: rewrite it with revise_post. Nothing you draft is published: the person approves each post.',
    'Finish with a short summary, in the person\'s language, of what you drafted and what you still need from them.'].join('\n');
  return [base,
    `Your job now: publish ONE post the person approved, on the person's phone, which is connected by cable. Post ${post.id} for ${phone.APPS[post.network].name}, account @${acc ? acc.handle : '?'}, type ${post.type}.`,
    `Caption (exactly this, do not rewrite it):\n${fullCaption(post) || '(no caption)'}`,
    'How: 1) phone_share opens the app on its new-post screen with the media and caption already attached. 2) phone_screen lists what is on the screen with the coordinates to tap; use phone_screenshot when the list is not enough. 3) Check that the app is on the right account; if it is on another one, switch to the right one only if it is already signed in. 4) Follow the app\'s steps (next, choose feed/reel/story as the post type asks). If the caption field is empty, tap it and phone_type the caption. 5) Tap the final publish button. 6) Confirm on the screen that it was published.',
    'Rules: touch only what publishing this post needs. Never type a password or a code, never accept a purchase, a permission for contacts or location, or a change of settings. If the app asks to sign in, shows a captcha or a verification, is not installed, or anything unexpected blocks you, stop.',
    'Always end with report_post: ok true only when you saw the post published (with its link if the screen shows one), otherwise ok false with what blocked you. Then answer the person in one or two sentences, in their language.'].join('\n');
}

function state(slug) {
  const p = store.requireProject(slug);
  const d = load(p.slug);
  const turn = turns.get(p.slug);
  const agent = agentFor();
  return {
    agent: agent ? { id: agent.id, name: agent.name } : null, profile: d.profile, accounts: d.accounts,
    posts: d.posts.slice().reverse().map((x) => ({ ...x, media_name: x.media ? path.basename(x.media) : null })),
    busy: turn ? { kind: turn.kind, post: turn.post || null, text: turn.partial.slice(-300), tool: turn.tool } : null, last: d.last,
    networks: Object.entries(phone.APPS).map(([id, a]) => ({ id, name: a.name })), types: TYPES,
  };
}

function start(slug, kind, { engine = require('./engine'), guardPipe = null, post: postId = null, request = '' } = {}) {
  const p = store.requireProject(slug);
  if (!p.path || !fs.existsSync(p.path)) throw new Error('The project folder does not exist.');
  if (turns.has(p.slug)) throw new Error('The promotion agent is busy with this project. Wait for it to finish.');
  const agent = agentFor();
  if (!agent) throw new Error('No agent has the role "marketing".');
  const d = load(p.slug);
  if (kind !== 'script' && !d.accounts.length) throw new Error('Register at least one account first.');
  let post = null;
  let prompt;
  if (kind === 'publish') {
    post = begin(p.slug, postId);
    prompt = `Publish post ${post.id} now.`;
  } else {
    const fix = d.posts.filter((x) => x.status === 'change').map((x) => x.id);
    prompt = [one(request, 1500) || `Draft the next posts for this project${d.profile.frequency ? ` (the plan is ${d.profile.frequency} per week)` : ''}.`, fix.length ? `Also rewrite the posts sent back for a change: ${fix.join(', ')}.` : ''].filter(Boolean).join(' ');
  }
  const acc = post ? d.accounts.find((a) => a.id === post.account) : null;
  const runId = kind === 'publish' ? `publish-${post.id}` : 'marketing';
  const ws = workspace.prepareRun(p, agent, runId);
  const turn = { kind, post: post ? post.id : null, partial: '', tool: null, handle: null };
  const emit = (ev) => { if (ev.type === 'delta' || ev.type === 'message') turn.partial = ev.text; else if (ev.type === 'tool') turn.tool = ev.name; };
  turns.set(p.slug, turn);
  const route = router.pick({ agent, mode: 'chat' });
  const done = (async () => {
    let text = '';
    let error = null;
    try {
      turn.handle = engine.run({
        agent, key: kind === 'publish' ? `publish:${p.slug}:${post.id}` : `marketing:${p.slug}`, cwd: p.path, system: systemPrompt(agent, p, kind, post, acc), prompt,
        session: null, model: route.model, effort: route.effort, guardPipe, runDir: ws.runDir, addDirs: [ws.agentDir], env: ws.env,
      }, emit);
      const result = await turn.handle.done;
      if (result.stopped) error = 'Stopped.';
      else if (result.error) error = String(result.error).slice(0, 600);
      text = result.answer || turn.partial || '';
    } catch (e) { error = e.message; } finally {
      // A publish turn that ended without a report did not confirm the post: it counts as failed.
      if (post && postOf(load(p.slug), post.id).status === 'publishing') report(p.slug, post.id, { ok: false, note: error || 'The agent stopped without confirming the post was published. Check the phone before trying again.' });
      change(p.slug, (data) => { data.last = { at: now(), kind, post: post ? post.id : null, text: clean(text, 2000), error }; });
      turns.delete(p.slug);
      workspace.finishRun(p, agent, runId);
    }
  })();
  return { done };
}

function stop(slug) {
  const turn = turns.get(store.requireProject(slug).slug);
  if (turn && turn.handle) turn.handle.stop();
  return !!turn;
}

// A publish interrupted by closing the app leaves the post "publishing": at start it becomes failed.
function recover() {
  for (const p of store.listProjects()) {
    if (turns.has(p.slug) || !fs.existsSync(file(p.slug))) continue;
    change(p.slug, (d) => { for (const x of d.posts) if (x.status === 'publishing') Object.assign(x, { status: 'failed', result: { link: '', note: 'Interrupted. Check the phone before trying again.', at: now() } }); });
  }
}

// The person pays for a video: cost first, then generate on a second, explicit call.
async function videoCost(slug, id) { const post = postOf(load(slug), id); if (!post.video) throw new Error('This post has no video request.'); return higgsfield.cost(post.video); }
const generating = new Set();
async function generateVideo(slug, id, deps = {}) {
  const p = store.requireProject(slug);
  const post = postOf(load(p.slug), id);
  if (!post.video) throw new Error('This post has no video request.');
  const k = `${p.slug}:${post.id}`;
  if (generating.has(k)) throw new Error('This video is already being generated.');
  generating.add(k);
  try {
    const out = await higgsfield.generate(post.video, path.join(workspace.root(p), 'media'), deps);
    change(p.slug, (d) => { const x = postOf(d, id); x.media = out.file; x.video = { ...x.video, job: out.job, generated_at: now() }; });
    return out.file;
  } finally { generating.delete(k); }
}

module.exports = { TYPES, STATUS, load, saveProfile, saveAccount, removeAccount, addPost, revisePost, decide, edit, removePost, begin, report, tools, state, start, stop, recover, agentFor, videoCost, generateVideo, isGenerating: (slug, id) => generating.has(`${slug}:${id}`), isBusy: (slug) => turns.has(slug), fullCaption, systemPrompt };
