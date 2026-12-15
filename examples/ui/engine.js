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

const engine = {
  run(opts, emit) {
    if (opts.key.startsWith('chat:')) return chatTurn(opts, emit);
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
