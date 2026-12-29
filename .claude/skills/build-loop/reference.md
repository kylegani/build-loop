# How the build loop works

## The stages

```
Preflight -> Spec -> Research -> Build (waves, or owners) -> Checks -> CI -> Gates -> Fix round
   -> Document -> Approve (merge and check, or hand back) -> Teardown -> Retro
Audit (on its own): the whole repo against the readiness standard -> a task graph for the next run
```

| Stage | What happens | Agent type |
| --- | --- | --- |
| Preflight | Refuses to run outside the run's own worktree. Registers the run, reads the settings, earlier state and the newest 20 lessons (the whole answer is checked against a sha256, asked for again, up to three times in all when it doesn't match, then the run stops), and estimates the cost from earlier runs. | `loop-runner` |
| Spec | The goal becomes decisions and a task graph, saved as `tasks.json` beside the spec. Each task owns its files, names its areas, asks a research question for anything new, answers the readiness standard, and tags its acceptance statements. Every choice only the owner can make, and every conflict between the project's rules and its design sources, goes in `forOwner` with a recommended answer. While any is open the run stops after research, with the questions in `decisions` and `waitingOnOwner: true`; the owner's answers go in `args.decisions` for the next run, and the spec, builders and words gate follow them. | `loop-spec` |
| Research | One researcher and one write-up per task, for at most two questions (a task with more has the rest logged and left out), each from one kind of source: design-reference tools or real products for design, official documentation for the installed version for framework conventions, web search with sources for industry practice, the vendor's own API docs for vendor behaviour. Builders read only the decision. The loop commits the spec, the task graph and the write-ups afterwards, with research or without, so the worktree is clean when the base branch is taken in. | `loop-researcher` |
| Preview | A new screen or redesign is built alone, shot at every width and theme, reviewed, and fixed before anything builds on it. | `loop-builder`, `loop-gate`, `loop-fixer` |
| Build | In the waves flow: waves of tasks whose dependencies are done and whose files don't overlap, two at a time. In the owner flow: one owner per task, in dependency order within each group of connected tasks, then a fresh review of the group. Each agent starts from `scripts/loop/context.mjs`: the stack and versions, only the doc sections its areas need, the newest 20 lessons, and what uses its files. The lessons go only there and to the spec, never in the shared prompt as well. It designs its own screen with `screen-design`. | `loop-builder` or `loop-owner`, `loop-reviewer` |
| Integrate | Waves flow only, after each wave: the check script, fixes where tasks meet, and one commit. Owners commit their own tasks. | `loop-integrator` |
| Checks | `scripts/loop/checks.mjs` runs the project's own checks, copied from CI. A failure goes straight to a fixer with the error text. Checks marked `outsideSandbox` run in a second call (`--outside-sandbox`), the only command any agent is told to run with the sandbox off. One the sandbox still refuses is reported as "could not run here", with no fixer. | `loop-runner` |
| CI | With GitHub: the branch is pushed, a pull request opened, and its checks read. A result for an older commit counts as still running. The gates start only once CI has a result for the pushed commit: a push that fails, or CI still running after every wait, stops Verify with the reason in `verifyStopped`. Without GitHub the stage is skipped and the tests gate runs the tests. | `loop-runner` |
| Gates | Only what needs judgement, in four gates in both flows: tests (CI's failures, and every acceptance statement traced to a test), ui (screenshots), access (the security-check skill, then every role and another account or tenant across the whole feature; when a task changes queries, also paging, bounded queries, indexes and a query per row; when a task changes an API, what breaks its clients) and words (copy and docs). Each access and words finding starts with its lens (`[security]`, `[access]`, `[scale]`, `[api]`, `[copy]`, `[docs]`). Gates review the diff without `docs/build-loop/`, which the Document stage rewrites afterwards. On a later pass of the same slug each gate gets its own earlier findings and reviews only the diff since the commit it last judged (saved as `gates` in `state.json`). Gates fix nothing. The loop decides whether a gate passed, not the gate: it passes with no blocker, no major and no untested acceptance statement. Minor findings never fail a gate; they go in `minor` and the report. In the owner flow a preview's minor findings join the fix round when there is one, and never start one. A gate agent that returns nothing counts as a failed gate with that reason, with nothing sent to a fixer. | `loop-gate`, `loop-reviewer` |
| Fix | One planning call turns every failing check, blocker, major finding and untested statement, the same problem from two gates once, into fix tasks in the task schema, at most `maxFixers` (one in the owner flow). Each task owns the files its findings cite; a finding the plan leaves out is grouped by the loop, so none is dropped. Fixers build the tasks like a wave, and one that returns nothing runs once more. Then the checks and CI. A finding counts as fixed only when a commit after the gate touched the file it cites, or when a fixer ran what it asked for, the run passed, and the gate's recheck accepts that as proof; each recheck gets exactly what its gate sent. A further round (up to `maxFixRounds`) runs only when the last one fixed something. What still fails goes to the lead. | `loop-spec`, `loop-fixer` |
| Document | Conventions recorded, the run report written and committed. It gets what the fixers did and ran, and every open item with an id, and returns the ones that are settled now. A check it saw pass is run again by script. | `loop-integrator` |
| Approve | Merges and checks the result, or hands back (below). A certain hand-back needs no approver: the loop writes and posts it. | `loop-approver` |
| Teardown | Always runs. Stops heavy processes its own agents left in the run's worktree (one whose folder can't be read is left alone and named), releases the locks, writes the cost report. | `loop-runner` |
| Retro | Lessons as prose in `lessons.md`, and every proposed change to the loop typed: the kind of check (a dry-run case, a script check, a guard rule, a setting, or a prompt when no check can hold it), the loop file it goes in, the problem, the evidence (an agent's label and the words of its result) and the check. The loop appends them to `proposals.json` (below). | `loop-retro` |

## The two flows

`args.flow`, or the `flow` setting, picks how the Build, Verify and Fix stages work. Spec, Research, Document, Approve and Retro are the same in both.

- **waves** (the default): a builder per task that can't run the heavy checks, an integrator per wave that runs them and commits, the four gates, and up to `maxFixers` fixers.
- **owner**: tasks are grouped by their dependencies. Each task gets one owner, in dependency order within its group. The owner writes the task's tests first, runs the builder checks, the check script and the end-to-end suites the task touches itself (one heavy process at a time), and commits the task. After a group's last owner, the loop starts a fresh reviewer that never saw the owners' reasoning, and one fixer takes what it found. The loop starts that reviewer rather than the owner, because an agent inside a workflow can't start a subagent of its own. Verify runs the same four gates; one fixer takes every finding. A task an owner left partial gets a second pass, and what depends on it waits for it. Follow-ups other agents asked for get a third. A follow-up also owns the tests beside its files, and its owner may close it as already done or as work for a later part. One still unbuilt after that never keeps the gates from running: it is listed in the hand-back.

Across eight changes the waves flow read 1,246M tokens: 47% building, 17% fixing and 14% gates. The owner flow goes after the fixing, gate and relay share. Compare the two on your own changes by tokens per merged change, CI passing first time, hand-backs and wall-clock time (`cost.md` names the flow and `costs.json` records it), and set the winner as `flow`.

## The code graph

When graphify is on the PATH and `graph` isn't false, the worktree command builds a code-only graph of the run's branch in `graphify-out/` (local, tree-sitter, no tokens; about 40 seconds on a large repo). `context.mjs` rebuilds it when it is older than the branch's last commit, never beside a heavy process, and adds "How your files connect" (what uses each owned file and what it imports) to every prepared reading. Only heavy roles may rebuild the graph.

That is all the graph does. Prompts that told agents to query it, and a hook that stopped an agent's first search for a code name, didn't change the habit: Minerva's first feature made 27 graph queries against 1,419 searches. Both are gone. `cost.md` still counts each agent's graph queries and searches.

## When the approver merges

Only in `approve.mode: "merge"`, which needs GitHub, and only when the checks, CI and every gate passed, no decision is open, nothing is left unbuilt, and `scripts/loop/ship.mjs risk` finds nothing. The risk check reads the diff: a path in `riskPaths`, or a migration that changes existing data (`dataChangingSql`). Docs and tests never count. The approver reads the diff too and may add a reason to hand back, never remove one.

After a merge it waits for the deploy (`approve.deployWorkflow`), checks the site serves the merge commit (`approve.versionCheck`), runs the smoke command and proves the acceptance statements tagged `[deployed]`. A failure in the run's own work gets one fix round and a second merge; if that fails too, the approver reverts its own merges so the base branch is never left broken, and hands back.

In `"hand-back"` mode (the default) the approver never merges. It writes its verdict on the pull request: ready, or the concerns that stop it.

When the hand-back is certain, no approver runs, because it may add a reason but never remove one. Certain means a risk path changed, a check or CI doesn't pass or couldn't run, a gate fails or none ran, a decision is open or work is left unbuilt. The loop writes the hand-back itself from the latest results (the reasons, what was tested and by whom, what is still open, what was settled since the gates, what the fixers did), saves it as the run's `handback.md` and, with GitHub, posts it with `ship.mjs comment`. Only the approver may comment, so that one command is relayed by the runner's model under the approver's agent type.

When no gate judged the change, whatever the reason, the hand-back's first line says so and why. What the document step says it settled changes what the hand-back lists as open, never whether the change may merge.

A hand-back says the outcome, each concern with its evidence, what was tested and what couldn't be.

## Models

Each role runs on the model its work needs (`models` in the settings):

| Model | Roles |
| --- | --- |
| Haiku | the runner, which only relays a script's output |
| Sonnet | integrators, the retro, builders of tasks with no screen, access, API or risky path, builders of follow-up tasks that edit one or two files off the risk paths (even in ui or auth), research from official or vendor docs, the tests and words gates |
| Opus | owners, the spec, the fresh reviewer and audit reviewers, the UI and access gates (access at high effort), design previews and design research, fixers, the approver, and any other builder whose task has a screen, a design risk, auth, the API or a risky path |

A builder that returns nothing or stops part way is retried on the strong model. `cost.md` records each agent's model, so the retro can compare first-pass gate failures by model. `args.model` forces one model for every agent.

## Who may run what

Rules live in the agent types and the guard hook (`scripts/loop/guard.mjs`), which a run's prompt can't change. The shared prompt doesn't repeat the rules the agent files carry; with `useAgentTypes` off it does, because nothing else carries them. The main session is never blocked.

| Role | May run |
| --- | --- |
| builder, researcher, spec, reviewer, retro | reading, writing their own files, and the per-file builder checks |
| owner, gate, integrator, fixer, runner | servers, e2e and screenshot runs, builds and the check script, one at a time under the machine's heavy lock |
| owner, integrator, fixer, approver | `git commit` |
| approver | pushing, merging, reverting, pull request comments |
| nobody in the loop | protected branches, force pushes, `git stash`, `git reset --hard`, `git clean`, and every command in `forbiddenCommands` |

## Controls

- **Worktrees.** Every run works on its own branch in its own worktree under `.claude/worktrees/`. Locks live in `.loop/` beside the shared `.git`, so they hold across every worktree on the machine.
- **One copy.** The preflight (`run.mjs start`) refuses to run when any loop file differs from what `install.mjs` recorded in `.claude/build-loop.manifest.json`, or is missing, and names each one. A copy installed before the manifest existed runs with a warning until it is installed again.
- **Several runs at once.** Each run works from its own Claude Code session, in its own worktree, with its own record (`.loop/active/<slug>.json`), stop switch, port, prepared reading, screenshots and costs. `agents.maxRuns` (3) run at most. A run whose session has ended, or that nothing was heard from for `abandonedLockMinutes`, gives its place back. One session runs one loop at a time.
- **Agents follow usage.** The runs share one number of agents, set from how much of the 5-hour and weekly limits is used and how fast it rises (`agents` in the settings, `scripts/loop/lib/runs.mjs`):

  | Level | When | What happens |
  | --- | --- | --- |
  | unknown | no reading has changed for `freshMinutes`, or the 5-hour figure is missing | at most `maxParallel` agents a run, `unknownTotal` in all |
  | grow | room to spare | one more agent every `changeMinutes`, up to `maxTotal`, when a run has work for it |
  | hold | on course to come close, or too soon after a change to tell | no change |
  | slow | on course to pass `drain` before the 5-hour reset | half as many |
  | drain | past `drain` | one agent a run; the newest others are told to save and finish |
  | stop | past `stop` | every agent but those that save work is told to finish; runs commit, save and end with `paused` |

  Past the weekly `slow` at most half of `maxTotal` work, whatever the level. Drain and stop hold until the reset, however old the reading.

  A wave asks for its share when it starts and each time an agent ends with tasks waiting. A smaller share never cuts an agent off: the guard hook winds agents down only at drain and stop, and each gets 8 more commands to save its work. A gate, review or spec that was wound down is run once more or counts as no result, never as a pass. If the account does reach a limit, Claude Code itself holds the workflow and goes on after the reset, while the session stays open.
- **Where the reading comes from.** Claude Code gives the percentages to the status line only, so `scripts/loop/usage-line.mjs` is the project's status line and saves them. Agents in every session and project use the same allowance, so work elsewhere shows up in the percentages.
- **Taking in the base branch.** Other runs merge while one works. The branch takes in the base branch before its checks, and again before the approver merges, with checks and CI run again when something came in. A conflict, or two migrations with one number, goes to a fixer once and then to the owner. The loop's own records join by themselves. `ship.mjs merge` refuses a branch that lacks something merged since.
- **One heavy process at a time.** The check script and screenshots take the heavy lock, whichever run they belong to. A check that finds it held waits its turn, and waiting is never reported as a failure. A project can take it in its own e2e runner too (see the README).
- **Screenshots.** `shoot.mjs` runs `screens.signIn` first, fails when a signed-in shot lands on another page than the one asked for, and stops itself and its server after `screens.limitMinutes`.
- **Awake.** On macOS a run keeps the Mac from sleeping (`caffeinate -i`) until it finishes, unless `keepAwake` is false. A small process watches the run's record and ends within seconds of finish, or 2 hours after the run was last heard from.
- **Commit trailers.** With `commitTrailer` empty, every prompt that asks for a commit says it ends with no trailer line.
- **A stop switch.** `node scripts/loop/run.mjs stop`; the guard then refuses every subagent's next command.
- **No polling.** The guard refuses sleep loops; the scripts wait in the foreground in pieces under 10 minutes.
- **Script output.** The loop reads the first complete JSON object a runner returns, whatever text follows it, and runs a runner once more when it returns no JSON. A payload written for a script carries the sha256 of its JSON, in the prompt and as `--sha256`, so the script can refuse a payload the runner changed. A refused payload is written once more. If the run state still isn't saved, the report and the hand-back say so. A script that can wait or run long is given Bash's full 10 minutes.
- **Quoting.** Every value an agent made (task ids, sections, file names, research paths) is quoted before it goes into a command another agent runs. The slug, run id and base must be plain, or the run stops before it starts.
- **Budget.** `budgetTokens` read per run. Each state save returns what the run has read so far, so the build checks it after a wave (or a pass of owners) with no separate call, and pauses when over; fix rounds stop too. The same slug resumes.
- **Resume.** A commit after each wave or task, and `docs/build-loop/runs/<slug>/state.json`, which holds each task's status, the follow-up tasks the run made, open findings, and each gate's last verdict and commit. The planned tasks' briefs live only in the spec's `tasks.json`. A run with no spec stage needs the graph as `args.tasks`: a run that stops before the build returns it as `taskGraph`, with the research decisions it found, so a run split as `["spec", "research"]` and then the rest builds the same task graph.
- **No gates on unfinished work.** Verify waits while the state lists a planned task that isn't built, even one this run never loaded, and the run is handed back saying so. Gates over part of a change read as much as over all of it, and their verdict is about the wrong thing.
- **Verifying after the fact.** `args.base` moves every diff, the check script and the risk check off the base branch, so work already merged can be verified against the commit before it.
- **Soft caps by label.** A label's own cap in `softCaps` (`"gate:ui"`) wins over its role's: the UI gate spends most of its tokens on screenshots.

## Improving the loop

The loop changes only in its own repo, and every project runs an installed copy. Three copies once drifted apart by up to 129 lines while all said version 2.0, so a copy changed by hand no longer runs (Controls, One copy).

- **Proposals.** Each retro appends its typed proposals to `docs/build-loop/proposals.json` with an id, the run id and the date (`run.mjs save --proposals`). The preflight reads the file: it gives the retro the open ones, so a repeat names the earlier id in `repeats`, and it logs a warning (and returns it in the result's `warnings`) for every problem that came back in two or more runs. Five retros once returned 37 proposals as sentences and none became a check, while "every finding needs a fix task" was a lesson in all four passes.
- **Replay.** `node scripts/loop/replay.mjs --journal <journal.jsonl>` runs the workflow with every agent answered from a real run's journal, by label and in order, at no token cost, and prints the result. Labels the journal lacks get the dry run's canned answers and are listed. A fault seen in a run becomes a failing test: replay the run, assert the fault, fix, assert it is gone.
- **Maintaining.** The `loop-maintain` skill, used in the loop's own repo and never installed, takes the open proposals, writes the failing test for each first (a dry-run case, a replay assertion, a guard or script test), fixes it, runs the self-check and opens one pull request for the owner. Once it is merged and installed, `run.mjs proposals --close <ids> --by <pull request>` closes them and marks the lessons they name `[done]`, which takes those lessons out of what agents read.
- **A fix made in a project.** `node install.mjs --sync <project>`, run in the loop's own repo, copies the project's changed loop files back into its working tree, merged with what changed there since the install, and commits nothing. Review it and send it as a pull request.

## Files a run writes

```
docs/build-loop/
  readiness.md            the standard (written at setup)
  lessons.md              one line per lesson, newest last; "- [done]" once a check covers it
  proposals.json          every retro's typed proposals, open or closed
  costs.json              every run's cost by role, for the next estimate
  research/<slug>/        one write-up per research question
  runs/<slug>/            spec.md, tasks.json, state.json, report.md, cost.md, handback.md
.loop/                    locks, the stop switch, screenshots, prepared reading (not committed)
graphify-out/             the code graph of the branch (not committed)
```
