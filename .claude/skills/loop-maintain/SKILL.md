---
name: loop-maintain
description: Maintain the build loop in its own repo. Turn the open retro proposals in a project's docs/build-loop/proposals.json into checks, each with a failing test written first, bring home a fix made in a project's copy, and open one pull request for the owner. Use when asked to work through the loop's proposals, to fix the loop after a run, or to send a project's loop change back. Never use inside a project that has the loop installed.
---

# Maintaining the build loop

The build loop changes in one place: its own repo, the one with `install.mjs` at its root. Every project runs an installed copy, and a run refuses to start when its copy differs from what `install.mjs` recorded in `.claude/build-loop.manifest.json`. So a fix is made here, tested here, and installed again.

Each run's retro writes typed proposals to the project's `docs/build-loop/proposals.json`: a kind of check, the loop file it goes in, the problem, the evidence (an agent label and the words of its result) and the check. This skill turns open proposals into checks.

## Before you start

1. Make sure you are in the build loop's repo: `install.mjs` is at the root and there is no `.claude/build-loop.manifest.json`. If there is a manifest, you are in a project: stop, and say the work belongs in the build loop's repo. Never edit an installed copy.
2. Ask for the project's path if you weren't given it.
3. Run `node scripts/loop/self-check.mjs`. It must pass before you change anything. Make a branch.
4. Run `node install.mjs <project> --check`. If it lists changed files, someone fixed the loop in the project. Run `node install.mjs --sync <project>`: it copies those files back into this working tree, merged with what changed here since the install, and commits nothing. Review the diff, keep what is right, and commit it on its own.

## Pick the proposals

1. Read `<project>/docs/build-loop/proposals.json`. Work on the ones with `status: "open"`.
2. Start with the problems that came back. The project's preflight logs a warning naming each group of proposals for the same problem across two or more runs; proposals that share a `repeats` id, or say the same thing, are one problem. Fix the problem once and close the whole group.
3. Read the evidence before trusting the proposal. The retro sees a summary, so it can name a symptom: one proposed a `requireCiResult` setting when the cause was how the workflow parsed the runner's text. Find the cause in `.claude/workflows/build-loop.js` or the script the evidence points at, and fix that.
4. Leave out product bugs (a missing test in the project, a wrong message). Those are the project's follow-ups. Say so in the pull request.

## One proposal at a time: the failing test first

For each problem, write the test before the fix, run it, and see it fail for the reason the proposal names. A test that passes before the fix proves nothing. The proposal's kind says which check it asks for; a fault seen in a real run is often best held by a replay assertion whatever its kind.

| Check | Where the test goes |
| --- | --- |
| dry-run case | A scenario in `.claude/workflows/dry-run.mjs`. The stub agents and their options (`behaviour`) are in `.claude/workflows/dry-run-stubs.mjs`. |
| replay assertion | When a real run showed the fault, replay it (below) and assert the fault in `scripts/loop/replay.test.mjs`. |
| guard rule | A case in `scripts/loop/guard.test.mjs`. |
| script check | A test beside the script, `scripts/loop/<script>.test.mjs`, on a throwaway repo from `scripts/loop/lib/test-repo.mjs`. |
| setting | A default in `scripts/loop/lib/loop.defaults.json` with its `Why`, and a dry-run case or script test that shows the setting changes what the loop does. |
| prompt | Only when no check can hold it. Add a dry-run case that the prompt carries the rule. |

### Replaying a real run

Claude Code keeps a journal of every workflow run: one line when an agent starts, with its label, and one with its result. It is in the session's folder, `~/.claude/projects/<project folder>/<session id>/subagents/workflows/wf_<id>/journal.jsonl`; the run's `cost.md` names the run.

```
node scripts/loop/replay.mjs --journal <journal.jsonl>
```

This runs today's workflow with every agent answered from the journal, by label and in order, at no token cost, and prints the workflow's result. A label the journal lacks (the workflow has changed since) gets the dry run's canned answer and is listed under `filled`; `unused` lists recorded answers nothing asked for. `--args '<json>'` sets the run's args (the journal doesn't hold them; stages and tasks are worked out from the labels), `--workflow <file>` replays another copy of `build-loop.js` (for example the one before your fix, from `git show <commit>:.claude/workflows/build-loop.js`), and `--prompts` adds every prompt to the output.

For the test, cut the journal down to the lines that show the fault and write a small fixture in `scripts/loop/fixtures/`. Rewrite every text in it: no names, email addresses, secrets, keys, real URLs or company names. `scripts/loop/fixtures/minor-gates.journal.jsonl` and its test in `scripts/loop/replay.test.mjs` are the pattern.

### Then the fix

1. Make the smallest change that makes the test pass, in the file the proposal targets or where the cause is.
2. Run the test, then `node scripts/loop/self-check.mjs`.
3. Commit the test and the fix together as one conventional commit (`fix(fix-round): ...`), with the proposal ids in the body.
4. If the change alters what a stage does, update `.claude/skills/build-loop/reference.md` and, when it changes how a run is started or read, `.claude/skills/build-loop/SKILL.md`.

## The pull request

Open one pull request for the owner, and never merge it. List:

- each proposal it closes: the project, the id, the problem, and the test that now holds it;
- each open proposal it leaves, and why (a product bug, not enough evidence, needs the owner's decision);
- any change brought home with `--sync`.

## After the owner merges

1. Install the loop into the project again: `node install.mjs <project> --force`. Its preflight then passes the manifest check.
2. In the project, close what the pull request fixed: `node scripts/loop/run.mjs proposals --close p3,p7 --by <pull request URL> --commit`. It marks each proposal closed and the lesson it names done, so agents stop reading that lesson. A problem that comes back later still shows up in the preflight's warning, because closed proposals count when a new one repeats them.
