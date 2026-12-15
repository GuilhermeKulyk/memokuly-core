'use strict';
// Fake agents for the demo: they take a few seconds per step, one of them asks a question, and
// the chat agent reports progress and turns "add ..." into a task. Nothing here spends tokens.
const fs = require('fs');
const path = require('path');
const store = require('../../src/store');
const missions = require('../../src/missions');
const tools = require('../../src/tools');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (status, done, question) => JSON.stringify({ status, done, ...(question ? { question } : {}) });
const PLAN = [
  { title: 'Write the price list', complexity: 'low', acceptance: ['prices.txt lists every product'] },
  { title: 'Write the cart module', acceptance: ['cart.js exports total()'], depends_on: ['SHOP-1'] },
  { title: 'Build the checkout page', complexity: 'high', acceptance: ['checkout.html shows the total'], depends_on: ['SHOP-2'] },
  { title: 'Write the shipping rules', acceptance: ['shipping.md explains the rates'] },
];

// The chat agent of the demo: reports progress, and turns "add ..." into a task on the board.
function chatTurn(opts, emit) {
  const ctx = { agent: opts.agent.id, key: opts.key };
  const said = opts.prompt.split('Person: ').pop().trim();
  const done = (async () => {
    emit({ type: 'tool', name: 'project_status' });
    await wait(700);
    const s = tools.projectStatus(ctx, {});
    let answer;
    const add = /^(?:add|adiciona|adicione|cria|crie)\s+(.+)/i.exec(said);
    if (add) answer = `Done: ${tools.addTask(ctx, { title: add[1].slice(0, 120), acceptance: ['works as described'] })} Press Start and a developer picks it up.`;
    else answer = `${s.progress}% done: ${s.tasks.done} finished, ${s.tasks.doing} in progress, ${s.tasks.todo} to do. ${s.inbox.length ? `${s.inbox.length} thing(s) wait for you: ${s.inbox.map((i) => `${i.task} (${i.kind})`).join(', ')}.` : 'Nothing waits for you.'} Say "add <something>" and I put it on the board.`;
    for (let i = 12; i < answer.length; i += 12) { emit({ type: 'delta', text: answer.slice(0, i) }); await wait(40); }
    return { answer, session: 'demo-chat', files: [], commands: 0, live: 3000 };
  })();
  return { done, stop() {} };
}

// The same agent talking about every project at once.
function homeTurn(opts, emit) {
  const done = (async () => {
    emit({ type: 'tool', name: 'all_projects' });
    await wait(700);
    const all = tools.allProjects({ agent: opts.agent.id, key: opts.key }, {});
    const waits = all.flatMap((p) => p.waits_for_the_person.map((w) => `${p.name}: ${w.text}`));
    const answer = [`${all.length} project(s).`, ...all.map((p) => `${p.name}: ${p.progress}% done, ${p.working.length ? `${p.working.join(', ')} working` : 'nobody working'}.`), waits.length ? `Waiting for you: ${waits.join('; ')}` : 'Nothing waits for you.'].join('\n');
    for (let i = 12; i < answer.length; i += 12) { emit({ type: 'delta', text: answer.slice(0, i) }); await wait(40); }
    return { answer, session: 'demo-home', files: [], commands: 0, live: 3000 };
  })();
  return { done, stop() {} };
}

// The promotion agent of the demo: drafts two posts, and "publishes" an approved one through the
// phone tools (they need a phone on the cable, like the real agent).
function marketingTurn(opts, emit) {
  const marketing = require('../../src/marketing');
  const ctx = { agent: opts.agent.id, key: opts.key };
  const done = (async () => {
    emit({ type: 'tool', name: 'marketing_brief' });
    await wait(900);
    if (opts.key.startsWith('publish:')) {
      for (const [tool, call] of [['phone_share', () => marketing.tools.share(ctx, {})], ['phone_screen', () => marketing.tools.screen(ctx)], ['phone_tap', () => marketing.tools.tap(ctx, { x: 950, y: 150 })]]) { emit({ type: 'tool', name: tool }); await call(); await wait(700); }
      marketing.tools.report(ctx, { ok: true, link: 'https://example.com/post/demo' });
      return { answer: 'Published. I saw the post on the profile.', files: [], commands: 0, live: 9000 };
    }
    const script = /script of video (v\d+)/.exec(opts.prompt);
    if (script) {
      emit({ type: 'tool', name: 'video_brief' });
      const b = marketing.tools.videoBrief(ctx, { video: script[1] });
      await wait(900);
      emit({ type: 'tool', name: 'write_video_script' });
      marketing.tools.videoWrite(ctx, { video: script[1], hook: 'Two days. Zero meetings. One shop.', caption: `${b.title}: open now.`, scenes: [
        { visual: 'A laptop on a clean desk at dawn, the screen showing a price list filling in line by line', narration: 'It started as one sentence.', text: 'Day 1', seconds: 5 },
        { visual: 'Close shot of a shopping cart icon counting up as products drop into it', narration: 'Then the cart.', text: 'Day 2', seconds: 5 },
        { visual: 'A phone held in one hand showing a checkout page with a green confirmation', narration: 'And it was paid.', text: 'Open now', seconds: 6 },
      ] });
      return { answer: 'Script saved: 3 scenes, 16 seconds. Adjust any scene before generating.', files: [], commands: 0, live: 8000 };
    }
    const brief = marketing.tools.brief(ctx, {});
    const acc = brief.accounts[0].id;
    emit({ type: 'tool', name: 'draft_post' });
    marketing.tools.draft(ctx, { account: acc, type: 'image', caption: 'The price list is live. Every product, one page, no surprises at checkout.', hashtags: ['shop', 'launch'], idea: 'A clean screenshot of the price list.' });
    await wait(600);
    marketing.tools.draft(ctx, { account: acc, type: 'reel', caption: 'From empty cart to paid in 20 seconds.', hashtags: ['shop'], idea: 'Screen recording of a checkout, sped up.' });
    return { answer: 'I drafted 2 posts. Both need a picture or a video from you before they can go out.', files: [], commands: 0, live: 12000 };
  })();
  return { done, stop() {} };
}

const engine = {
  run(opts, emit) {
    if (opts.key === 'home:chat') return homeTurn(opts, emit);
    if (opts.key.startsWith('chat:')) return chatTurn(opts, emit);
    if (/^(marketing|publish):/.test(opts.key)) return marketingTurn(opts, emit);
    const mission = missions.get(opts.key.slice('mission:'.length));
    const ctx = { agent: mission.agent, key: opts.key };
    let stopped = false;
    const done = (async () => {
      emit({ type: 'session', id: `demo-${mission.id}` });
      for (const tool of ['Read', 'Grep', 'Edit', 'Bash']) { if (stopped) return { stopped: true, files: [], commands: 0 }; emit({ type: 'tool', name: tool }); await wait(900); }
      let answer;
      if (mission.kind === 'plan') {
        if (!mission.check) for (const task of PLAN) tools.addTask(ctx, task);
        answer = say('done', mission.check ? 'the goal is met' : `${PLAN.length} tasks created`);
      } else if (mission.kind === 'review') {
        tools.approveTask(ctx, { task: mission.task, result: 'read the diff and ran the checks' });
        answer = say('done', 'approved');
      } else {
        const task = store.findTask(store.requireProject('shop-demo'), mission.task);
        const answered = task.comments.some((c) => c.text.startsWith('Answer:'));
        if (mission.task === 't4' && !answered) answer = say('question', '', 'Do we ship outside the country? It changes the rates and needs a business decision.');
        else { fs.writeFileSync(path.join(opts.cwd, `${mission.task}.txt`), `${task.title}\n`); answer = say('done', `finished: ${task.title}`); }
      }
      return { answer, session: `demo-${mission.id}`, files: [], commands: 1, live: 42000 };
    })();
    return { done, stop() { stopped = true; } };
  },
};

module.exports = engine;
