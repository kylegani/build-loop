#!/usr/bin/env node
// PreToolUse hook for Bash (wired in .claude/settings.json and in each
// .claude/agents/loop-*.md). It enforces the build loop's rules for agents,
// so a run's instructions can't talk an agent out of them:
//
//   - once a run is stopped (.loop/stop exists), every subagent's next
//     command is refused, so agents wind down instead of retrying;
//   - no subagent polls with a sleep loop;
//   - no loop agent touches a protected branch, reads the keys file, changes
//     GitHub through gh, or runs anything on the forbidden list;
//   - only owners, gates, integrators, fixers, the approver and the runner
//     (which runs the loop's own check scripts) start heavy processes
//     (servers, browsers, builds, test runs);
//   - only the approver pushes, merges, reverts or comments;
//   - only owners, integrators, fixers and the approver commit.
//
// Commands are read the way the shell reads them (lib/shell.mjs): every
// command on the line counts, including those after a newline, inside $( ),
// backticks, ( ), { }, sh -c, eval and inline node or python code, with
// wrappers such as env, xargs and timeout taken off. This is a tripwire for
// agents that drift, not a sandbox: a script an agent writes and runs is out
// of its sight, so the operating system sandbox, a token scoped to one repo
// and branch protection on GitHub hold the hard lines.
//
// The main session (no agent_id) is never blocked: the person and the lead
// stay in control. Exit 2 with a message is how a hook refuses a tool call.
//
//   node scripts/loop/guard.mjs [role]    role from an agent file, else from agent_type
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  LOOP_DIR,
  STOP_FILE,
  forbiddenReason,
  invokesCommit,
  invokesHeavy,
  loopConfig,
  outwardRuns,
} from './lib/loop-config.mjs'

const HEAVY_ROLES = new Set([
  'loop-owner',
  'loop-gate',
  'loop-integrator',
  'loop-fixer',
  'loop-approver',
  'loop-runner',
])
const COMMIT_ROLES = new Set(['loop-owner', 'loop-integrator', 'loop-fixer', 'loop-approver'])

let input = ''
for await (const chunk of process.stdin) input += chunk
const call = JSON.parse(input || '{}')
const command = call.tool_input?.command ?? ''
const role = process.argv[2] ?? call.agent_type ?? null
const subagent = Boolean(call.agent_id || call.agent_type)
const loopRole = Boolean(role && role.startsWith('loop-'))

if (existsSync(join(LOOP_DIR, 'guard-debug'))) {
  mkdirSync(LOOP_DIR, { recursive: true })
  appendFileSync(
    join(LOOP_DIR, 'guard.log'),
    `${JSON.stringify({ at: new Date().toISOString(), agent_id: call.agent_id, agent_type: call.agent_type, role, command: command.slice(0, 120) })}\n`,
  )
}

function refuse(message) {
  console.error(message)
  process.exit(2)
}

if (!subagent && !loopRole) process.exit(0)

if (existsSync(STOP_FILE))
  refuse(
    "This build loop run was stopped (.loop/stop). Don't start anything new and don't retry: report what you have done and what is left, and finish.",
  )

// A polling loop outlives the agent's command timeout and keeps running as an
// orphan.
if (/\b(until|while)\b[\s\S]*\bdo\b[\s\S]*\bsleep\b/.test(command))
  refuse(
    "Don't poll with a sleep loop: it keeps running after your command times out. Run the work in the foreground instead, split so each command ends within 10 minutes.",
  )

if (!loopRole) process.exit(0)
const config = loopConfig()
const name = role.slice(5)
const ctx = { cwd: call.cwd ?? process.cwd(), home: homedir() }

const forbidden = forbiddenReason(command, config, ctx)
if (forbidden)
  refuse(
    `No agent in the build loop runs this: ${forbidden}. The loop never touches a protected branch, production, a shared database, a release or the keys, and never throws work away. To search the repo, use rg (it skips hidden and ignored files) or leave each keys file out with --exclude. Say in your result what you needed it for, and the lead will decide.`,
  )

if (!HEAVY_ROLES.has(role) && invokesHeavy(command, config))
  refuse(
    `A ${name} doesn't start servers, browsers, test runs or builds; the gates do, one at a time. Don't work around this: carry on without it, and say in your result what you could not check.`,
  )

// A role's own outward commands (roleCommands) pass; every other outward
// command of the same line is still refused.
if (role !== 'loop-approver' && outwardRuns(command, config, config.roleCommands[role] ?? []).length)
  refuse(
    `Only the approver pushes, merges, reverts or comments on the pull request. A ${name} leaves that to it: say in your result what you needed.`,
  )

if (!COMMIT_ROLES.has(role) && invokesCommit(command))
  refuse(`A ${name} doesn't commit: the integrator commits each wave once the checks pass.`)

process.exit(0)
