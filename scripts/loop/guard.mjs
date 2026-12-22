#!/usr/bin/env node
// PreToolUse hook for Bash, Write, Edit, MultiEdit and NotebookEdit (wired in
// .claude/settings.json and in each .claude/agents/loop-*.md). It enforces
// the build loop's rules for agents, so a run's instructions can't talk an
// agent out of them:
//
//   - once a run is stopped (run.mjs stop), its agents' next command or
//     write is refused, so they wind down instead of retrying;
//   - near a usage limit the agents that have done the least are told to save
//     and finish, get a few more commands to do it, and are then refused
//     (lib/runs.mjs decides which);
//   - a loop agent writes only inside the run's worktree and .loop/, and
//     never the loop's own scripts, agent types, skills, settings, CI,
//     loop.config.json or a keys file, whether with a write tool or from the
//     shell; some roles write only to their own paths (writeScopes);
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
// The main session (no agent_id) is never blocked, with one exception: past
// the usage limit's stop it starts no new agents (agents.holdLead). The person
// and the lead stay in control. Exit 2 with a message is how a hook refuses a
// tool call. The same script answers the Stop and SubagentStop hooks, where
// it only notes that the agent ended.
//
//   node scripts/loop/guard.mjs [role]    role from an agent file, else from agent_type
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  LOOP_DIR,
  MAIN_ROOT,
  forbiddenReason,
  invokesCommit,
  invokesHeavy,
  loopConfig,
  outwardRuns,
  runWorktree,
  shellWriteRefusal,
  writeRefusal,
} from './lib/loop-config.mjs'
import {
  currentPlan,
  exclusively,
  forgetAgent,
  isStopped,
  runOfCall,
  saveAgent,
  seeAgent,
  touchRun,
  windDownReason,
} from './lib/runs.mjs'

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
const tool = call.tool_name ?? 'Bash'
const command = call.tool_input?.command ?? ''
const role = process.argv[2] ?? call.agent_type ?? null
const subagent = Boolean(call.agent_id || call.agent_type)
const loopRole = Boolean(role && role.startsWith('loop-'))

if (existsSync(join(LOOP_DIR, 'guard-debug'))) {
  mkdirSync(LOOP_DIR, { recursive: true })
  appendFileSync(
    join(LOOP_DIR, 'guard.log'),
    `${JSON.stringify({ at: new Date().toISOString(), agent_id: call.agent_id, agent_type: call.agent_type, role, tool, command: command.slice(0, 120), path: call.tool_input?.file_path ?? call.tool_input?.notebook_path })}\n`,
  )
}

function refuse(message) {
  console.error(message)
  process.exit(2)
}

if (call.hook_event_name === 'Stop' || call.hook_event_name === 'SubagentStop') {
  forgetAgent(call.agent_id)
  process.exit(0)
}

// The shared plan is a help, not a rule the run depends on: when its files
// can't be read or written, the rules below still hold.
const attempt = (fn) => {
  try {
    return fn()
  } catch {
    return null
  }
}
const settings = loopConfig()

if (['Agent', 'Task', 'Workflow'].includes(tool)) {
  const plan = settings.agents.holdLead ? attempt(() => currentPlan(settings)) : null
  if (plan?.level === 'stop')
    refuse(
      `No new agents now: ${plan.reason} The rest is left for the person. Runs can go on after ${new Date(plan.resumeAt).toLocaleString('en-GB')}. If they ask for this agent anyway, they can set agents.holdLead to false in .claude/workflows/loop.config.json.`,
    )
  process.exit(0)
}

if (!subagent && !loopRole) process.exit(0)

const run = attempt(() => runOfCall({ session: call.session_id, cwd: call.cwd }, settings))

if (attempt(() => isStopped(run?.slug)))
  refuse(
    "This build loop run was stopped. Don't start anything new and don't retry: report what you have done and what is left, and finish.",
  )

// Calls a wound-down agent still gets, to save its work and report.
const LAST_CALLS = 8
// A loop agent's own file and the settings both wire this hook, so it runs
// twice for each of its calls. The one that names the role keeps the count.
const counts = Boolean(process.argv[2]) || !loopRole
const agent = counts && attempt(() => seeAgent({ id: call.agent_id, slug: run?.slug, session: call.session_id, role }))
if (run?.heartbeat && Date.now() - Date.parse(run.heartbeat) > 60_000) attempt(() => exclusively(() => touchRun(run.slug)))
if (agent?.windingDown) {
  if (agent.callsLeft <= 0) refuse('Usage is nearly out and your last commands are spent. Report what you did and what is left now.')
  attempt(() => saveAgent({ ...agent, callsLeft: agent.callsLeft - 1 }))
} else if (agent) {
  const reason = attempt(() => windDownReason(agent, settings))
  if (reason) {
    attempt(() => saveAgent({ ...agent, windingDown: true, callsLeft: LAST_CALLS }))
    refuse(
      `Wind down: ${reason} Start nothing new. You have ${LAST_CALLS} more commands to leave your files in a state another agent can carry on from${COMMIT_ROLES.has(role) ? ' and commit what works' : ''}. Then return your result with woundDown set to true, and status "partial" where it has one, saying what you did and what is left. This is not a fault in your work.`,
    )
  }
}

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const ctx = () => ({
  cwd: call.cwd ?? process.cwd(),
  worktree: runWorktree(run?.slug),
  mainRoot: MAIN_ROOT,
  loopDir: LOOP_DIR,
  home: homedir(),
})

if (WRITE_TOOLS.has(tool)) {
  if (!loopRole) process.exit(0)
  const reason = writeRefusal(call.tool_input?.file_path ?? call.tool_input?.notebook_path, role, ctx())
  if (reason) refuse(reason)
  process.exit(0)
}
if (tool !== 'Bash') process.exit(0)

// A polling loop outlives the agent's command timeout and keeps running as an
// orphan.
if (/\b(until|while)\b[\s\S]*\bdo\b[\s\S]*\bsleep\b/.test(command))
  refuse(
    "Don't poll with a sleep loop: it keeps running after your command times out. Run the work in the foreground instead, split so each command ends within 10 minutes.",
  )

if (!loopRole) process.exit(0)
const config = settings
const name = role.slice(5)
const where = ctx()

const forbidden = forbiddenReason(command, config, where)
if (forbidden)
  refuse(
    `No agent in the build loop runs this: ${forbidden}. The loop never touches a protected branch, production, a shared database, a release or the keys, and never throws work away. To search the repo, use rg (it skips hidden and ignored files) or leave each keys file out with --exclude. Say in your result what you needed it for, and the lead will decide.`,
  )

const written = shellWriteRefusal(command, where, config)
if (written) refuse(written)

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
