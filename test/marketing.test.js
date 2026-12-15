'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { tempHome } = require('./helpers');
const root = tempHome();
const adbLog = path.join(root, 'adb.log');
process.env.MEMOKULY_ADB = path.join(__dirname, 'fixtures', 'fake-adb.js');
process.env.FAKE_ADB_LOG = adbLog;
const store = require('../src/store');
const phone = require('../src/phone');
const usage = require('../src/usage');
const higgsfield = require('../src/higgsfield');
const marketing = require('../src/marketing');

const calls = () => fs.readFileSync(adbLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const dir = path.join(root, 'shop');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, 'banner.png'), 'png');
store.addProject({ name: 'Shop', path: dir });
const nina = { agent: 'marketing', key: 'marketing:shop' };

test('the plan usage is read from the /usage text', () => {
  const now = new Date(2026, 11, 15, 10, 0);
  const u = usage.parseUsage('You are currently using your subscription to power your Claude Code usage\n\nCurrent session: 12% used · resets 3pm (America/Sao_Paulo)\nCurrent week (all models): 53% used · day 6 of 7 · resets Dec 16, 4pm (America/Sao_Paulo)\nCurrent week (Opus): 71% used · resets Dec 16, 4pm\n', now);
  assert.strictEqual(u.subscription, true);
  assert.deepStrictEqual([u.session.percent, new Date(u.session.resets_at).getHours(), new Date(u.session.resets_at).getDate()], [12, 15, 15]);
  assert.deepStrictEqual([u.week.percent, new Date(u.week.resets_at).getDate(), new Date(u.week.resets_at).getHours()], [53, 16, 16]);
  assert.deepStrictEqual(u.models, [{ name: 'Opus', percent: 71 }]);
  assert.strictEqual(usage.parseUsage('Current week (all models): 4% used', now).session.percent, 0);
  assert.strictEqual(new Date(usage.parseReset('9am', now)).getDate(), 16, 'an hour already past today means tomorrow');
});

test('the phone takes only a closed list of actions, and nothing a shell could read', async () => {
  assert.deepStrictEqual(await phone.devices(), [{ serial: 'R58M123', state: 'device', model: 'SM A525M' }]);
  assert.deepStrictEqual((await phone.readScreen()).map((i) => [i.text, i.label, i.clickable, i.x, i.y, i.id]), [['Share', '', true, 950, 150, 'share_button'], ['Jo&o', 'Profile', false, 100, 350, '']]);
  await phone.tap(null, 950.4, 150);
  await assert.rejects(phone.tap(null, 'x; rm -rf /', 1), /Bad coordinate/);
  await assert.rejects(phone.key(null, 'POWER'), /Key not allowed/);
  await assert.rejects(phone.openApp(null, 'instagram; reboot'), /Unknown app/);
  await phone.typeText(null, 'Hello world!');
  await assert.rejects(phone.typeText(null, 'Promoção $(reboot)'), /ADBKeyboard/);
  process.env.FAKE_ADB_KEYBOARD = '1';
  await phone.typeText(null, 'Promoção 🎉');
  const typed = calls().filter((c) => c.includes('input') || c.includes('ADB_INPUT_B64'));
  assert.deepStrictEqual(typed[0].slice(2), ['shell', 'input', 'tap', '950', '150']);
  assert.deepStrictEqual(typed[1].slice(4), ['text', "'Hello%sworld!'"]);
  assert.strictEqual(Buffer.from(typed[2].at(-1), 'base64').toString('utf8'), 'Promoção 🎉');
  await assert.rejects(phone.pushMedia(null, path.join(dir, 'run.bat')), /Only pictures and videos/);
  const pushed = await phone.pushMedia(null, path.join(dir, 'banner.png'));
  assert.match(pushed.dest, /^\/sdcard\/Pictures\/Memokuly\/\d+-banner\.png$/);
  await phone.share(null, { app: 'instagram', dest: pushed.dest, type: pushed.type, text: "It's live; come see" });
  const start = calls().at(-1).at(-1);
  assert.match(start, /^am start -a android\.intent\.action\.SEND -t image\/png --eu android\.intent\.extra\.STREAM content:\/\/media\/external\/images\/media\/77 --grant-read-uri-permission --es android\.intent\.extra\.TEXT 'It'\\''s live; come see' -p com\.instagram\.android$/);
  await assert.rejects(phone.share(null, { app: 'instagram', dest: '/sdcard/DCIM/x.png', type: 'image/png' }), /only media copied/i);
  process.env.FAKE_ADB_DEVICES = 'R58M123 unauthorized';
  await assert.rejects(phone.tap(null, 1, 1), /Allow USB debugging/);
  process.env.FAKE_ADB_DEVICES = ' ';
  await assert.rejects(phone.tap(null, 1, 1), /No phone connected/);
  delete process.env.FAKE_ADB_DEVICES;
});

test('no post is published without the person, and the phone answers only while one is', async () => {
  marketing.saveProfile('shop', { about: 'Handmade soap', tone: 'warm', pillars: 'tips, behind the scenes', hashtags: ['soap', '#handmade'], frequency: 3 });
  assert.throws(() => marketing.tools.draft(nina, { account: 'a1', type: 'image', caption: 'Hi' }), /Unknown account/);
  assert.throws(() => marketing.saveAccount('shop', { network: 'myspace', handle: 'x' }), /Unknown network/);
  marketing.saveAccount('shop', { network: 'instagram', handle: '@shop.soap', types: ['image', 'reel'] });
  assert.throws(() => marketing.saveAccount('shop', { network: 'instagram', handle: 'Shop.Soap' }), /already registered/);
  assert.throws(() => marketing.tools.draft({ agent: 'dev', key: 'marketing:shop' }, { account: 'a1', type: 'image', caption: 'Hi' }), /role "marketing"/);
  assert.match(marketing.tools.draft(nina, { account: 'instagram:@shop.soap', type: 'image', caption: 'New lavender bar', hashtags: ['soap'], media: 'banner.png' }), /p1 drafted.*waits/);
  assert.deepStrictEqual(marketing.tools.brief(nina, {}).profile.hashtags, ['#soap', '#handmade']);

  // Waiting: it cannot be published, and the phone does not answer.
  assert.throws(() => marketing.begin('shop', 'p1'), /only an approved post/);
  const pub = { agent: 'marketing', key: 'publish:shop:p1' };
  await assert.rejects(marketing.tools.tap(pub, { x: 1, y: 1 }), /p1 is waiting: stop using the phone/);
  await assert.rejects(marketing.tools.tap(nina, { x: 1, y: 1 }), /only while publishing/);

  // The person asks for a change; the agent rewrites; the person approves.
  assert.throws(() => marketing.decide('shop', 'p1', 'change', ''), /Say what should change/);
  marketing.decide('shop', 'p1', 'change', 'shorter');
  marketing.tools.revise(nina, { post: 'p1', caption: 'Lavender is here' });
  assert.deepStrictEqual([marketing.load('shop').posts[0].status, marketing.load('shop').posts[0].caption], ['waiting', 'Lavender is here']);
  marketing.decide('shop', 'p1', 'approve');
  assert.throws(() => marketing.tools.revise(nina, { post: 'p1', caption: 'changed after approval' }), /only a post waiting or sent back/);

  // Publishing: started by the person, driven by a fake agent through the same tools.
  const seen = [];
  const engine = { run(opts) {
    seen.push(opts.key);
    assert.match(opts.system, /Caption \(exactly this, do not rewrite it\):\nLavender is here\n\n#soap/);
    const ctx = { agent: opts.agent.id, key: opts.key };
    const done = (async () => {
      await marketing.tools.share(ctx, {});
      assert.match(await marketing.tools.screen(ctx), /950,150 \[tap\] Share #share_button/);
      await marketing.tools.tap(ctx, { x: 950, y: 150 });
      marketing.tools.report(ctx, { ok: true, link: 'https://instagram.com/p/abc' });
      await assert.rejects(marketing.tools.tap(ctx, { x: 1, y: 1 }), /p1 is posted: stop using the phone/);
      return { answer: 'Published.', files: [], commands: 0 };
    })();
    return { done, stop() {} };
  } };
  await marketing.start('shop', 'publish', { engine, post: 'p1' }).done;
  assert.deepStrictEqual(seen, ['publish:shop:p1']);
  const posted = marketing.state('shop').posts[0];
  assert.deepStrictEqual([posted.status, posted.result.link], ['posted', 'https://instagram.com/p/abc']);
  assert.ok(calls().some((c) => c.includes('push')), 'the media went to the phone');

  // An agent that stops without reporting leaves the post failed, never "posted".
  marketing.addPost('shop', { account: 'a1', type: 'text', caption: 'Second' });
  marketing.decide('shop', 'p2', 'approve');
  await marketing.start('shop', 'publish', { engine: { run: () => ({ done: Promise.resolve({ answer: 'I think it worked', files: [], commands: 0 }), stop() {} }) }, post: 'p2' }).done;
  assert.deepStrictEqual([marketing.load('shop').posts[1].status, /without confirming/.test(marketing.load('shop').posts[1].result.note)], ['failed', true]);
});

test('a video is described by the agent and paid for only by the person', async () => {
  assert.throws(() => higgsfield.spec({ prompt: 'short' }), /10 to 2000/);
  assert.throws(() => higgsfield.spec({ prompt: 'a bar of soap on a wooden table', model: 'rm -rf' }), /Unknown model/);
  assert.deepStrictEqual(higgsfield.spec({ prompt: 'a bar of soap on a wooden table', duration: 6 }).args, ['kling3_0', '--prompt', 'a bar of soap on a wooden table', '--duration', '6', '--aspect_ratio', '9:16']);
  assert.strictEqual(higgsfield.jobIdOf('{"job":{"id":"11111111-2222-3333-4444-555555555555"}}'), '11111111-2222-3333-4444-555555555555');
  assert.deepStrictEqual(higgsfield.resultOf('{"status":"completed","result_url":"https://cdn.x/v.mp4"}'), { state: 'completed', url: 'https://cdn.x/v.mp4' });
  assert.strictEqual(higgsfield.creditsOf('{"data":{"credits":40}}'), 40);
  await assert.rejects(higgsfield.cost({ prompt: 'a bar of soap on a wooden table' }), /Sign in to Higgsfield/);
  marketing.tools.draft(nina, { account: 'a1', type: 'reel', caption: 'Watch', video_prompt: { prompt: 'a bar of soap on a wooden table', duration: 5 } });
  const post = marketing.load('shop').posts.at(-1);
  assert.deepStrictEqual([post.status, post.media, post.video.model], ['waiting', null, 'kling3_0']);
  marketing.decide('shop', post.id, 'approve');
  assert.throws(() => marketing.begin('shop', post.id), /needs a picture or a video first/);
});
