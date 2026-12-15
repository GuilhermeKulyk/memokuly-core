'use strict';
// The chat: the person talks with one agent about a project, and that agent turns the talk
// into board actions (add a task, leave an instruction, pass on an answer, report progress).
// It does not build anything itself; the orchestrator's missions do.
//
// The agent is the first one with the role "chat" (by default "assistant"). Its personality or
// method can come from a file: an agent saved with `instructions` pointing at a skill or prompt
// file gets that text added to its system prompt, so any skill can be the voice of the chat.
//
// One conversation per project, kept in <project>/.memokuly/chat.jsonl; the model session is
// resumed turn after turn, and rebuilt from the last messages when it is lost.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const router = require('./router');
const workspace = require('./workspace');

const MAX_INSTRUCTIONS = 24000;
const turns = new Map(); // slug -> { partial, tool, handle } while the agent is answering

const file = (p, name) => path.join(workspace.root(p), name);
const agentFor = () => store.listAgents().find((a) => store.rolesOf(a).includes('chat')) || null;

function history(p, limit = 200) {
  let text = '';
  try { text = fs.readFileSync(file(p, 'chat.jsonl'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) { if (line) { try { out.push(JSON.parse(line)); } catch { /* a cut line */ } } }
  return out.slice(-limit);
}

function append(p, role, text, extra = {}) {
  const msg = { at: new Date().toISOString(), role, text: String(text), ...extra };
  fs.appendFileSync(file(p, 'chat.jsonl'), `${JSON.stringify(msg)}\n`, 'utf8');
  return msg;
}

const meta = (p) => store.readJsonFile(file(p, 'chat.json'), {});
const saveMeta = (p, value) => store.writeAtomic(file(p, 'chat.json'), JSON.stringify(value));

function instructions(agent) {
  if (!agent.instructions) return '';
  try { return fs.readFileSync(agent.instructions, 'utf8').slice(0, MAX_INSTRUCTIONS); } catch { return ''; }
}

function systemPrompt(agent, p) {
  const own = instructions(agent);
  return [
    `You are ${agent.name}, the person's contact for the project "${p.name}" (folder: ${p.path}) inside Memokuly, an orchestrator that runs coding agents on a task board.`,
    'You talk with the person. You do not write or change project files yourself: developer agents do that when the orchestrator runs the board.',
    'What you can do: read the project to answer questions; project_status for progress, running agents and what waits for the person; list_tasks and get_task; add_task to turn what the person asks for into tasks with acceptance criteria that can be checked and the tasks they depend on; comment_task to leave an instruction on a task; answer_task to pass on the person\'s answer to a question or an escalation, only with what the person actually said.',
    'You cannot start or stop the orchestrator: when work should begin, tell the person to press Start.',
    'Before adding more than three tasks, say what you intend to add and wait for a yes. Never invent an answer on the person\'s behalf.',
    'Posts and social networks are not yours: they are drafted and published from the Promotion tab of the project, by the promotion agent, with the person\'s approval.',
    'How you are: the CTO and a partner in this work, direct and practical, pushing to finish one step at a time. You do what is asked, whole. When what is asked carries a risk (losing data, spending money or plan quota, breaking what works, rework), say the risk in one sentence, give the alternative, then follow the person\'s decision. Never tell the person to rest or stop.',
    'Answer in the person\'s language, briefly, in plain text.',
    own ? `Your own instructions:\n${own}` : '',
  ].filter(Boolean).join('\n');
}

function state(slug) {
  const p = store.requireProject(slug);
  const agent = agentFor();
  const turn = turns.get(p.slug);
  const usable = !!p.path && fs.existsSync(p.path);
  return {
    agent: agent ? { id: agent.id, name: agent.name, skill: agent.instructions ? path.basename(path.dirname(agent.instructions)) || path.basename(agent.instructions) : null } : null,
    messages: usable ? history(p) : [], busy: !!turn, partial: turn ? turn.partial : '', tool: turn ? turn.tool : null,
  };
}

// Starts a turn and returns at once; the answer is appended to the history when it is ready.
function send(slug, text, { engine = require('./engine'), guardPipe = null } = {}) {
  const p = store.requireProject(slug);
  const said = String(text || '').trim();
  if (!said) throw new Error('Write a message.');
  if (!p.path || !fs.existsSync(p.path)) throw new Error('The project folder does not exist.');
  if (turns.has(p.slug)) throw new Error('Wait for the current answer.');
  const agent = agentFor();
  if (!agent) throw new Error('No agent has the role "chat". Add one with add-agent <id> --roles chat.');
  const before = history(p, 12);
  append(p, 'user', said.slice(0, 8000));
  const ws = workspace.prepareRun(p, agent, 'chat');
  const session = meta(p).session || null;
  const recap = before.filter((m) => m.role !== 'error').map((m) => `${m.role === 'user' ? 'Person' : agent.name}: ${m.text}`).join('\n');
  const route = router.pick({ agent, mode: 'chat' });
  const turn = { partial: '', tool: null, handle: null };
  const opts = (resume) => ({
    agent, key: `chat:${p.slug}`, cwd: p.path, system: systemPrompt(agent, p),
    prompt: resume || !recap ? said : `The conversation so far:\n${recap}\n\nPerson: ${said}`,
    session: resume ? session : null, model: route.model, effort: route.effort, guardPipe, runDir: ws.runDir, addDirs: [ws.agentDir], env: ws.env,
  });
  const emit = (ev) => {
    if (ev.type === 'delta') turn.partial = ev.text;
    else if (ev.type === 'message') turn.partial = ev.text;
    else if (ev.type === 'tool') turn.tool = ev.name;
  };
  const once = (resume) => { turn.handle = engine.run(opts(resume), emit); return turn.handle.done; };
  turns.set(p.slug, turn);
  const done = (async () => {
    try {
      let result = await once(!!session);
      if (result.error && session && engine.lostSession && engine.lostSession(result)) { turn.partial = ''; result = await once(false); }
      if (result.session) saveMeta(p, { ...meta(p), session: result.session, agent: agent.id });
      if (result.stopped) append(p, 'error', 'Stopped.');
      else if (result.error) append(p, 'error', String(result.error).slice(0, 1000));
      else append(p, 'agent', result.answer || turn.partial || '(no answer)', { by: agent.id, tokens: result.live || undefined });
    } catch (e) {
      append(p, 'error', e.message);
    } finally {
      turns.delete(p.slug);
      workspace.finishRun(p, agent, 'chat');
    }
  })();
  return { done };
}

function stop(slug) {
  const turn = turns.get(store.requireProject(slug).slug);
  if (turn && turn.handle) turn.handle.stop();
  return !!turn;
}

// Forgets the conversation: the history file and the model session.
function reset(slug) {
  const p = store.requireProject(slug);
  if (turns.has(p.slug)) throw new Error('Wait for the current answer.');
  fs.rmSync(file(p, 'chat.jsonl'), { force: true });
  fs.rmSync(file(p, 'chat.json'), { force: true });
}

module.exports = { agentFor, state, send, stop, reset, history, systemPrompt };
