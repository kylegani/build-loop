#!/usr/bin/env node
// PreToolUse hook for Grep, Glob and Bash in the loop's agents (wired in each
// .claude/agents/loop-*.md that searches code). The first time an agent
// searches for a name that looks like a code symbol, it is pointed at the code
// graph instead, once per name and at most MAX_NUDGES times per agent; the same
// search run again goes through. A line in the shared prompt asking agents to
// use the graph wasn't enough: one run made 0 graph queries against 88 grep,
// rg and find commands. So the reminder sits where the habit is.
//
// The main session (no agent_id) is never stopped, a missing graph stops
// nothing, and any error lets the call through.
//
//   node scripts/loop/graph-nudge.mjs
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LOOP_DIR, ROOT } from './lib/loop-config.mjs'

const MAX_NUDGES = 3

/** The name a search is for, when the search is for one name that reads like code. */
export function searchedSymbol(tool, input) {
  let pattern = null
  if (tool === 'Grep') pattern = input?.pattern ?? null
  else if (tool === 'Glob')
    pattern = (input?.pattern ?? '')
      .replace(/^.*\//, '')
      .replace(/\.\w+$/, '')
      .replace(/[*?]/g, '')
  else if (tool === 'Bash') {
    const m = String(input?.command ?? '').match(
      /(?:^|[;&|]\s*)(?:grep|rg|git grep)\b((?:\s+-{1,2}[\w-]+(?:=\S+)?)*)\s+(?:"([^"]+)"|'([^']+)'|([^\s|;&]+))/,
    )
    pattern = m ? (m[2] ?? m[3] ?? m[4]) : null
  }
  if (!pattern) return null
  const name = pattern.replace(/^\\b|\\b$/g, '').trim()
  if (!/^[A-Za-z_$][\w$]{3,}$/.test(name)) return null
  return /[a-z][A-Z]/.test(name) || /^[A-Z][a-z]+[A-Z]/.test(name) || /^[A-Z][a-z]{3,}$/.test(name)
    ? name
    : null
}

function main(raw) {
  const call = JSON.parse(raw || '{}')
  if (!call.agent_id) return 0
  const symbol = searchedSymbol(call.tool_name, call.tool_input)
  if (!symbol) return 0
  if (!existsSync(join(ROOT, 'graphify-out', 'graph.json'))) return 0
  const dir = join(LOOP_DIR, 'graph-nudge')
  const file = join(dir, `${String(call.agent_id).replace(/[^\w-]/g, '')}.json`)
  const seen = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  if (seen.includes(symbol) || seen.length >= MAX_NUDGES) return 0
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, JSON.stringify([...seen, symbol]))
  console.error(
    `Ask the code graph about ${symbol} first: \`graphify affected ${symbol} --depth 1\` lists what uses it, \`graphify explain ${symbol}\` its connections and where it is defined. If the graph doesn't answer, run this search again: it won't be stopped twice for ${symbol}.`,
  )
  return 2
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  let code = 0
  try {
    code = main(input)
  } catch {
    code = 0
  }
  process.exit(code)
}
