# Field test: building "Passada" with Memokuly

December 15, 2026. A real project built by real agents through the orchestrator, to find out
what works and what does not. Passada is an Android app for step challenges with Pix prize
pools, with a backend and a public website.

## Result

- 20 tasks planned: 14 for agents, 6 for the person. 10 of the 14 agent tasks are done and
  reviewed by a second agent. The other 4 wait for person tasks.
- 9 runs of the orchestrator, 50 missions (1 plan, 28 work, 21 review).
- Checked by hand on a clean copy of the integration branch: 151 backend tests pass; the
  end-to-end script plays a whole challenge against the running backend and ends with "All as
  expected" (prize split to the cent, refunds, private pool, XP and levels); the site check
  passes (6 pages, 112 internal links); the Android static check passes.
- The Android app (108 Kotlin files) was never compiled or run on a device: the machine has no
  JDK or Android SDK, and installing them waits for the person (PAS-1).
- Plan usage for the week went from 54% to 59%. The orchestrator's own counter shows 61 million
  tokens for the project.

## What worked

- **Planning.** One planning mission produced 20 tasks with correct dependencies and no padding.
- **Person tasks.** The planner wrote 6 tasks only the person can do (toolchain permission, Pix
  provider account, legal check, Play developer account, hosting and domain, company data),
  each with steps and what to write back. Agent work went on around them.
- **Review by a second agent.** Reviewers found real defects: a navigation bug traced in the
  library sources, a wrong example in the README, account data leaking between sessions.
- **Worktrees and integration.** Up to three agents worked in parallel; conflicts were sent
  back to the author and resolved. Nothing was written outside the project folder.
- **No secret was committed, no account was created, nothing was paid or published.**

## What did not work

1. **One question on the critical path stops the project.** Every task depended on the first
   one; its developer asked whether it could use Docker, and the run ended. Six of the nine
   runs ended on a question that a technical lead could answer in one line.
2. **The guard refused ordinary work.** Unattended, it refused everything that reached it. A
   file written with a here-document was refused as a deletion because its text mentioned
   `rm`. Fixed during the test (here-document bodies and quoted text are ignored; a shell
   command that is none of the known heavy ones is not asked).
3. **Deleting inside the agent's own scratch folder is refused**, like any deletion. Agents
   then asked the person, repeated work, and left test servers running: a command that stopped
   a server and removed a folder was refused whole. Four servers had to be stopped by hand.
4. **A merge conflict counted as a rejected delivery.** Approved work was escalated as "sent
   back 3 times" because other tasks had been merged first. Fixed during the test.
5. **Answers do not stick.** "No Docker" was answered three times, to different missions. An
   answer goes to one task; the next agent does not know it.
6. **One task took five runs.** The README task went back and forth between author and reviewer
   over checks that could not run (Docker, a fresh clone that needed `rm`).
7. **No compiler, expensive proofs.** Without the JDK, agents proved navigation by porting the
   library's logic to JavaScript and simulating it. It found a real bug, at many times the cost
   of a build.
8. **The token counter misleads.** 61 million in the journal against 5 points of the weekly
   plan: it adds cache reads to real usage.
9. **A run without `--watch` ends at every question**, so a person (here, the operator) had to
   start it nine times.

## What to change

In order of effect on the next project:

1. **Project decisions that every agent reads.** A short list per project ("no Docker on this
   machine", "write files with the file tools"), added by the person or by an answer marked
   "applies to the whole project", and included in every mission prompt.
2. **A technical lead before the person.** A question that is not about money, accounts, law or
   secrets goes first to the chat agent, with the goal and the project decisions in view; only
   what it cannot settle goes to the person. Person tasks never go through it.
3. **Deleting inside the agent's own folders without asking.** The worktree of its task and its
   scratch folder, when every target resolves inside them. Everything else stays as it is. This
   loosens a safety check, so it is the person's decision.
4. **Stop what a mission started.** Record the processes a mission leaves listening and stop
   them when it ends.
5. **Check the tools before planning.** A setup check (compiler, SDK, Docker running) whose
   result goes into the planner's prompt, so the plan does not discover it task by task.
6. **Count real usage.** Separate cache reads from new tokens, and show the plan percentage the
   project cost.
7. **A limit per task, not only per mission.** After a number of missions on one task, stop and
   show the person the loop instead of going round again.
8. **Keep running.** The app's autopilot already restarts work; the command line should have the
   same so a headless run does not end at each question.

Items 2 and 4 of "What did not work" were fixed during the test. After it, items 1, 2, 3, 5, 6 and 7
of "What to change" were built. Item 4 is only a rule in the agents' prompt: on Windows a server
left in the background has no live parent, so the orchestrator cannot yet find it for certain.

## Second pass, after the changes

With the project decisions, the technical lead and deletion inside the agent's own folders in
place, and the toolchain allowed by the person, one run went from 10 to 13 tasks without a
single question: the toolchain was installed inside the project, the app was built (201 unit
tests, debug APK), and the reviewer rebuilt it from scratch before approving. The run before
the changes needed nine starts for 10 tasks.

- The technical lead was not exercised: with the decisions in every prompt, no agent asked.
- The guard refused two commands in the whole run. One was a PowerShell deletion inside the
  agent's own folder, which is now read too.
- New findings: the agent installed the test app on the phone that was on the cable and could
  not remove it (uninstalling was refused), and said so in its report; a build output is not
  kept anywhere when the task folder is removed, so the APK had to be built again by hand.
- Checked by hand: a clean copy of the integration branch builds the APK and passes the 201
  unit tests.
