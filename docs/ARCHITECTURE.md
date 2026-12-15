# Architecture

## The idea in one paragraph

The board is the state, the orchestrator is a loop that compares the board with what should be
happening, and agents are workers that only ever see one ticket. The loop is code: it plans
nothing and judges nothing itself. It starts a planner when there is a goal and no plan, a
developer when a task is ready, a reviewer when work is delivered, and it does by itself what
must not depend on a model's opinion: running the verification command, merging, counting
failures, and asking a person.

## Modules

| File | Role |
| --- | --- |
| `src/store.js` | Projects, tasks, agents in JSON files under the home folder; locking and atomic writes. |
| `src/missions.js` | One agent on one task, round after round: prompts, limits, leases, acceptance of "done". |
| `src/orchestrator.js` | The loop: `decide` (pure) and `apply`; inbox, answers, guard policy. |
| `src/workspace.js` | The `.memokuly/` folder of a project: agent folders, worktrees, the orchestrator lock, cleanup. |
| `src/git.js` | Worktrees, commits and merges the orchestrator runs itself. |
| `src/verify.js` | Runs a verification or setup command with a timeout. |
| `src/journal.js` | Append-only event log per project. |
| `src/router.js` | Which model runs a mission; reserve model while one is rate limited. |
| `src/engine.js` | Starts Claude Code or Codex and turns their event streams into one format. |
| `src/guard.js`, `mcp/guard.js` | Permission prompts for heavy actions, over a local pipe. |
| `src/tools.js`, `mcp/server.js` | The board tools agents call through MCP. |
| `src/ui.js`, `ui/index.html` | The panel: the state the screen shows and the actions it takes (`createPanel`), one page, and an optional loopback HTTP server (`serve`) for a browser tab. |
| `src/chat.js` | One conversation per project with the chat agent, which acts on the board through the same MCP tools. |
| `src/marketing.js` | Promotion per project: profile, accounts, the queue of posts and its rules, the agent's drafting and publishing turns, and the tools it may call. |
| `src/pilot.js` | The autopilot: a pure `decide(snapshot, memory, now)` that returns what to start, the plan brake, its memory and its log. The panel applies the actions. |
| `src/brief.js` | The brief of the last day, counted from journals and post queues, and how long each waiting item has waited. Pure. |
| `src/studio.js` | Videos per project: brief, script, scenes, cost and generation per scene, clip to post. |
| `src/phone.js` | The Android phone over adb: a closed list of actions, each logged. |
| `src/higgsfield.js` | Optional video generation through the official command-line tool: pinned install, sign-in, cost, generate. |
| `src/usage.js` | Plan usage read from Claude Code's `/usage`. |
| `app/main.js`, `app/preload.js` | The desktop app (Electron): one window that loads `ui/index.html` from disk and calls `createPanel` over IPC. Context isolation and sandbox are on; navigation is blocked. |
| `bin/memokuly-core.js` | Command line. |

Dependencies point one way: `orchestrator -> missions -> engine`, and everything uses `store`.
`missions` works without the orchestrator (the `run` command), and `decide` works without
anything: it takes plain objects and returns a list.

## Where files live

```
~/.memokuly-core/                  (or MEMOKULY_CORE_HOME)
  projects.json                    projects and their tasks
  missions.json                    missions (the newest 400 closed ones are kept)
  agents.json, router.json         configuration

<project>/.memokuly/               everything created for this project; ignores itself in git
  events.jsonl                     the journal
  chat.jsonl, chat.json            the conversation with the chat agent and its session
  orchestrator.lock                one orchestrator per project
  agents/<agent>/notes.md          the agent's durable notes
  agents/<agent>/runs/<mission>/   system prompt, MCP config, settings of one run   (removed after)
  agents/<agent>/tmp/<mission>/    scratch; TMPDIR, TEMP and TMP point here          (removed after)
  worktrees/_integration/          branch memokuly/integration: approved work lands here
  worktrees/<task>/                one worktree and branch per task                 (removed when merged)
```

A finished project leaves `.gitignore`, `events.jsonl` and the agents' notes in `.memokuly/`,
and one branch in the repository.

## The life of a task

```
            deps settled          report "done" + commit        approve_task
  todo ----------------> doing ---------------------> review ----------------> done --merge--> settled
                           ^  \   + verification passes  |                       |
                           |   \                         | return_task           | merge conflict
                           |    \ question               v                       v
                           |     -----> blocked       doing  (returns + 1)    doing  (returns + 1)
                           |               |
                           +--- answer ----+
```

- **settled** means approved and merged. Only a settled task unblocks the tasks that depend on
  it, so a dependent task always starts from code that contains its dependency.
- **attempts** counts work missions that ended without a delivery (failed, stalled, out of
  rounds or tokens, interrupted). **returns** counts reviews that sent the task back and merge
  conflicts. Each has a limit; past it the task is `blocked` with `needs: escalation`.
- **needs** on a task or on the project is the one flag that means "a person must act". A task
  with `needs` is never scheduled; `answer`, `approve`, `return` and `resume` clear it.

## The loop

```
run(project):
  take the project lock; recover missions whose process died
  repeat:
    actions = decide(board, missions, agents, config)     # pure
    apply each action                                      # start a mission, merge, ask a person
    nothing to do and nothing running?  -> "done", or "waiting" for a person
    wait for a mission to end or for a tick
```

`decide` produces these actions, in this order:

| Action | When |
| --- | --- |
| `integrate` | a task is approved and its branch is not merged yet |
| `need` (escalation) | attempts or returns reached their limit |
| `need` (budget) | the project token budget is spent |
| `review` / `approve` / `need` (review) | a task is in review: a reviewer agent other than the author, automatic approval when review is off, or a person |
| `work` | a task is ready (or was sent back) and an agent with its role is free |
| `plan` | there is a goal and no tasks, or every task is settled and the goal has not been confirmed |
| `finish` | every task is settled and there is nothing left to plan |

Every action changes the board, so the next pass sees a different state; an action that throws
three times in a row becomes a `need` instead of spinning.

## A mission

A mission is one agent, one ticket, up to `rounds` rounds in one model session.

1. The mission takes a lease and gets its folders (`runs/<id>`, `tmp/<id>`).
2. Each round the agent gets a prompt and must end with one line of JSON:
   `{"status":"continue"|"question"|"done", ...}`.
   The first round carries the ticket; later rounds of the same session carry only what is new.
3. On `done` the orchestrator decides whether to believe it:
   - **work**: commit what is uncommitted, run the verification command; on failure the output
     goes back as feedback and the mission continues in the same session.
   - **review**: a verdict must have been recorded (`approve_task` or `return_task`).
   - **plan**: the tasks created are the result.
4. Limits end a mission no matter what the agent says: rounds, tokens for the whole mission, idle
   rounds, a round timeout, and a stall watchdog (no event from the agent for 15 minutes).
5. At the end the folders of the run are removed and the lease is released.

Sessions follow one rule: **resume when the agent is being answered, start fresh when it
failed.** A task returned by review or released by an answer to a question continues in the
developer's session, which still holds what it learned. A task whose mission failed starts again
with an empty context, one model tier higher, with the ticket and its comments as the handoff.

## Git

- The project's own checkout is never changed. On first use the orchestrator creates the branch
  `memokuly/integration` from `HEAD` and checks it out in `.memokuly/worktrees/_integration`.
- Each task gets a branch (`t12-short-title`) from the integration branch, in its own worktree.
- After approval the orchestrator merges the task branch into the integration branch with
  `--no-ff`. A conflict is aborted and the task goes back to its author with the list of files.
- When every task is settled the project verification runs once more on the integration branch.
  A failure there creates a fix task (at most `maxFinalFixes` times).
- A project folder that is not the top of a git repository with at least one commit runs without
  worktrees: one mission at a time, directly in the folder.

## Rules this design follows

These are the conventions to keep when extending the framework.

1. **State on disk, decisions in a pure function.** Anything the loop needs must be readable
   from the board and the missions; `decide` must stay free of side effects so it can be tested
   with plain objects.
2. **Models propose, code disposes.** A model never changes what the next step is except
   through a tool with a rule in front of it (`deliver_task`, `approve_task`, `add_task`).
3. **Evidence over claims.** Every transition toward `done` has a check a model cannot talk
   its way past: an exit code, a second agent, a merge.
4. **One ticket, one worktree, one branch, one agent.** No shared working copy, no shared
   conversation. What agents need to tell each other goes on the ticket.
5. **Every loop has a counter and every counter has a limit.** Rounds, tokens, attempts,
   returns, plan cycles, final fixes. Past the limit the answer is always a person, never
   another retry.
6. **Leave nothing behind.** Whatever a run creates has an owner and a moment it is removed;
   nothing is written outside the project folder on an agent's behalf.
7. **Nothing waits silently.** A task that cannot move has a `needs` entry that says why and
   which command resolves it.
8. **Context is a budget.** Send the ticket once, then only what changed; start fresh after a
   failure; keep notes in files, not in prompts.

## Extending

- **Another agent CLI**: implement `run(opts, emit) -> { done, stop }` (see `src/engine.js`,
  and the fake engines in `test/helpers.js` and `examples/`) and pass it as `engine`.
- **Another role**: give an agent the role with `add-agent --roles`, create tasks with
  `--role`, and add a prompt for it in `ROLE_RULES` if it is a new kind of mission.
- **Another gate**: add a step to `acceptWork` in `src/missions.js`. Return
  `{ ok: false, feedback }` to send the agent back with the reason.
- **Notifications**: set `notify` to a command; it receives each inbox and completion event as
  JSON on stdin.
