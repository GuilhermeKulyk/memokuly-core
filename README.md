# Memokuly Core

A small orchestration framework for coding agents. It runs
[Claude Code](https://docs.anthropic.com/en/docs/claude-code) or Codex CLI on a ticket, round after round,
until the agent reports the work is done, asks a question, or hits a safety limit.

This is the orchestration core extracted from Memokuly, a private desktop app that runs a team of
coding agents.

- **Missions** (`src/missions.js`): one agent, one task, many rounds. Each round ends with a one-line JSON
  report (`{"status":"continue"|"question"|"done","done":"..."}`) that the orchestrator reads to decide
  the next step. Limits: round count, token cap, idle rounds, round timeout, usage-limit backoff.
- **Model router** (`src/router.js`): the task complexity picks the model (`low`/`medium`/`high`), an agent
  can pin its own model, and a rate-limited model is swapped for a reserve model until its cooldown ends.
- **Engine** (`src/engine.js`): spawns Claude Code or Codex with a per-run config (system prompt, MCP servers,
  settings), streams their JSON events and tracks tokens, files and commands.
- **MCP task server** (`mcp/server.js`): gives the agent `list_tasks`, `get_task`, `comment_task`,
  `update_task`, `deliver_task`, `approve_task` and `return_task` over the local task store.
- **Permission guard** (`src/guard.js`, `mcp/guard.js`): heavy commands (deleting files, databases,
  deploys, pushes) are forwarded over a local pipe to the host, which allows or denies them. No answer
  means deny. A plain push to a work branch (`test`, `t12`, `t12-name`) is allowed without a prompt.
- **Store** (`src/store.js`): projects, tasks, agents and missions in JSON files with atomic writes.

## How work flows

Work is organised as tickets on a small board with Kanban-style columns:

```
todo -> doing -> review -> done
          \-> blocked   (the agent asked a question only a person can answer)
```

- A ticket has a title, a body, a complexity (`low`/`medium`/`high`), an owner and a comment history.
  With a project prefix, tickets get public ids such as `APP-1`.
- A mission puts one agent on one ticket. The ticket moves to `doing` when the first round starts, and
  a ticket can only have one open mission at a time.
- The agent records decisions and findings on the ticket with `comment_task` and hands the work in with
  `deliver_task`: a summary, the proof (a command, a file or a link) and the commit.
- Delivered work goes to `review`, not to `done`. Closing the ticket is a separate step, taken after
  someone has checked the proof.
- Review handoff: a second agent takes a ticket in `review`, checks the proof and either calls
  `approve_task` (ticket goes to `done`) or `return_task` with the reason (ticket goes back to `doing`,
  and the reason is a comment). The agent that delivered a ticket cannot review it, and only tickets in
  `review` can be judged. The same steps exist on the command line:
  `memokuly-core approve <project> <task> --agent reviewer --result "ran npm test, green"` and
  `memokuly-core return <project> <task> --agent reviewer --reason "fails on empty input"`.
- A decision the agent must not take alone (spending money, publishing, credentials, deleting user
  data, product direction) is written on the ticket as a question and the ticket goes to `blocked`.

## Requirements

- Node.js 20 or newer
- To run real agents: `claude` and/or `codex` on the `PATH` (or `CLAUDE_EXE` / `CODEX_EXE`).
  The demo and the tests need neither.

## Quick start

```sh
npm install
npm test
npm run demo          # a fake engine plays the agent; nothing is installed or called
```

Command line:

```sh
node bin/memokuly-core.js add-project "My app" ./my-app --prefix APP
node bin/memokuly-core.js add-task my-app "Add a health endpoint" --complexity low
node bin/memokuly-core.js add-agent dev --engine claude
node bin/memokuly-core.js run my-app APP-1 --agent dev --rounds 8
```

During `run`, every heavy command the agent tries is shown in the terminal and waits for `y`/`n`.

## Configuration

| Setting | Where | Default |
| --- | --- | --- |
| Data folder | `MEMOKULY_CORE_HOME` | `~/.memokuly-core` |
| Routing table, reserve model, mission effort | `<home>/router.json` | `{"table":{"low":"haiku","medium":"sonnet","high":"opus"},"reserve":"sonnet"}` |
| Agents | `<home>/agents.json` or `add-agent` | one `dev` agent on Claude Code |
| Free push branches | `createGuard({ freeBranches })` | `/^(?:test|t\d+(?:-[\w.-]+)?)$/` |

## Using it as a library

```js
const store = require('memokuly-core/src/store');
const missions = require('memokuly-core/src/missions');

const p = store.addProject({ name: 'Demo', path: process.cwd() });
const t = store.addTask(p.slug, { title: 'Write a README' });
const m = missions.enqueue({ agent: 'dev', project: p.slug, task: t.id });
await missions.execute(m.id, { emit: console.log });
```

`missions.execute` accepts any `engine` with `run(opts, emit) -> { done: Promise, stop() }`;
see `examples/basic/demo.js` for a fake engine.

## Safety notes

- Without `fullAccess`, Claude Code runs in `auto` permission mode and heavy commands go to the guard;
  Codex runs in the `workspace-write` sandbox (no network, writes only inside the project).
- User hooks are disabled inside agent runs.
- With `fullAccess` the agent is trusted and nothing is asked. Use it only in a disposable environment.

## License

MIT, see [LICENSE](LICENSE).
