'use strict';
// The person's Android phone over a USB cable (adb). Only execFile, never a shell on this
// machine, and a closed list of actions: read the screen, tap, swipe, type, a few keys, open an
// app, copy a media file and hand it to an app's share screen. No uninstall, no wipe, no free
// command. Every action is written to <home>/phone-actions.jsonl.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const store = require('./store');

// Networks the app knows how to open: Android package and what the share screen accepts.
const APPS = {
  instagram: { name: 'Instagram', pkg: 'com.instagram.android' },
  tiktok: { name: 'TikTok', pkg: 'com.zhiliaoapp.musically' },
  youtube: { name: 'YouTube', pkg: 'com.google.android.youtube' },
  x: { name: 'X', pkg: 'com.twitter.android' },
  threads: { name: 'Threads', pkg: 'com.instagram.barcelona' },
  facebook: { name: 'Facebook', pkg: 'com.facebook.katana' },
  linkedin: { name: 'LinkedIn', pkg: 'com.linkedin.android' },
  whatsapp: { name: 'WhatsApp', pkg: 'com.whatsapp' },
  'whatsapp-business': { name: 'WhatsApp Business', pkg: 'com.whatsapp.w4b' },
  telegram: { name: 'Telegram', pkg: 'org.telegram.messenger' },
  reddit: { name: 'Reddit', pkg: 'com.reddit.frontpage' },
  pinterest: { name: 'Pinterest', pkg: 'com.pinterest' },
  kwai: { name: 'Kwai', pkg: 'com.kwai.video' },
};

function adbPath() {
  if (process.env.MEMOKULY_ADB) return process.env.MEMOKULY_ADB;
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const local = process.env.LOCALAPPDATA || '';
  const fixed = [
    path.join(store.home(), 'tools', 'platform-tools', exe),
    path.join(local, 'Android', 'Sdk', 'platform-tools', exe),
    'C:\\tools\\android\\sdk\\platform-tools\\adb.exe',
    path.join(local, 'Microsoft', 'WinGet', 'Links', exe),
    path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', exe),
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', exe),
  ];
  // winget unpacks it under its own Packages folder and only changes PATH for new shells.
  try {
    const packs = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    for (const d of fs.readdirSync(packs)) if (/^Google\.PlatformTools/i.test(d)) fixed.push(path.join(packs, d, 'platform-tools', exe));
  } catch { /* no winget packages */ }
  const onPath = String(process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, exe));
  return [...fixed, ...onPath].find((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
}

function run(args, { binary = false, timeout = 60000 } = {}) {
  const adb = adbPath();
  if (!adb) return Promise.reject(new Error('adb is not installed. Install it with: winget install Google.PlatformTools'));
  return new Promise((resolve, reject) => {
    // A .js path is a stand-in adb used by the tests.
    const [cmd, full] = /\.js$/i.test(adb) ? [process.execPath, [adb, ...args]] : [adb, args];
    const env = /\.js$/i.test(adb) && process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env;
    execFile(cmd, full, { cwd: os.homedir(), timeout, maxBuffer: 64 * 1024 * 1024, encoding: binary ? 'buffer' : 'utf8', windowsHide: true, env }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`adb ${args.find((a) => !a.startsWith('-') && a !== args[1]) || args[0]} failed: ${String(stderr || err.message).trim().slice(0, 300)}`));
      return resolve(stdout);
    });
  });
}

function parseDevices(out) {
  return String(out).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^List of devices|^\* daemon/.test(l)).map((l) => {
    const m = l.match(/^(\S+)\s+(\S+)\s*(.*)$/);
    if (!m) return null;
    const model = (m[3].match(/model:(\S+)/) || [])[1] || '';
    return { serial: m[1], state: m[2], model: model.replace(/_/g, ' ') };
  }).filter(Boolean);
}
const devices = async () => parseDevices(await run(['devices', '-l'], { timeout: 15000 }));

// Chooses the phone. No phone or an unauthorized one gives a message the person can act on.
async function pick(serial) {
  const list = await devices();
  if (!list.length) throw new Error('No phone connected. Plug in the USB cable and turn on USB debugging.');
  let d;
  if (serial) {
    d = list.find((x) => x.serial === serial);
    if (!d) throw new Error(`Phone ${serial} is not connected. Connected: ${list.map((x) => x.serial).join(', ')}.`);
  } else {
    const on = list.filter((x) => x.state !== 'offline');
    const pool = on.length ? on : list;
    if (pool.length > 1) throw new Error(`There are ${pool.length} phones (${pool.map((x) => x.serial).join(', ')}): choose one in Connections.`);
    d = pool[0];
  }
  if (d.state === 'unauthorized') throw new Error('The phone has not allowed this computer: accept "Allow USB debugging" on its screen and try again.');
  if (d.state !== 'device') throw new Error(`The phone is ${d.state}: reconnect the cable.`);
  return d.serial;
}

async function status() {
  if (!adbPath()) return { adb: false, devices: [], error: null };
  try { return { adb: true, devices: await devices(), error: null }; } catch (e) { return { adb: true, devices: [], error: e.message }; }
}

function log(action, data) {
  try { fs.appendFileSync(path.join(store.ensure(), 'phone-actions.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), action, ...data })}\n`); } catch { /* the log never stops an action */ }
}

async function screenshot(serial) {
  const s = await pick(serial);
  const buf = await run(['-s', s, 'exec-out', 'screencap', '-p'], { binary: true });
  if (!buf.length || buf[0] !== 0x89) throw new Error('The phone did not return a picture (is the screen locked?).');
  return buf;
}

function parseUi(xml) {
  const un = (v) => String(v || '').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#10;/g, ' ').replace(/&amp;/g, '&');
  const out = [];
  for (const m of String(xml).matchAll(/<node\b[^>]*>/g)) {
    const at = (n) => (m[0].match(new RegExp(`\\s${n}="([^"]*)"`)) || [])[1];
    const b = (at('bounds') || '').match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    const text = un(at('text'));
    const label = un(at('content-desc'));
    const clickable = at('clickable') === 'true';
    if (!b || (!text && !label && !clickable)) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
    out.push({ text, label, clickable, id: (at('resource-id') || '').split('/').pop(), x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) });
  }
  return out;
}

// What is on the screen, as a list of things with their text and where to tap them.
async function readScreen(serial) {
  const s = await pick(serial);
  const out = String(await run(['-s', s, 'shell', 'uiautomator dump /sdcard/mk-ui.xml >/dev/null 2>&1; cat /sdcard/mk-ui.xml; rm -f /sdcard/mk-ui.xml']));
  const i = out.indexOf('<?xml');
  if (i < 0) throw new Error('The phone did not return its screen (locked, or a video is playing?).');
  const items = parseUi(out.slice(i));
  log('read_screen', { serial: s, items: items.length });
  return items;
}

const coord = (v, name) => { const n = Math.round(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 10000) throw new Error(`Bad coordinate ${name}: ${v}`); return String(n); };

async function tap(serial, x, y) {
  const a = [coord(x, 'x'), coord(y, 'y')];
  const s = await pick(serial);
  await run(['-s', s, 'shell', 'input', 'tap', ...a]);
  log('tap', { serial: s, x: +a[0], y: +a[1] });
}

async function swipe(serial, x1, y1, x2, y2, ms) {
  const a = [coord(x1, 'x1'), coord(y1, 'y1'), coord(x2, 'x2'), coord(y2, 'y2')];
  const d = Math.min(5000, Math.max(50, Math.round(Number(ms) || 300)));
  const s = await pick(serial);
  await run(['-s', s, 'shell', 'input', 'swipe', ...a, String(d)]);
  log('swipe', { serial: s, from: [+a[0], +a[1]], to: [+a[2], +a[3]], ms: d });
}

// adb shell joins its arguments into one command line on the phone, so text goes either as
// plain characters with nothing a shell would read, or as base64 to the ADBKeyboard app (the
// only way to type accents and emoji over the cable).
const PLAIN = /^[A-Za-z0-9 .,:!?@#_+=/()-]+$/;
const KEYBOARD = 'com.android.adbkeyboard';
async function typeText(serial, text) {
  const t = String(text == null ? '' : text);
  if (!t.length || t.length > 2200) throw new Error('The text is empty or longer than 2200 characters.');
  const s = await pick(serial);
  if (PLAIN.test(t)) await run(['-s', s, 'shell', 'input', 'text', `'${t.replace(/ /g, '%s')}'`]);
  else {
    const has = String(await run(['-s', s, 'shell', 'pm', 'list', 'packages', KEYBOARD]));
    if (!has.includes(`package:${KEYBOARD}`)) throw new Error('This text has accents, emoji or line breaks, which need the ADBKeyboard app on the phone (github.com/senzhk/ADBKeyBoard). Without it, type only plain letters, numbers and . , : ! ? @ # _ + = / ( ) -');
    await run(['-s', s, 'shell', 'ime', 'set', `${KEYBOARD}/.AdbIME`]);
    await run(['-s', s, 'shell', 'am', 'broadcast', '-a', 'ADB_INPUT_B64', '--es', 'msg', Buffer.from(t, 'utf8').toString('base64')]);
  }
  log('type', { serial: s, length: t.length }); // the text itself stays out of the log
}

const KEYS = { BACK: 4, HOME: 3, ENTER: 66, APP_SWITCH: 187, WAKEUP: 224, DEL: 67, TAB: 61 };
async function key(serial, name) {
  const k = String(name || '').toUpperCase();
  if (!KEYS[k]) throw new Error(`Key not allowed: ${name}. Use: ${Object.keys(KEYS).join(', ')}.`);
  const s = await pick(serial);
  await run(['-s', s, 'shell', 'input', 'keyevent', String(KEYS[k])]);
  log('key', { serial: s, key: k });
}

const PKG = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const pkgOf = (app) => {
  const known = APPS[String(app || '').toLowerCase()];
  const pkg = known ? known.pkg : String(app || '');
  if (!PKG.test(pkg)) throw new Error(`Unknown app: ${app}. Known: ${Object.keys(APPS).join(', ')}, or an Android package name.`);
  return pkg;
};

async function openApp(serial, app) {
  const pkg = pkgOf(app);
  const s = await pick(serial);
  const out = String(await run(['-s', s, 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']));
  if (/No activities found/i.test(out)) throw new Error(`${app} is not installed on the phone.`);
  log('open_app', { serial: s, pkg });
}

const MEDIA = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4' };
const mediaType = (file) => MEDIA[path.extname(String(file)).toLowerCase()] || null;
const shq = (t) => `'${String(t).replace(/'/g, "'\\''")}'`;

// Copies a picture or video to the phone's gallery (Pictures/Memokuly or Movies/Memokuly).
async function pushMedia(serial, file) {
  const type = mediaType(file);
  if (!type) throw new Error(`Only pictures and videos go to the phone (${Object.keys(MEDIA).join(' ')}).`);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`File not found: ${file}`);
  const name = `${Date.now()}-${path.basename(file).replace(/[^A-Za-z0-9._-]/g, '_').slice(-60)}`;
  const dest = `/sdcard/${type.startsWith('video') ? 'Movies' : 'Pictures'}/Memokuly/${name}`;
  const s = await pick(serial);
  await run(['-s', s, 'shell', 'mkdir', '-p', path.posix.dirname(dest)]);
  await run(['-s', s, 'push', path.resolve(file), dest], { timeout: 300000 });
  await run(['-s', s, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}`]);
  log('push_media', { serial: s, dest });
  return { dest, type };
}

// Opens an app's own "new post" screen with the media (and the text, where the app accepts it)
// already attached, through Android's share. The person's account in that app is used as it is.
async function share(serial, { app, dest, type, text = '' }) {
  const pkg = pkgOf(app);
  const s = await pick(serial);
  let stream = [];
  if (dest) {
    if (!/^\/sdcard\/(Pictures|Movies)\/Memokuly\/[A-Za-z0-9._-]+$/.test(dest)) throw new Error('Share only media copied to the phone by push_media.');
    const table = String(type).startsWith('video') ? 'video' : 'images';
    let id = null;
    for (let i = 0; i < 6 && !id; i++) { // the gallery takes a moment to index a new file
      const out = String(await run(['-s', s, 'shell', `content query --uri content://media/external/${table}/media --projection _id --where ${shq(`_data='${dest}'`)}`]));
      id = (out.match(/_id=(\d+)/) || [])[1] || null;
      if (!id) await new Promise((r) => setTimeout(r, 700));
    }
    if (!id) throw new Error('The phone has not indexed the media yet. Try again in a few seconds.');
    stream = ['--eu', 'android.intent.extra.STREAM', `content://media/external/${table}/media/${id}`, '--grant-read-uri-permission'];
  }
  const t = String(text || '').slice(0, 2200);
  const cmd = ['am', 'start', '-a', 'android.intent.action.SEND', '-t', dest ? type : 'text/plain', ...stream, ...(t ? ['--es', 'android.intent.extra.TEXT', shq(t)] : []), '-p', pkg].join(' ');
  const out = String(await run(['-s', s, 'shell', cmd]));
  if (/Error|unable to resolve/i.test(out)) throw new Error(`${app} did not open its share screen: ${out.trim().slice(0, 200)}`);
  log('share', { serial: s, pkg, dest: dest || null, text: t.length });
}

module.exports = { APPS, adbPath, parseDevices, parseUi, devices, pick, status, screenshot, readScreen, tap, swipe, typeText, key, openApp, pushMedia, share, mediaType, KEYS };
