# agent-orchestrator

Run coding agents ([Claude Code](https://docs.anthropic.com/en/docs/claude-code) or Codex CLI) on a task,
round after round, until the agent reports the task is done, asks a question, or hits a safety limit.

- **Missions** (`src/missions.js`): one agent, one task, many rounds. Each round ends with a one-line JSON
  report (`{"status":"continue"|"question"|"done","done":"..."}`) that the orchestrator reads to decide
  the next step. Limits: round count, token cap, idle rounds, round timeout, usage-limit backoff.
- **Model router** (`src/router.js`): the task complexity picks the model (`low`/`medium`/`high`), an agent
  can pin its own model, and a rate-limited model is swapped for a reserve model until its cooldown ends.
- **Engine** (`src/engine.js`): spawns Claude Code or Codex with a per-run config (system prompt, MCP servers,
  settings), streams their JSON events and tracks tokens, files and commands.
- **MCP task server** (`mcp/server.js`): gives the agent `list_tasks`, `get_task`, `comment_task`,
  `update_task` and `deliver_task` over the local task store.
- **Permission guard** (`src/guard.js`, `mcp/guard.js`): heavy commands (deleting files, databases,
  deploys, pushes) are forwarded over a local pipe to the host, which allows or denies them. No answer
  means deny. A plain push to a work branch (`test`, `t12`, `t12-name`) is allowed without a prompt.
- **Store** (`src/store.js`): projects, tasks, agents and missions in JSON files with atomic writes.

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
node bin/orchestrator.js add-project "My app" ./my-app --prefix APP
node bin/orchestrator.js add-task my-app "Add a health endpoint" --complexity low
node bin/orchestrator.js add-agent dev --engine claude
node bin/orchestrator.js run my-app APP-1 --agent dev --rounds 8
```

During `run`, every heavy command the agent tries is shown in the terminal and waits for `y`/`n`.

## Configuration

| Setting | Where | Default |
| --- | --- | --- |
| Data folder | `AGENT_ORCHESTRATOR_HOME` | `~/.agent-orchestrator` |
| Routing table, reserve model, mission effort | `<home>/router.json` | `{"table":{"low":"haiku","medium":"sonnet","high":"opus"},"reserve":"sonnet"}` |
| Agents | `<home>/agents.json` or `add-agent` | one `dev` agent on Claude Code |
| Free push branches | `createGuard({ freeBranches })` | `/^(?:test|t\d+(?:-[\w.-]+)?)$/` |

## Using it as a library

```js
const store = require('agent-orchestrator/src/store');
const missions = require('agent-orchestrator/src/missions');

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
