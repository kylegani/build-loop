# Build loop

A build loop for [Claude Code](https://claude.com/claude-code). You describe a change in plain words. A team of agents writes a spec, builds the change, runs your checks and CI, reviews it, and fixes what the review found. It can build in two ways: in waves of builders working side by side, or with one owner per task who writes the tests first, runs the checks and commits. Then the loop either merges the change or gives it back to you with a list of concerns and the evidence for each.

It doesn't assume a stack. The first time, it reads your repo and writes down what it found: your frameworks and the versions you have installed, the checks your CI runs, which commands are slow or dangerous, and which files you want to review yourself whenever they change. Every agent works from that file.

## Why it exists

One agent building a small change works well. When I had several agents build something that touched many files, the same problems kept coming back, and adding to the prompt didn't fix them. This loop is the set of rules I ended up with. Where I could, I enforced a rule in the workflow script or in a hook instead of the prompt. A hook runs outside the agent, so it refuses the command whatever the agent has been told since.

- Several builders working at once edited the same files and undid each other's work. Each task in the spec now owns a set of files, and two tasks only build at the same time when they share none. If a builder needs a change in a file it doesn't own, it asks for it in its result.
- Builders wrote code for the version of a framework they remembered, not the one installed. Now anything the repo's own docs don't answer becomes a research question first, answered from the official docs for the version in your lockfile.
- Screens built from a model's defaults looked like every other generated screen, with rows of identical cards and coloured badges. A new screen is now designed against the best existing screen in your project and a few real products. It's built on its own and screenshotted at desktop and phone widths, in light and dark. Other work builds on it only after it has been reviewed.
- A task counted as done when the agent said so, with nothing checking it. Your own checks now run as scripts before any reviewer starts. The spec lists acceptance statements, which are checkable sentences that say what done means. A tests reviewer has to name the test behind each one, and a statement with no test fails the review.
- The quickest way for a fixer to make a check pass is to loosen the test or raise a threshold. Fixers aren't allowed to. A change to a test's expectation, a baseline or a budget is reported as a decision for you instead.
- Seven builders running at once used up a usage allowance before any of them reported back. The loop now starts with two agents and sets the number from how close the account is to its 5-hour and weekly limits, across every run at work, and each role gets the cheapest model that does its job well. Each builder starts from a short reading file instead of exploring the repo, and stops after a set number of tool calls. The whole run pauses when it reaches a token budget, and running it again with the same name picks up where it stopped.
- Test suites, dev servers and builds ran side by side until the machine slowed and commands timed out. An agent that waited with a sleep loop left that loop running after the agent had finished. Now only some roles may start servers, test runs and builds, one at a time, under a lock. The guard refuses sleep loops. When a run ends, it stops what its own agents left running in its worktree. It never touches a server you started yourself, or work in any other folder.
- An agent with a shell can push to main or throw work away. The guard hook refuses pushes to protected branches, force pushes, `git stash`, `git reset --hard`, and any deploy or production command you list, for every agent in the loop. Only the approver can push or merge. Your own Claude Code session is never blocked.
- A risky change could be merged with nobody looking at it. Any change to files you've marked as risky, such as auth, permissions or billing, comes back to you. So does a migration that changes existing rows, a decision nobody has made, or a check that still fails. The approver can add reasons to give a change back, but it can't remove one.
- Builders spent most of their tokens searching the code for what calls what, and one builder read 7.7M tokens of context. With [graphify](https://github.com/Graphify-Labs/graphify) installed, the loop builds a graph of the code on the run's branch, and each builder's reading says what uses its files and what they import. Asking agents to use the graph didn't change the habit, in a prompt or through a hook that stopped their searches: one feature made 27 graph queries against 1,419 searches over six runs. So the graph only feeds the reading file now.
- One fixer per file meant ten fixers and 9.3M tokens to change a few lines each. Findings now group by the task that owns the file, else by folder, with at most three fixers a round.
- A run split into a spec first and the build later lost its task graph, and built one task of seven. The spec now saves the task graph to a file, a run that stops before the build returns it, and the next run takes it as an argument. The gates, docs and approver had then run over that one task and read about 25M tokens, so verify and approve now wait until every planned task is built.
- A unit test with a timer failed in a file the change never touched, and a fixer went after it. The check script can now rerun only the failing test files once, and a pass there counts as flaky, not failed.
- Finished work reached me with nothing reviewed. Once a follow-up nobody had built stopped the checks and gates, once an uncommitted research file did, and once a script was cut off after 2 minutes. An unbuilt follow-up no longer stops them, the loop commits its own research, and slow scripts get the time they need. If no gate ran, the first line of the hand-back says so and why.
- The same mistakes came back in the next run. Each run now ends with a retro that writes one-line lessons, and the next run reads them. The retro proposes each improvement as something the loop can check: a test of the loop itself, a guard rule or a setting.

## How a run goes

```
Preflight -> Spec -> Research -> Build waves -> Checks -> CI -> Gates -> one Fix round
   -> Document -> Approve (merge and check, or hand back) -> Teardown -> Retro
```

| Stage | What happens |
| --- | --- |
| Spec | An agent turns your goal into decisions and a set of tasks, with the files each task owns and what it depends on. It lists anything only you can decide, such as pricing, legal wording, deleting data or breaking an API, and plans the tasks around it. |
| Research | A researcher answers each open question in a short write-up with its sources: design questions from design-reference tools or real products, framework questions from the official docs, common practice from a web search, and a third-party service from that service's own API docs. Builders read only the decision. |
| Build | Agents build the tasks in waves, as many at once as your usage allows. After each wave an integrator runs your checks and commits. |
| Checks and CI | Your own checks run first. With GitHub, the loop then pushes the branch, opens a pull request and reads CI's results. |
| Gates | Four reviewers: tests, screens, access (security, who can see what across the whole feature against a readiness standard kept in your repo, queries at scale and API compatibility when the change touches them) and words (the wording and the docs). On a later run of the same change each one reads only what changed since it last looked. They report problems and fix nothing. |
| Fix | Fixers get one round, grouped by file. The loop then rechecks only what failed, and anything still failing comes back to you. |
| Approve | By default the approver never merges. It reads the diff and writes its verdict on the pull request. You can let it merge into an integration branch such as `staging` once everything has passed; it then checks the deploy and reverts its own merge if something breaks. |
| Audit | Run with `stages: ["audit"]`, the loop reviews the entire repo against the readiness standard and turns what it finds into tasks for the next run. |

The full detail, including which model each role uses and who may run what, is in `.claude/skills/build-loop/reference.md`.

## Two ways to build

The stages above describe the waves flow, the default. Pass `flow: "owner"` (or set `flow` in your settings) for the owner flow:

- Tasks are grouped by what depends on what. Each task gets one owner, in order within its group.
- The owner writes the task's tests first, then the code. It runs the checks a waves builder isn't allowed to, the check script and the end-to-end suites the task touches, and commits the task.
- After a group's last task, the loop starts a fresh reviewer that never saw the owners' reasoning, and one fixer takes what it found. The loop starts it, not the owner, because an agent inside a workflow can't start a subagent of its own.
- Verify runs the same four gates, and one fixer takes every finding.

Across eight changes the waves flow read 1,246M tokens: 47% building, 17% fixing and 14% gates. The owner flow goes after the fixing, gate and relay share. I haven't settled which is better. Run both on real changes and compare tokens per merged change, CI passing first time, hand-backs and wall-clock time. `cost.md` names the flow of each run and `costs.json` records it. Then set the winner as `flow`.

## What you need

- Claude Code with the Workflow tool and custom agent types (`.claude/agents`).
- Node 18 or later, and git.
- Optional: the GitHub CLI (`gh`), signed in, for pull requests, CI and merging. Without it the loop runs your checks and tests on your machine and writes its verdict to a file.
- Optional: Playwright in the repo, for screenshots of web screens. Other projects can name their own screenshot command, or skip the screen review.
- Optional: a design-reference tool, such as an MCP server that searches real product screens. Without one, design research uses web search and your own screens.
- Optional: [graphify](https://github.com/Graphify-Labs/graphify) on the PATH, for the code graph. Without it, agents search the code the usual way.

## Install

```
git clone https://github.com/kylegani/build-loop
node build-loop/install.mjs /path/to/your/repo
```

The installer copies the skills, agent types, workflow and scripts into your repo, adds the guard hook to `.claude/settings.json`, and adds `.loop/`, `.claude/worktrees/` and `graphify-out/` to `.gitignore`. Files you already have are left alone unless you pass `--force`. Your project's settings come later, from setup.

Then open a new Claude Code session in your repo, so it picks up the new agent types, and say:

> set up the build loop

Setup starts with `scripts/loop/detect.mjs`, then reads your docs and CI. From those it records each dependency's installed version and official docs, copies the checks your CI runs, and marks which commands are slow and which are dangerous. For a project with screens, it also looks for your design docs and any design-reference tools on your machine. A readiness standard cut to your project goes into `docs/build-loop/readiness.md`.

Setup also asks you what only you can decide, such as your base branch, whether the loop may merge, and which files should always come to you. Your answers and everything it found go into `.claude/workflows/loop.config.json`, with a note beside each value saying where it came from.

## Run a change

> run the loop: let customers export their invoices as CSV

To do it step by step, make the run's worktree with `node scripts/loop/run.mjs worktree --slug invoice-export` and enter it. Then start the workflow with `scriptPath: ".claude/workflows/build-loop.js"` and `args: { goal, slug, title }`. The `build-loop` skill explains the other options, such as running only the spec first so you can read it before anything is built, or passing `base` to verify work that is already merged.

A run saves its spec, state, report and cost to `docs/build-loop/runs/<slug>/` and its research to `docs/build-loop/research/<slug>/`, on the run's branch.

## Settings

The defaults are in `scripts/loop/lib/loop.defaults.json`, each with the reason for its value. Anything you set in your project's `.claude/workflows/loop.config.json` replaces the default. These are the ones you're most likely to change:

| Setting | What it does |
| --- | --- |
| `baseBranch` | The branch runs start from and open pull requests into |
| `flow` | `"waves"` (the default) or `"owner"` |
| `approve.mode` | `"hand-back"` (never merges) or `"merge"` |
| `riskPaths` | Files that always come to you, grouped by area |
| `checks`, `builderChecks` | Your checks, and the quick ones a builder runs on its own files. A check can rerun only its failing test files once (`rerunFailed`), or run outside Claude Code's sandbox (`outsideSandbox`, below) |
| `maxFixers` | The most fixers in one round of the waves flow |
| `graph` | Build and read the code graph when graphify is installed (on by default) |
| `worktree` | Files to copy into a run's worktree, large folders to link, and the install command |
| `heavyCommands`, `forbiddenCommands`, `protectedBranches` | What the guard limits or refuses |
| `models`, `strongWhen` | The model each role uses, and when a role moves to a stronger one |
| `agents` | How many runs work at once, how many agents they share, and the percentages of the 5-hour and weekly limits at which they slow down, wind down and pause |
| `maxParallel`, `budgetTokens`, `softCaps` | How many agents a run starts with, the token budget per run, and the tool calls each role (or one label, such as `gate:ui`) makes before it reports |
| `screens`, `design` | How screenshots are taken (below), and where design references come from |
| `commitTrailer` | A line every commit ends with. Empty means none, and agents are told so |
| `outsideSandboxCommands` | Other commands that can't work inside the sandbox (below) |
| `keepAwake` | On macOS, keep the Mac from sleeping while a run works (on by default) |

### A check that can't run in the sandbox

Some checks fail inside Claude Code's sandbox whatever the code is like, such as a build that reads an env file the sandbox hides. Mark them:

```json
"checks": [
  { "name": "lint", "command": "npm run lint" },
  { "name": "build", "command": "npm run build", "outsideSandbox": true }
]
```

`checks.mjs` leaves these out of its usual call and runs them alone when called with `--outside-sandbox`. Agents are told to turn the sandbox off for that one command and no other. If the sandbox still refuses the check, the loop reports that it could not run here. It doesn't count as a failure of the code, and no fixer starts for it. Your permission settings still apply, so allow the command if you don't want to be asked.

Other commands with the same problem, such as an end-to-end runner or the loop's screenshot script, go in `outsideSandboxCommands`, by how they start:

```json
"outsideSandboxCommands": ["npm run test:e2e", "node scripts/loop/shoot.mjs"]
```

### Screenshots of signed-in screens

`screens.roles` names a saved session for each role. If `screens.start` empties your test database, those sessions stop working, so name the command that saves them again:

```json
"screens": {
  "baseUrl": "http://localhost:{port}",
  "start": "npm run serve:test",
  "signIn": "node e2e/save-sessions.mjs",
  "roles": { "admin": "e2e/.auth/admin.json", "anonymous": null },
  "limitMinutes": 20
}
```

`signIn` runs once the server answers and before the first shot, with the port in `LOOP_PORT`. A signed-in shot that lands on another page, such as the sign-in page, fails and names the route. For a route that redirects on purpose, say where it ends: `"/settings/old as admin ends at /settings"`. The script stops itself and its server after `limitMinutes`.

## Cost

A run reads tens of millions of tokens, because a feature run uses dozens of agents and each one rereads its whole context on every turn. By default a run stops building once it has read 80M tokens. It finishes the wave it's in first, and running the same slug again carries on from there. Each run writes a `cost.md` showing every agent's model, turns, graph queries, searches and tokens, and the next run uses the last three to estimate its cost before it starts.

## The machine lock

The check script and the screenshot script take a lock in `.loop/` that covers the whole machine, so they never run at the same time as each other or as another run. You can make your own e2e runs respect it too by taking the lock in your test runner's config. A run that finds the lock held exits and says what is holding it. For Playwright:

```ts
import { takeHeavyLock } from './scripts/loop/lib/heavy-lock.mjs'

// The runner takes the lock, not its workers, which load this file too.
if (!process.env.CI && process.env.TEST_WORKER_INDEX === undefined) {
  takeHeavyLock('the e2e suite')
}
```

To wait for the lock instead of exiting, pass a wait time: `takeHeavyLock('the e2e suite', { waitMs: 8 * 60 * 1000 })`.

## Checking the loop itself

```
node scripts/loop/self-check.mjs
```

The self-check confirms every loop script parses, then runs the dry run (the real workflow with stub agents in place of Claude: 223 checks, no tokens spent) and the guard's tests. Run it before and after you change the loop.

## License

MIT. See `LICENSE`.
