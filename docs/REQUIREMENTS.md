# Requirements: a proactive orchestrator for coding agents

This document records why version 0.2 looks the way it does: what the research says an
orchestrator needs, what was wrong in 0.1, and the requirements that came out of both, each
with the place it is implemented and the test that holds it.

## 1. Scope

Take a software project from a goal to finished work with as little attention from a person as
possible: organise the work, run it, chase whatever stops, and prove the result. The agents are
Claude Code and Codex CLI; the orchestrator itself is plain code.

"Light" is a requirement, not a wish: two runtime dependencies (the MCP SDK and zod), JSON files
instead of a database, no daemon, and no model calls outside of missions. The control panel is one
HTML file served by Node's own HTTP module, started only when asked for.

## 2. What the research says

Sources are listed in section 7. Where a claim comes from a blog or a secondary summary rather
than a primary source, it is marked "(practice)".

| # | Finding | Consequence here |
| --- | --- | --- |
| F1 | Most multi-agent failures are system design failures, in three groups: poor specification, misalignment between agents, and missing or weak verification (MAST, 14 failure modes over 1,600+ traces). | Tasks carry acceptance criteria; agents never talk to each other, only through the ticket; "done" is checked by the orchestrator. |
| F2 | Agents overrate their own work; a separate, skeptical evaluator gives better results than self-review (Anthropic, harness design). | The author can never review; the reviewer prompt asks for evidence and a case the author missed. |
| F3 | Agents claim completion on unfinished work; a "pending verification" state closed only by an independent check fixes it (practice). | The verification command is run by the orchestrator and decides by exit code. |
| F4 | Orchestrator-worker works when each worker gets an objective, an output format, boundaries and tools; vague delegation produces duplicated and misread work (Anthropic, multi-agent research system). | One ticket per mission with title, body, criteria and recent comments; a fixed one-line report format. |
| F5 | Multi-agent systems cost several times the tokens of a single agent, and are a poor fit when agents need the same context or depend on each other a lot (same source). | The orchestrator spends no tokens; parallelism only across tasks with no dependency between them; cheap model first. |
| F6 | Long work spans many sessions with no memory between them; what carries it is state outside the context: a task list, progress notes, git history, one feature at a time, a clean state at the end of each session (Anthropic, effective harnesses). | The board, the ticket comments, a notes file per agent and one branch per task are that state. |
| F7 | Context degrades as it fills ("context rot"); compaction, notes outside the window and fresh sub-agents with structured handoffs are the remedies (Anthropic, context engineering). | A failed attempt restarts with a fresh context and the ticket as handoff; follow-up rounds send only what is new. |
| F8 | Crashed workers leave tasks claimed forever unless ownership is a lease renewed by heartbeat, with a way to keep a stale worker from writing (practice). | Missions hold a lease; a mission whose process is gone is recovered as interrupted; a mission that lost its lease stops writing. |
| F9 | One git worktree and one branch per task is the standard isolation for parallel coding agents; conflicts then appear at merge time, where git detects them. Worktrees do not isolate dependencies, ports or databases (practice). | Worktree per task, merge by the orchestrator, conflicts sent back to the author; a `setup` command per worktree. |
| F10 | Loops and runaway cost need deterministic limits (rounds, tokens, repeated failures), not a model asked whether it should stop; stalls need a watchdog; repeated failure needs escalation to a person (practice). | Round, token, idle and stall limits; attempt and return counters; an inbox. |
| F11 | The plan is a graph of small tasks with dependencies and acceptance criteria; the agents are execution machinery (SWE-AF, SPOQ; practice). | `depends_on` on tasks; a pure scheduling function over the graph. |
| F12 | Premature termination is one of the named failure modes (MAST). | When every task is done the goal is checked again against the real project before the project is called done. |
| F13 | Start with the simplest thing that works; frameworks that hide prompts and control flow make failures hard to debug (Anthropic, building effective agents). | Every prompt is a readable string in `src/missions.js`; every decision is one function (`decide`). |

## 3. Audit of version 0.1

What 0.1 did well and was kept: the round loop with a one-line report, the model router with a
reserve model, the permission guard over a local pipe, the review handoff, atomic writes.

What was wrong or missing:

| Problem in 0.1 | Effect | Fix in 0.2 |
| --- | --- | --- |
| Read-modify-write on the JSON store with no lock, from several processes (the host plus one MCP server per agent) | Lost updates: a comment or a status change silently disappears | `store.withLock`, used by every change |
| A store file that failed to parse was read as "empty" | The next write replaced the whole board with an empty one | A file that exists but does not parse is an error and is left untouched |
| `rename` over a file another process has open fails on Windows | Random write failures under load | Retry on `EPERM`/`EBUSY`/`EACCES` |
| A mission whose process died stayed `running` | Its task could never get another mission | Leases, heartbeat, `missions.recover` |
| A round cut by the timeout ended the mission as `stopped` | A hang looked like a person's stop, and nothing retried it | Cut rounds fail the mission with the reason |
| No way to stop a mission from outside | Only killing the process | `missions.stop`, `stop` command |
| The agent's word "done" moved the task to review | No proof required, despite the prompt asking for it | The acceptance step: commit, verification command, delivery record |
| Any agent could set a task to `done` with `update_task` | The review step could be skipped | Agents can only set `todo`, `doing`, `blocked` |
| Token cap applied per round only | A mission could spend the cap eight times | The cap covers the whole mission; a project budget on top |
| Every agent ran in the project folder | Two agents could not work at once without overwriting each other | A git worktree and branch per task |
| Run config files written to `<home>/run-config` and never removed | Files pile up outside any project | Per-run folders inside the project, removed when the mission ends |
| Arguments passed through a shell unescaped on Windows | Broke on the first path containing a space | Resolved executable; quoting and escaping for `.cmd` shims |
| No dependencies, no criteria, no planning, no scheduler | One mission on one task, started by hand | The orchestrator |

## 4. Requirements

Status: all implemented. "Test" names the test file in `test/`.

### Organise

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R1 | A goal is broken into tasks by a planner agent, each with acceptance criteria, dependencies and a complexity. | `missions.js` (plan), `tools.addTask` | orchestrator |
| R2 | Only planners and people add tasks, and the board has a ceiling, so the scope cannot grow without end. | `tools.addTask` | hardening |
| R3 | A task can only depend on tasks that exist, so the graph has no cycles by construction. | `store.addTask` | hardening |
| R4 | A task starts only when everything it depends on is approved and merged. | `store.depsSettled`, `decide` | decide, hardening |
| R5 | Planning is bounded: a first plan and a limited number of goal checks. | `CONFIG.maxPlanCycles` | decide |

### Execute

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R6 | Ready tasks start on free agents by priority, up to a concurrency limit, without a person starting them. | `decide` | decide, orchestrator |
| R7 | Agents have roles (dev, reviewer, planner); a task names the role it needs. | `store.rolesOf`, `decide` | decide |
| R8 | The cheapest suitable model runs first; a retry climbs one tier; a rate-limited model falls back to a reserve. | `router.pick` | router, orchestrator |
| R9 | Approved work is merged by the orchestrator, never by an agent; a conflict goes back to its author with the files named. | `orchestrator.integrate` | orchestrator |
| R10 | The user's checkout and branch are never touched while agents work. | `workspace.ensureIntegration` | orchestrator |

### Chase

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R11 | A round that shows no sign of life is cut; a mission that makes no progress ends. | `runRound`, `idleRounds` | missions |
| R12 | A mission that ended without a delivery is counted and retried with a fresh context; after a limit a person is asked. | `failAttempt`, `decide` | orchestrator, decide |
| R13 | A task returned too often is escalated instead of bouncing forever. | `decide` | decide |
| R14 | A review that ends without a verdict is asked again, then handed to a person. | `acceptReview`, `afterReview` | orchestrator |
| R15 | Everything waiting for a person is in one inbox, with the command that answers it; a watching orchestrator reminds, and can call a notifier. | `inbox`, `notify` | orchestrator |
| R16 | When every task is done the goal is checked again against the real project, and the whole is verified once more after integration. | `decide`, `finish` | orchestrator |

### Verify

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R17 | "Done" is accepted only when the verification command passes; a failure returns to the same agent, in the same session, with the output. | `acceptWork` | missions |
| R18 | No agent reviews its own delivery, and no agent closes a task by editing its status. | `tools.reviewable`, `tools.updateTask` | review, hardening |
| R19 | An agent cannot give the orchestrator a command to run. | `tools.addTask` | hardening |

### Isolate and stay clean

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R20 | Everything created for a project lives in `<project>/.memokuly/`, which ignores itself in git. | `workspace.root` | hardening, orchestrator |
| R21 | Each agent has its own folder: durable notes, and per mission a config folder and a scratch folder that `TMPDIR`/`TEMP`/`TMP` point to. | `workspace.prepareRun` | missions |
| R22 | Run and scratch folders are removed when the mission ends; worktrees when the task is merged; `gc` removes what a crash left. | `workspace.finishRun`, `gc` | missions, orchestrator, hardening |
| R23 | A file written outside the agent's folders is detected, recorded and reported back to the agent; the guard refuses such writes when it is asked. | `workspace.outside`, `guardPolicy` | missions, orchestrator |
| R24 | Each task works in its own worktree and branch. | `workspace.ensureTaskTree` | orchestrator |

### Survive

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R25 | Concurrent writers never lose each other's changes; a damaged store file is never overwritten. | `store.withLock`, `readJsonFile` | hardening |
| R26 | Stopping or crashing loses no work: the next start recovers interrupted missions and continues. | `missions.recover`, `orchestrator.run` | missions, orchestrator |
| R27 | One orchestrator per project. | `workspace.lockOrchestrator` | orchestrator |

### Be usable

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R33 | A person can create a project, start and stop it, follow the board, answer the inbox and approve heavy commands without the command line. | `src/ui.js`, `ui/index.html` | ui |
| R35 | A person can talk with one agent per project that reports progress and turns requests into board actions; it never builds, and its instructions can come from a skill file. | `src/chat.js`, `tools.answerTask` | ui, hardening |
| R36 | The panel is a desktop app: a native window with no server or address, where the page reaches the core only through two functions. The framework still works without it. | `app/main.js`, `app/preload.js`, `ui.createPanel` | ui; app driven by hand with fake agents |
| R37 | Nothing is published without the person: posts drafted by an agent wait for approval, change or refusal, and publishing starts only from the person's action. | `src/marketing.js` (`decide`, `begin`) | marketing |
| R38 | The phone is driven over USB through a closed list of actions, only while one approved post is being published, with a cap on actions and a log of each one. Text never reaches a shell on the phone unescaped. | `src/phone.js`, `marketing.tools` | marketing |
| R39 | A publish that ends without a confirmed result is recorded as failed, never as published; one interrupted by closing the app is failed at the next start. | `marketing.start`, `marketing.recover` | marketing |
| R40 | Paid generation (Higgsfield) is described by agents and started only by the person, after seeing the cost. The tool is a pinned release checked by hash. | `src/higgsfield.js`, `marketing.generateVideo` | marketing |
| R41 | The plan's session and weekly usage and their renewal are always visible, read without spending tokens. | `src/usage.js` | marketing |
| R42 | No credential of a social account is stored: accounts are a network and a name, as signed in on the phone. | `marketing.saveAccount` | marketing |
| R43 | Proactive by choice: with the autopilot on, the app starts work, asks for launch posts and keeps the posting rhythm on its own; it is off by default and can exclude a project. | `src/pilot.js` (`decide`), `ui.tick` | pilot |
| R44 | The autopilot never does what only the person may: publish, pay, answer, approve. It stops starting things at 95% of the plan and says why. | `pilot.brake`, `pilot.decide` | pilot |
| R45 | The autopilot does not loop: a run that ended is not restarted for 30 minutes, one that failed is not restarted at all, and each action is remembered and logged. | `pilot.remember`, `pilot.log` | pilot |
| R46 | Everything that waits for the person, across projects, is one list on the first screen and a desktop notification. | `ui.pending`, `app/main.js` | ui |
| R47 | A video is a brief, then a script of scenes, then clips: the agent writes, the person edits, and each generation is priced and started by the person. | `src/studio.js` | pilot |
| R48 | The person is told, not only shown: a daily brief of every project, a reminder for what has waited more than three hours, and the next steps the autopilot would take, offered as one-click suggestions when it is off. | `src/brief.js`, `app/main.js` | pilot |
| R49 | One conversation covers every project: the chat agent sees all boards, names the project in each action, and keeps its own files in the data folder, not in any project. | `chat.place`, `tools.allProjects` | pilot |
| R50 | Work does not depend on a window being open: closed, the app stays in the tray with the autopilot and agents running; only Quit stops them. | `app/main.js` | ui |
| R51 | What only a person can do is a task of its own: planned as such, shown at once, never given to an agent, and it gates only what depends on it. | `orchestrator.decide` (role person), `orchestrator.answer` | pilot |
| R52 | A person may allow one command in one project for good; each use is journaled, rules can be removed, and deleting is never one. | `guard.commandOf`, `ui` rules | pilot |
| R34 | The panel is reachable only from the machine it runs on, and only by the page it served. | `src/ui.js` (loopback, Host check, token) | ui |

### Stay light and observable

| Id | Requirement | Where | Test |
| --- | --- | --- | --- |
| R28 | The orchestrator spends no tokens: scheduling, verification, merging and escalation are code. | `orchestrator.js` | decide |
| R29 | Scheduling is one pure function of the board and the missions. | `decide` | decide |
| R30 | Limits are deterministic: rounds, tokens per mission, tokens per project, attempts, returns, plan cycles. | `missions.DEFAULTS`, `CONFIG` | missions, decide |
| R31 | A later round of a live session gets only what is new, not the task again. | `roundPrompt` (compact) | missions |
| R32 | Every event is one line in an append-only journal. | `journal.js` | missions, orchestrator |

## 5. What it deliberately does not do

- **No agent-to-agent chat.** Agents share a ticket, not a conversation. Free conversation is
  where most of the misalignment failures in F1 come from.
- **No model in the control loop.** A model that decides what runs next is one more thing that
  can loop, and it costs tokens on every pass.
- **No database, no daemon, no front-end build.** JSON files with a lock are enough for the
  number of tasks one project has. The control panel (`ui`) is a single page that polls the
  same functions the command line calls; it holds no state of its own.
- **No automatic merge into your branch by default.** The result is a branch you merge
  (`deliver: merge` changes that to a fast-forward).

## 6. Known limits

- Worktrees isolate files, not ports, databases or other shared services. A project whose tests
  need a fixed port should run with `concurrency 1`.
- A fresh worktree has no installed dependencies: set a `setup` command (for example `npm ci`).
- While agents work, the task worktrees exist under `.memokuly/worktrees/`. A tool that scans the
  whole project folder and does not skip dot folders may read them.
- The write check on the agent's folders is exact for file tools and for Codex (its sandbox); a
  shell command run by Claude Code can still write elsewhere, which is why the prompt, the
  `TMPDIR` redirection and the after-the-fact detection exist together.
- The token figures count what each model call read, cache hits included. They measure load on
  the usage limit, not a bill.
- The stale-lock check on the store is time based; two processes recovering from the same crash
  in the same instant could both take the lock. The window is a few milliseconds after a crash.
- Codex was not available on the machine where 0.2 was developed: its command line is covered by
  unit tests, not by a real run.

## 7. Sources

Primary:

- Anthropic, "Building effective agents": https://www.anthropic.com/engineering/building-effective-agents
- Anthropic, "How we built our multi-agent research system": https://www.anthropic.com/engineering/multi-agent-research-system
- Anthropic, "Effective harnesses for long-running agents": https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- Anthropic, "Harness design for long-running application development": https://www.anthropic.com/engineering/harness-design-long-running-apps
- Anthropic, "Effective context engineering for AI agents": https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Cemri et al., "Why Do Multi-Agent LLM Systems Fail?" (MAST): https://arxiv.org/abs/2503.13657
- SWE-AF architecture: https://raw.githubusercontent.com/Agent-Field/SWE-AF/main/docs/ARCHITECTURE.md
- SPOQ preprint: https://arxiv.org/html/2606.03115v1
- Cloudflare, durable execution for agents: https://developers.cloudflare.com/agents/runtime/execution/durable-execution/

Practice (blogs and write-ups; read as experience reports, not as evidence):

- Leases, heartbeats and drain tests: https://dev.to/odd_background_328/long-running-ai-agents-need-a-lease-a-heartbeat-and-a-drain-test-57a6
- Work attempts, leases and checkpoints: https://dev.to/odrin/why-ai-coding-agents-need-work-attempts-leases-and-checkpoints-53k4
- Postmortem of a sub-agent pipeline: https://dev.to/dibi8/multi-agent-pipeline-postmortem-5-ways-subagent-orchestration-goes-wrong-2026-i0e
- Coordinating multiple agents: https://docs.bswen.com/blog/2026-03-12-coordinate-multiple-ai-agents
- Git worktrees for parallel agents: https://www.augmentcode.com/guides/git-worktrees-parallel-ai-agent-execution and https://dev.to/sahil_kat/how-to-keep-parallel-coding-agents-from-stepping-on-each-other-e5g
- Durable agent operations and idempotency: https://thenewstack.io/durable-ai-agent-operations/
- Circuit breakers for agents: https://dev.to/agenticmotion/ai-agent-circuit-breakers-45a2
- Spec-driven development with agents: https://www.atlassian.com/software/jira/guides/agentic-engineering/spec-driven-development-jira
