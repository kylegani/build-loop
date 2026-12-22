#!/usr/bin/env node
// The status line for sessions that run the build loop, and the loop's only
// source for how close the account is to its limits: Claude Code gives the
// 5-hour and weekly percentages to the status line and nowhere else a script
// can read (code.claude.com/docs/en/statusline, rate_limits). It saves them in
// .loop/usage.json, where lib/runs.mjs reads them, and prints one line:
//
//   5-hour 34% (resets 14:20) · week 12% · 2 runs, 5 of 6 agents
//
// install.mjs wires it into .claude/settings.json with refreshInterval,
// because a session that only waits for its agents gets no other update. To
// keep a status line of your own, have it pass its input on:
//   input=$(cat); echo "$input" | node scripts/loop/usage-line.mjs
// It always exits 0 and prints something: a status line must never fail.
import { loopConfig } from './lib/loop-config.mjs'
import { USAGE_FILE, believed, currentPlan, exclusively, mergeUsage, readJson, workingAgents, writeJson } from './lib/runs.mjs'

const parts = []
try {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const { rate_limits: limits, session_id: session } = JSON.parse(input || '{}')
  const usage = exclusively(() => {
    const next = mergeUsage(readJson(USAGE_FILE), limits, Date.now(), session)
    if (limits) writeJson(USAGE_FILE, next)
    return next
  })
  const { five_hour: hours, seven_day: week } = believed(usage)
  const clock = (ms) => new Date(ms).toTimeString().slice(0, 5)
  if (hours) parts.push(`5-hour ${Math.round(hours.used)}% (resets ${clock(hours.resetsAt)})`)
  else if (week) parts.push('5-hour not reported')
  if (week) parts.push(`week ${Math.round(week.used)}%`)
  const plan = currentPlan(loopConfig())
  const runs = Object.keys(plan.shares).length
  const working = workingAgents().filter((a) => a.role !== 'loop-runner').length
  if (runs) parts.push(`${runs} run${runs === 1 ? '' : 's'}, ${working} of ${plan.size} agents`)
  if (['slow', 'drain', 'stop'].includes(plan.level))
    parts.push({ slow: 'slowing down', drain: 'winding down', stop: `paused until ${clock(plan.resumeAt)}` }[plan.level])
} catch {
  // The line below stands in.
}
console.info(parts.join(' · ') || 'Usage shows after the first answer')
