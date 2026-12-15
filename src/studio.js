'use strict';
// The video studio of a project: a video starts as a brief (subject, context, what it should
// achieve, format, style), becomes a script (a hook and scenes, each with what is seen, what is
// said or written, and its seconds), and each scene can then be generated as a clip through
// Higgsfield. The promotion agent writes and rewrites scripts; the person edits anything, sees
// the cost of each scene and is the only one who starts a generation. A finished clip becomes
// the media of a post in the promotion queue.
//
// Kept in <home>/studio/<project>.json; clips go to <project>/.memokuly/media/.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const workspace = require('./workspace');
const higgsfield = require('./higgsfield');

const FORMATS = {
  vertical: { aspect: '9:16', name: 'Vertical (Reels, TikTok, Shorts, Stories)' },
  square: { aspect: '1:1', name: 'Square (feed)' },
  wide: { aspect: '16:9', name: 'Wide (YouTube)' },
};
const GOALS = ['awareness', 'launch', 'tutorial', 'proof', 'offer', 'behind-the-scenes'];
const MAX_SCENES = 12;
const MAX_VIDEOS = 60;

const file = (slug) => path.join(store.home(), 'studio', `${slug}.json`);
const clean = (s, n) => String(s == null ? '' : s).replace(/\r\n/g, '\n').trim().slice(0, n);
const one = (s, n) => clean(s, n).replace(/\s+/g, ' ');
const now = () => new Date().toISOString();
const EMPTY = () => ({ videos: [], next: 1 });

function load(slug) {
  const p = store.requireProject(slug);
  return { ...EMPTY(), ...store.readJsonFile(file(p.slug), {}) };
}
function change(slug, fn) {
  const p = store.requireProject(slug);
  return store.withLock('studio', () => {
    const data = { ...EMPTY(), ...store.readJsonFile(file(p.slug), {}) };
    const out = fn(data, p);
    fs.mkdirSync(path.dirname(file(p.slug)), { recursive: true });
    store.writeAtomic(file(p.slug), JSON.stringify(data, null, 2));
    return out;
  });
}
const videoOf = (d, id) => { const v = d.videos.find((x) => x.id === String(id)); if (!v) throw new Error(`Video not found: ${id}`); return v; };
const sceneOf = (v, n) => { const s = v.scenes[Number(n) - 1]; if (!s) throw new Error(`Video ${v.id} has no scene ${n}.`); return s; };

// The brief: what the video is about and what it is for.
function saveVideo(slug, b = {}, by = 'user') {
  const title = one(b.title, 120);
  const subject = clean(b.subject, 1200);
  if (!title) throw new Error('Give the video a title.');
  if (subject.length < 10) throw new Error('Say what the video is about (at least a sentence).');
  const format = FORMATS[b.format] ? b.format : 'vertical';
  const model = b.model || higgsfield.DEFAULT_MODEL;
  if (!higgsfield.MODELS.includes(model)) throw new Error(`Unknown model: ${model}.`);
  return change(slug, (d) => {
    let v = b.id ? videoOf(d, b.id) : null;
    if (!v) {
      if (d.videos.length >= MAX_VIDEOS) throw new Error(`There are already ${MAX_VIDEOS} videos. Delete old ones first.`);
      v = { id: `v${d.next}`, scenes: [], hook: '', caption: '', created_by: by, created_at: now() };
      d.next += 1;
      d.videos.push(v);
    }
    Object.assign(v, {
      title, subject, context: clean(b.context, 2000), goal: GOALS.includes(b.goal) ? b.goal : 'awareness', audience: clean(b.audience, 600),
      style: clean(b.style, 500), cta: one(b.cta, 200), format, model, seconds: Math.min(120, Math.max(5, Math.round(Number(b.seconds) || 20))), updated_at: now(),
    });
    return v;
  });
}

function scene(s = {}, keep = {}) {
  const visual = clean(s.visual, 700);
  if (visual.length < 10) throw new Error('Each scene needs what is seen, in at least a sentence.');
  const seconds = Math.round(Number(s.seconds) || 5);
  if (seconds < higgsfield.DURATION.min || seconds > higgsfield.DURATION.max) throw new Error(`A scene lasts from ${higgsfield.DURATION.min} to ${higgsfield.DURATION.max} seconds.`);
  // A rewritten picture is a different clip: the old one no longer belongs to the scene.
  const same = keep.visual === visual && keep.seconds === seconds;
  return { visual, narration: clean(s.narration, 500), text: one(s.text, 160), seconds, clip: same ? keep.clip || null : null, job: same ? keep.job || null : null };
}

// The script: written by the agent or by the person. Clips of scenes that did not change are kept.
function setScript(slug, id, b = {}, by = 'user') {
  if (!Array.isArray(b.scenes) || !b.scenes.length) throw new Error('A script needs at least one scene.');
  if (b.scenes.length > MAX_SCENES) throw new Error(`At most ${MAX_SCENES} scenes.`);
  return change(slug, (d) => {
    const v = videoOf(d, id);
    v.scenes = b.scenes.map((s, i) => scene(s, v.scenes[i] || {}));
    if (b.hook !== undefined) v.hook = clean(b.hook, 300);
    if (b.caption !== undefined) v.caption = clean(b.caption, 2200);
    Object.assign(v, { scripted_by: by, scripted_at: now(), updated_at: now() });
    return v;
  });
}

function saveScene(slug, id, n, b = {}) {
  return change(slug, (d) => {
    const v = videoOf(d, id);
    if (n === 'new') { if (v.scenes.length >= MAX_SCENES) throw new Error(`At most ${MAX_SCENES} scenes.`); v.scenes.push(scene(b)); } else { sceneOf(v, n); v.scenes[Number(n) - 1] = scene(b, v.scenes[Number(n) - 1]); }
    v.updated_at = now();
    return v;
  });
}
function removeScene(slug, id, n) { return change(slug, (d) => { const v = videoOf(d, id); sceneOf(v, n); v.scenes.splice(Number(n) - 1, 1); return v; }); }
function removeVideo(slug, id) { return change(slug, (d) => { videoOf(d, id); d.videos = d.videos.filter((x) => x.id !== String(id)); }); }

// What is sent to the video model for one scene: the scene itself plus the look of the whole video.
function specOf(v, s) {
  return higgsfield.spec({ prompt: [s.visual, v.style ? `Style: ${v.style}` : '', s.text ? `On-screen text: "${s.text}"` : ''].filter(Boolean).join(' '), duration: s.seconds, aspect: FORMATS[v.format].aspect, model: v.model });
}

async function sceneCost(slug, id, n, deps) { const v = videoOf(load(slug), id); return higgsfield.cost(specOf(v, sceneOf(v, n)), deps); }

const generating = new Set();
const errors = new Map();
// Spends the person's credits: called only from the person's own click.
async function generateScene(slug, id, n, deps = {}) {
  const p = store.requireProject(slug);
  const v = videoOf(load(p.slug), id);
  const s = sceneOf(v, n);
  const k = `${p.slug}:${v.id}:${n}`;
  if (generating.has(k)) throw new Error('This scene is already being generated.');
  generating.add(k);
  errors.delete(k);
  try {
    const out = await higgsfield.generate(specOf(v, s), path.join(workspace.root(p), 'media'), deps);
    change(p.slug, (d) => { const x = sceneOf(videoOf(d, id), n); if (x.visual === s.visual && x.seconds === s.seconds) Object.assign(x, { clip: out.file, job: out.job, generated_at: now() }); });
    return out.file;
  } catch (e) { errors.set(k, e.message); throw e; } finally { generating.delete(k); }
}

// A generated clip becomes a post waiting for the person, with the video's caption.
function toPost(slug, id, n, account) {
  const v = videoOf(load(slug), id);
  const s = sceneOf(v, n);
  if (!s.clip || !fs.existsSync(s.clip)) throw new Error('Generate this scene first.');
  return require('./marketing').addPost(slug, { account, type: v.format === 'vertical' ? 'reel' : 'video', caption: v.caption || v.hook || v.title, media: s.clip, idea: `Video ${v.id}, scene ${n}: ${v.title}` }, 'user');
}

function state(slug) {
  const p = store.requireProject(slug);
  return {
    formats: Object.entries(FORMATS).map(([id, f]) => ({ id, name: f.name })), goals: GOALS, models: higgsfield.MODELS, limits: { ...higgsfield.DURATION, scenes: MAX_SCENES },
    videos: load(p.slug).videos.slice().reverse().map((v) => ({
      ...v, total: v.scenes.reduce((sum, s) => sum + s.seconds, 0),
      scenes: v.scenes.map((s, i) => ({ ...s, clip_name: s.clip ? path.basename(s.clip) : null, generating: generating.has(`${p.slug}:${v.id}:${i + 1}`), error: errors.get(`${p.slug}:${v.id}:${i + 1}`) || null })),
    })),
  };
}

// ---------- what the promotion agent may call ----------
const tools = {
  brief(ctx, { video }, p) {
    const v = videoOf(load(p.slug), video);
    return { id: v.id, title: v.title, subject: v.subject, context: v.context, goal: v.goal, audience: v.audience, style: v.style, call_to_action: v.cta, format: FORMATS[v.format].name, target_seconds: v.seconds,
      limits: { scenes: MAX_SCENES, scene_seconds: `${higgsfield.DURATION.min}-${higgsfield.DURATION.max}` }, current_script: v.scenes.length ? { hook: v.hook, caption: v.caption, scenes: v.scenes.map((s) => ({ visual: s.visual, narration: s.narration, text: s.text, seconds: s.seconds })) } : null };
  },
  write(ctx, { video, hook, caption, scenes }, p) {
    const v = setScript(p.slug, video, { hook, caption, scenes }, ctx.agent || 'user');
    return `Script of ${v.id} saved: ${v.scenes.length} scene(s), ${v.scenes.reduce((sum, s) => sum + s.seconds, 0)} seconds. The person reviews it and decides what to generate.`;
  },
};

// What the agent is asked when the person wants a script (or a rewrite) for a video.
const scriptRequest = (v, note) => `Write the script of video ${v.id} ("${v.title}"). Call video_brief with video "${v.id}" first, read the project so the script is true to it, then save it with write_video_script.${note ? ` The person asks: ${one(note, 600)}` : ''}`;

module.exports = { FORMATS, GOALS, MAX_SCENES, load, saveVideo, setScript, saveScene, removeScene, removeVideo, specOf, sceneCost, generateScene, toPost, state, tools, scriptRequest, videoOf };
