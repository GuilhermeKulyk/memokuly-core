# Memokuly Core

A small, proactive orchestrator for coding agents. Give it a project and a goal; it plans the
work into tasks, runs [Claude Code](https://docs.anthropic.com/en/docs/claude-code) or Codex CLI
on them in isolated git worktrees, verifies each delivery with your own command, has a second
agent review it, merges what is approved, retries what fails, and asks you only what a person
has to decide.

This is the orchestration core extracted from Memokuly, a private desktop app that runs a team of
coding agents.

```
goal -> plan -> [ task: work -> verify -> review -> merge ]* -> check the goal -> done
                        ^          |          |        |
                        +----------+----------+--------+   sent back with the reason
```

What it is built around:

- **The orchestrator is code, not a model.** Scheduling, verification, merging, retries and
  escalation spend no tokens and cannot loop on an opinion. Models run only inside missions.
- **Done means proven.** An agent's "done" is accepted only when your verification command
  passes, and a task is closed only by an agent other than its author (or by you).
- **Nothing waits silently.** A dead or stalled mission is retried on a stronger model; a task
  that keeps failing, a question, a spent budget land in one inbox with the command to answer.
- **Every agent has its place.** Each task gets its own worktree and branch, each agent its own
  folder, each run its own scratch folder. Everything lives in `<project>/.memokuly/`, which
  ignores itself in git, and is removed when it is no longer needed. Your checkout is not touched.
- **Light.** Two dependencies, JSON files, no daemon. A local app window when you want one.

Why it is built this way, with the research behind it: [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md).
How it works inside: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

- Node.js 20 or newer, and git
- To run real agents: `claude` and/or `codex` on the `PATH` (or `CLAUDE_EXE` / `CODEX_EXE`).
  The demos and the tests need neither.

## Quick start

```sh
npm install
npm test
npm run demo          # fake agents play the whole flow in the terminal; nothing is installed or called
npm run demo:ui       # the same in the app, to click around (with a chat that answers)
```

## The app

```sh
memokuly-core app         # opens Memokuly in a window of its own
memokuly-core shortcut    # Windows: puts a "Memokuly" shortcut on the desktop
```

Everything below can be done from this window instead of the command line.

- **Projects** on the left, each with its progress, a light when agents are working, and a
  count of what waits for you.
- **+ Add projects** opens a short guide and your project folders: choose one or more folders
  where you keep projects, and everything inside them is listed with an Add button. A project
  needs only its folder and, when you are ready, a sentence saying what you want done.
- Dark by default; the button next to the name switches to light.
- **Board**: the tasks by status, who is on each one, what it waits for. Click a task for its
  criteria and comments, and to leave a note for the agent. **Start**, **Stop** and
  **Plan only** are at the top.
- **Waiting for you**: questions, escalations and reviews, each with a box to answer in place.
  While a project is started from the app it keeps watching: answer, and the work continues.
- **Approvals**: a heavy command an agent wants to run (delete, database, deploy, push) waits
  for Allow or Deny.
- **Activity** and **Settings** are tabs of the project.
- **Chat** on the right: talk with an agent about the project. It reports progress, turns what
  you ask for into tasks, leaves instructions on tasks and passes your answers on. It does not
  build anything itself; the board does.
- **The bar at the bottom** shows every agent working right now, in any project.

### Two views of the first screen

**Simple** shows four numbers (what needs you, agents working, work finished in 24 hours, the
plan week), the list of what needs you, one card per project and the autopilot switch.
**Technical** adds the charts (tasks by state per project, work finished per hour, tokens per
project), every task in progress, who is working and the autopilot log. The choice is kept.

### Home and the autopilot

The first screen shows, for every project at once: what **needs you** (questions, reviews,
posts to approve, posts ready to publish, heavy commands waiting for a yes), who is **working
now**, and what the **autopilot** did. The same items arrive as desktop notifications while the
window is in the background.

The **autopilot** is a switch, off by default. On, the app acts without being asked, a few
times a minute:

- starts the agents in every project that has a goal and work to do;
- asks the promotion agent for launch posts when a project is finished;
- keeps the weekly rhythm of posts set in the project's promotion profile (at most one request
  per project per day);
- holds everything when the plan's session or week reaches 95%, or when Claude Code is not
  running on the subscription, and says why.

With the autopilot off, the same decisions appear on the first screen as **suggested next
steps**, each taken with one click.

The first screen also carries the **brief** of the last 24 hours (work finished, runs that
stopped, failed checks, posts written and published, what waits for you), counted from the
projects' journals at no token cost, and once a day it arrives as a notification. Anything
that waits for you for more than three hours is marked and you are reminded of it once a day.

It never publishes, never spends credits, never answers or approves for you. A project can be
left out of it in its Settings tab.

### Working with the window closed

Closing the window leaves Memokuly in the system tray (a green dot): the autopilot and the
agents go on, and notifications still arrive. The tray menu opens the window, switches the
autopilot, turns this behaviour off, starts the app with Windows (off unless you tick it), and
quits, which is what stops the agents.

### What only you can do

Some steps cannot be done by an agent: opening an account, paying, handing over a key, a legal
or business decision, publishing to a store. The planner writes each one as a task for the
**person**, with the steps and what to write back. It is shown at the top of the project and on
the first screen from the moment it is planned, no agent touches it, the tasks that need it
wait, and everything else goes on. "I did it" finishes it.

### Decisions, and a technical lead before you

A project keeps a short list of **decisions** every agent reads before working ("No Docker on
this machine"). Add them in the project Settings, with `memokuly-core decide <project> <text>`,
or by ticking "applies to the whole project" when you answer a question.

A question from an agent goes first to the **technical lead** (the chat agent). It answers what
is technical or about process and may record a decision; anything about money, accounts, keys,
licences, publishing, law, user data or what the product does is passed to you. Tasks for the
person never go through it. Turn it off with `set <project> lead false`.

Other things the orchestrator does on its own: before planning it checks which tools the
machine has and tells the planner; a task that twelve missions could not close is shown to you
instead of going round again; an agent may delete inside its own task folder and scratch
folder without asking (never `.git`, never anything outside); and the usage shown separates new
tokens from cache read again.

### Standing rules

When an agent asks to run a heavy command, "Always allow in this project" turns that one
command (for example `git push`) into a rule for that project: it is not asked again, and each
use is written in the project journal. Rules are listed and removed in the project Settings.
Deleting files or history never becomes a rule.

### One conversation about everything

On the first screen the chat is with the same agent (Jairo by default), but about **all
projects at once**: ask how everything is, what to do first, or ask for work in any project
without opening it. It sees every board and may read every project folder; it still cannot
start agents, publish or answer for you. Inside a project the chat is about that project only.

### The video studio

In the Promotion tab, a video is planned before anything is spent:

1. **Brief**: title, subject, context, what the video is for, format (vertical, square, wide),
   look and feel, target length, model, audience, call to action.
2. **Script**: ask the promotion agent for it (or for a rewrite, with a note). It writes a hook,
   the caption, and the scenes: what is seen, what is said, the words on screen, the seconds.
3. **Scenes**: edit, add or remove any scene. Each one shows its cost in credits before you
   generate it; only your click generates. A scene whose picture changes loses its old clip.
4. **Post**: a generated clip becomes a post waiting for your approval, with the video's caption.

Clips are generated one scene at a time; joining them into one file is left to a video editor.

### Promotion: posts published from your phone

Every project has a **Promotion** tab, run by an agent with the role `marketing` (Nina by default).

1. **Accounts**: register the networks and account names of the project (Instagram, TikTok,
   YouTube, X, Threads, Facebook, LinkedIn, WhatsApp, Telegram, Reddit, Pinterest, Kwai) and
   what is posted on each. No password is stored: the phone is already signed in.
2. **How the project speaks**: what it is, who it is for, tone, kinds of content, usual
   hashtags, what to avoid, link, call to action, posts per week.
3. **Ask for posts**: the agent reads the project and the profile and drafts posts, one per
   account, each with its caption, hashtags and the picture or video it needs.
4. **You decide**: approve, ask for a change (the agent rewrites it) or refuse. Nothing is
   published without your approval.
5. **Publish from the phone**: with an Android phone on the USB cable, "Publish from the phone
   now" hands the approved post to the agent, which copies the media, opens the network's own
   new-post screen through Android's share, checks the account, and publishes. It reports the
   result; a post it could not confirm is marked failed, never published.

The phone answers the agent only while one approved post is being published, through a closed
list of actions (read the screen, tap, swipe, type, a few keys, open the app, share the post's
own media). Every action is written to `phone-actions.jsonl` in the data folder. The agent
is told never to type a password or a code; if an app asks to sign in, it stops.

### Connections

- **Android phone by cable**: needs `adb` on the computer (`winget install Google.PlatformTools`)
  and USB debugging on the phone; the screen shows the steps and whether the phone is ready.
  ADBKeyboard on the phone is needed only to type accents and emoji.
- **Higgsfield** (optional): the app installs the official command-line tool (a pinned release,
  checked by SHA-256) and you sign in in the browser. The promotion agent can then describe a
  video for a post; you see the cost in credits and only your click generates it.
- **Claude plan**: the session and weekly usage of your plan and when each renews, read from
  Claude Code's own `/usage` (it spends no tokens). It is always visible at the bottom left.

The chat agent is the first agent with the role `chat` (`assistant` by default). To give it a
name and a method of its own, point it at a skill or prompt file:

```sh
memokuly-core add-agent jairo --name Jairo --roles chat --model sonnet --instructions ./skills/jairo/SKILL.md
memokuly-core add-agent assistant --disable
```

The app is a desktop program (Electron): a native window that loads its screen from disk and
calls the core inside the same process. There is no server, no port and no address. The page
gets exactly two functions from the app (call the panel, pick a folder) and nothing else from
Node. Electron is an optional dependency, installed with `npm install`; without it,
`memokuly-core ui` serves the same page to a browser tab on 127.0.0.1. The screen is in
Portuguese when the system is.

From the command line, on a real project (a git repository with at least one commit):

```sh
memokuly-core init "My app" ./my-app --prefix APP --verify "npm test" --setup "npm ci" \
  --goal "Add a /health endpoint that returns the version, with a test"
memokuly-core up my-app
```

`up` plans the goal, then works until the project is done or until only you can move it. It
prints one line per event; heavy commands an agent tries (deleting, databases, deploys, pushes)
wait for `y`/`n` in the terminal. When it ends, the result is on the branch
`memokuly/integration` for you to merge.

```sh
memokuly-core status my-app            # progress, running missions, tokens, what waits for you
memokuly-core inbox my-app             # questions and escalations, each with the command to answer
memokuly-core answer my-app APP-3 "Use the free tier."
memokuly-core up my-app                # continues where it stopped
```

Without `npm link`, use `node bin/memokuly-core.js` in place of `memokuly-core`.

## Commands

| Command | What it does |
| --- | --- |
| `app` | The desktop app. |
| `ui [--port 4477] [--no-open]` | The same page in a browser tab. |
| `shortcut [--dir folder]` | A desktop shortcut for the app (Windows). |
| `init <name> [folder] [--prefix ABC] [--goal text] [--verify cmd] [--setup cmd]` | Registers a project. |
| `set <project> <key> <value>` | Changes `goal`, `verify`, `setup` or a config key (below). |
| `add-agent <id> [--engine claude\|codex] [--model M] [--roles dev,planner,reviewer] [--parallel n] [--instructions file] [--full-access] [--disable]` | Adds or changes an agent. |
| `add-task <project> <title> [--body text] [--complexity low\|medium\|high] [--after APP-1,APP-2] [--accept "a; b"] [--verify cmd] [--priority n] [--role dev]` | Adds a task by hand. |
| `plan <project> [goal]` | The planner creates the tasks and stops, so you can read the plan first. |
| `up <project> [--goal text] [--watch] [--unattended] [--concurrency n] [--rounds n] [--budget tokens] [--verbose]` | Runs the project. `--watch` keeps waiting for your answers instead of exiting; `--unattended` denies every heavy command instead of asking. |
| `stop <project>` | Asks a running orchestrator to stop. Work resumes with the next `up`. |
| `status [project]`, `list [project]`, `inbox [project]`, `log <project>` | What is going on, what waits for you, what happened. |
| `answer <project> <task> <text>` | Answers a question or an escalation and releases the task. |
| `resume <project>` | Clears a project-level stop (budget, planning, final verification). |
| `approve <project> <task> --agent <id> --result text`, `return ... --reason text` | Review by hand. |
| `gc <project>` | Removes leftover run folders, scratch folders and merged worktrees. |
| `run <project> <task> [--agent dev] [--rounds 8]` | One agent on one task, without the orchestrator. |

`up` exits with 0 when the project is done and with 2 when it is waiting for you, so it can be
called from a script or a scheduler.

## How work flows

Work is organised as tickets on a small board:

```
todo -> doing -> review -> done -> merged
          \-> blocked   (waits for a person: the inbox says why)
```

- A ticket has a title, a body, acceptance criteria, the tickets it depends on, a complexity
  (`low`/`medium`/`high`), a role and a comment history. With a project prefix it gets a public
  id such as `APP-1`.
- A ticket starts when everything it depends on is approved and merged, on a free agent with
  its role, in its own worktree (`.memokuly/worktrees/t1`) and branch (`t1-short-title`).
- A mission is one agent on one ticket for up to `rounds` rounds. Each round ends with a
  one-line JSON report (`{"status":"continue"|"question"|"done","done":"..."}`).
- On "done" the orchestrator commits what is uncommitted and runs the verification command. A
  failure goes back to the same agent with the output. A pass moves the ticket to `review`.
- A reviewer agent (never the author) reads the diff, runs the proof and calls `approve_task` or
  `return_task` with the reason. Approved work is merged into `memokuly/integration` by the
  orchestrator; a merge conflict goes back to the author with the files named.
- A mission that fails, stalls or runs out of rounds or tokens is retried with a fresh context,
  one model tier higher. After `maxAttempts` failures or `maxReturns` returns the ticket is
  handed to you.
- When every ticket is merged, the planner checks the goal against the real project and may add
  what is missing (a bounded number of times), and the verification runs once more on the
  integration branch.

## Agents and their folders

Four agents exist from the start: `dev` (roles `dev` and `planner`), `reviewer`, `assistant` (role `chat`: Jairo, the one you talk to) and `marketing` (role `marketing`: Nina, who drafts and publishes posts). Add more to
work in parallel:

```sh
memokuly-core add-agent dev2 --roles dev
memokuly-core add-agent dev --parallel 3        # or let one agent run several missions at once
memokuly-core add-agent codex-dev --engine codex --roles dev
```

```
<project>/.memokuly/
  agents/<agent>/notes.md           the agent's own notes for this project; kept
  agents/<agent>/runs/<mission>/    config of one run; removed when the mission ends
  agents/<agent>/tmp/<mission>/     scratch (TMPDIR, TEMP and TMP point here); removed when the mission ends
  worktrees/<task>/                 the task's working copy; removed when the task is merged
  worktrees/_integration/           where approved work is merged; removed when the project is done
  events.jsonl                      the journal
```

Agents are told to create nothing outside these folders, their temp variables point inside
them, a write elsewhere is detected after each round and reported, and the guard refuses file
writes outside when it is asked. A finished project keeps only the notes and the journal.

## Configuration

Per project, with `set <project> <key> <value>`:

| Key | Default | Meaning |
| --- | --- | --- |
| `verify` | none | Command that proves a delivery (tests, build, lint). Without it only the review stands between an agent's word and `done`. |
| `setup` | none | Command run once in every new worktree (for example `npm ci`). |
| `concurrency` | 3 | Missions at the same time. Always 1 outside a git repository. |
| `rounds` | 8 | Rounds per mission. |
| `review` | `agent` | `agent`, `human` (every delivery waits for you) or `none` (a passing verification closes the task). |
| `maxAttempts` / `maxReturns` | 3 / 3 | Failures and returns before a task is handed to you. |
| `maxPlanCycles` | 3 | The first plan plus goal checks. |
| `tokenBudget` | none | Tokens for the whole project; when spent, new work stops and you are asked. |
| `deliver` | `branch` | `merge` fast-forwards your checkout to the integration branch at the end. |
| `notify` | none | Command that receives inbox and completion events as JSON on stdin. |

Globally:

| Setting | Where | Default |
| --- | --- | --- |
| Data folder | `MEMOKULY_CORE_HOME` | `~/.memokuly-core` |
| Routing table, reserve model, mission effort | `<home>/router.json` | `{"table":{"low":"haiku","medium":"sonnet","high":"opus"},"reserve":"sonnet"}` |
| Agents | `<home>/agents.json` or `add-agent` | `dev` and `reviewer` on Claude Code |
| Free push branches | `createGuard({ freeBranches })` | `/^(?:test|t\d+(?:-[\w.-]+)?)$/` |

The token numbers count what each model call read, cache hits included: they track the load on
your usage limit, not a bill.

## Using it as a library

```js
const store = require('memokuly-core/src/store');
const orchestrator = require('memokuly-core/src/orchestrator');

const p = store.addProject({ name: 'Demo', path: process.cwd(), goal: 'Write a README', verify: 'npm test' });
const { done, stop } = orchestrator.run(p.slug, { emit: console.log });
const end = await done;        // { status: 'done' | 'waiting' | 'stopped', inbox, tokens, project }
```

`orchestrator.run` and `missions.execute` accept any `engine` with
`run(opts, emit) -> { done: Promise, stop() }`; see `examples/orchestrated/demo.js` for a fake
one. `orchestrator.decide(project, { missions, agents, cfg, git })` is the scheduler as a pure
function, if you want to drive the board yourself.

## Safety notes

- Without `fullAccess`, Claude Code runs in `auto` permission mode and heavy commands go to the
  guard: a prompt in the terminal, or a refusal when the run is unattended. Codex runs in the
  `workspace-write` sandbox (no network, writes only inside its folders).
- Agents cannot push, merge or close their own work: merging is done by the orchestrator, and
  only into the integration branch.
- The verification and setup commands are yours and run outside the guard. Agents cannot set them.
- User hooks are disabled inside agent runs.
- With `fullAccess` the agent is trusted and nothing is asked. Use it only in a disposable environment.

## License

MIT, see [LICENSE](LICENSE).
