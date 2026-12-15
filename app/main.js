'use strict';
// The desktop app: one native window showing ui/index.html from disk. There is no server and
// no address: the page calls the core in this process through the two functions the preload
// script exposes. Started by `memokuly-core app` or by the desktop shortcut.
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, Menu, Notification, dialog, ipcMain, shell } = require('electron');
const store = require('../src/store');
const { createPanel } = require('../src/ui');

// Everything the app keeps (window state, cache) stays in the data folder, next to the board.
app.setPath('userData', path.join(store.ensure(), 'app-data'));
app.setName('Memokuly');
app.setAppUserModelId('Memokuly');

let win = null;
let panel = null;
let closing = false;

// A fake engine for the demo, so the whole app can be tried without real agents.
const engine = process.env.MEMOKULY_APP_ENGINE ? require(path.resolve(process.env.MEMOKULY_APP_ENGINE)) : null;

async function open() {
  Menu.setApplicationMenu(null);
  panel = await createPanel({ engine });
  ipcMain.handle('memokuly:call', async (event, route, body) => {
    try { return await panel.call(route, body); } catch (e) { return { error: e.message }; }
  });
  ipcMain.handle('memokuly:pick-folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle('memokuly:pick-media', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Media', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', 'mov', 'webm', 'm4v'] }] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 620, title: 'Memokuly', backgroundColor: '#121214', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // The page never navigates anywhere, and links open in the real browser.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.once('ready-to-show', () => win.show());
  await win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));

  // What starts to need the person becomes a desktop notification; clicking it opens the place.
  const seen = new Set();
  const reminded = new Map();
  let first = true;
  let briefDay = new Date().toDateString();
  const show = (title, body, to) => {
    const n = new Notification({ title, body: body.slice(0, 220) });
    n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('memokuly:goto', to); } });
    n.show();
  };
  const words = { question: 'has a question', escalation: 'needs a decision', review: 'has a review for you', blocked: 'is blocked', posts: 'has posts to approve', publish: 'has posts ready to publish', approval: 'An agent wants to run a command', goal: 'needs a goal' };
  setInterval(() => {
    let list;
    let state;
    try { state = panel.call('state'); list = state.pending; } catch { return; }
    const quiet = !Notification.isSupported() || (win && win.isFocused());
    // Once a day, from 8 in the morning: the brief.
    const today = new Date();
    if (today.toDateString() !== briefDay && today.getHours() >= 8) {
      briefDay = today.toDateString();
      const b = state.brief.totals;
      if (!quiet && (b.waiting || b.finished || b.posted)) show('Memokuly · today', `${b.waiting} waiting for you · ${b.finished} piece(s) of work finished · ${b.posted} post(s) published since yesterday`, { home: true });
    }
    // What has waited for hours is said again, once a day per item.
    for (const item of list) {
      if (!item.late || quiet || Date.now() - (reminded.get(item.id) || 0) < 24 * 60 * 60 * 1000) continue;
      reminded.set(item.id, Date.now());
      if (!first) show(`Memokuly · ${item.project || 'still waiting'}`, [`Still waiting for you: ${item.project} ${words[item.kind] || 'needs you'}`, item.text].filter(Boolean).join(': '), { slug: item.slug, tab: item.tab });
    }
    for (const item of list) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (first || item.kind === 'goal' || !Notification.isSupported() || (win && win.isFocused())) continue;
      const n = new Notification({ title: item.kind === 'approval' ? 'Memokuly' : `Memokuly · ${item.project}`, body: [item.kind === 'approval' ? words.approval : `${item.project} ${words[item.kind] || 'needs you'}`, item.text].filter(Boolean).join(': ').slice(0, 220) });
      n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('memokuly:goto', { slug: item.slug, tab: item.tab }); } });
      n.show();
    }
    first = false;
  }, 8000).unref();

  // For checking the app without a person: save a picture of the window and quit.
  if (process.env.MEMOKULY_APP_SHOT) {
    setTimeout(async () => {
      fs.writeFileSync(process.env.MEMOKULY_APP_SHOT, (await win.webContents.capturePage()).toPNG());
      app.quit();
    }, Number(process.env.MEMOKULY_APP_SHOT_MS) || 3000);
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(open).catch((e) => { dialog.showErrorBox('Memokuly', e.stack || e.message); app.quit(); });
  // Closing the window stops the agents it started; the work resumes at the next start.
  app.on('before-quit', (e) => {
    if (closing || !panel) return;
    e.preventDefault();
    closing = true;
    panel.close().catch(() => {}).finally(() => app.quit());
  });
  app.on('window-all-closed', () => app.quit());
}
