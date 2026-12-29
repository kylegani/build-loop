#!/usr/bin/env node
// Plays a recorded run through the workflow again, with no agent and no
// tokens. Claude Code keeps a journal of every workflow run (journal.jsonl in
// the session's subagents/workflows/wf_<id>/ folder): one line when an agent
// starts, with its label, and one with its result. The replay runs
// build-loop.js with the dry run's stub agents (.claude/workflows/dry-run-stubs.mjs),
// and answers every agent() call from the journal instead, matched by label
// and in order: the second call labelled control:usage gets the second
// recorded answer. Script calls are agents too (the runner relays them), so
// they are answered from their recorded output. A label the journal lacks,
// because the workflow has changed since, gets the dry run's canned answer
// and is listed under filled; --fill none answers it with nothing instead.
//
// This turns a fault seen in a real run into a test: replay the run that
// showed it, assert the fault, fix the workflow, assert it is gone.
//
//   node scripts/loop/replay.mjs --journal <path> [--args '<json>']
//        [--workflow <path to another build-loop.js>] [--fill stub|none] [--prompts]
//
// The journal doesn't hold the run's args, so they are worked out from its
// labels (the stages that ran, and the tasks its builders built, wave by
// wave); --args overrides any of them. Prints JSON: { result, error, replay:
// { args, answered, filled, unused, calls, prompts? }, logs }.
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STUBS = join(HERE, '..', '..', '.claude', 'workflows', 'dry-run-stubs.mjs')
const STAGE_ORDER = ['spec', 'research', 'build', 'verify', 'document', 'approve', 'retro', 'audit']

/** The journal as [{ label, answer }] in the order the agents started. */
export function readJournal(path) {
  const started = []
  const results = new Map()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const entry = JSON.parse(line)
    if (entry.type === 'started') started.push(entry)
    if (entry.type === 'result') results.set(entry.key, entry.result)
  }
  // An agent that started and never returned threw in the real run.
  return started.map((s) => ({
    label: s.label,
    answer: results.has(s.key) ? { value: results.get(s.key) } : { error: `${s.label} has no recorded result` },
  }))
}

// Task ids the workflow makes itself, never passed in args.
const made = (id) => /^follow-\d+$/.test(id) || /^fix-r\d+/.test(id)
const taskId = (label) => label.replace(/^(build|own):/, '').replace(/(-pass\d+)?(-retry)?$/, '')

/** The args the recorded run most likely had, from its labels. */
export function argsFrom(entries, journal) {
  const labels = entries.map((e) => e.label)
  const any = (test) => labels.some(test)
  const stages = new Set()
  if (any((l) => l === 'spec')) stages.add('spec')
  if (any((l) => l.startsWith('research:'))) stages.add('research')
  if (any((l) => /^(build|own|preview):|^integrate:wave-|^load-tasks$/.test(l))) stages.add('build')
  if (any((l) => /^control:checks$|^gate:|^recheck:/.test(l))) stages.add('verify')
  if (any((l) => l === 'document')) stages.add('document')
  if (any((l) => /^approve|^control:risk$|^control:handback-/.test(l))) stages.add('approve')
  if (any((l) => l === 'retro')) stages.add('retro')
  if (any((l) => l.startsWith('audit:'))) stages.add('audit')
  const args = {
    goal: `Replay of ${basename(dirname(resolve(journal)))}/${basename(journal)}`,
    slug: 'replay',
    stages: STAGE_ORDER.filter((s) => stages.has(s)),
  }
  if (any((l) => l.startsWith('own:'))) args.flow = 'owner'
  // With no spec and no saved task graph, the tasks came in args. Each built
  // task becomes one again, owning the files its builder changed, and
  // depending on the tasks of the wave before, so the waves come out as
  // recorded.
  if (!stages.has('spec') && !any((l) => l === 'load-tasks')) {
    const tasks = []
    let wave = []
    let before = []
    for (const { label, answer } of entries) {
      if (/^integrate:wave-\d+$/.test(label)) {
        if (wave.length) before = wave
        wave = []
        continue
      }
      if (!/^(build|own):/.test(label)) continue
      const id = taskId(label)
      if (made(id) || tasks.some((t) => t.id === id)) continue
      const value = answer.value && typeof answer.value === 'object' ? answer.value : {}
      tasks.push({
        id,
        title: id,
        brief: id,
        files: Array.isArray(value.changedFiles) ? value.changedFiles : [],
        dependsOn: before,
        areas: any((l) => l === 'gate:api') ? ['api'] : [],
        acceptance: [],
        ui: any((l) => l === 'gate:ui' || l === `preview:${id}`),
        designRisk: any((l) => l === `preview:${id}`),
        readiness: 'As recorded.',
      })
      wave.push(id)
    }
    if (tasks.length) args.tasks = tasks
  }
  return args
}

export async function replay({ journal, args = {}, workflow, fill = 'stub' }) {
  const entries = readJournal(journal)
  const queues = new Map()
  for (const e of entries) {
    if (!queues.has(e.label)) queues.set(e.label, [])
    queues.get(e.label).push(e.answer)
  }
  const answered = {}
  const filled = []
  const recorded = (label) => {
    const queue = queues.get(label)
    if (queue && queue.length) {
      answered[label] = (answered[label] ?? 0) + 1
      const answer = queue.shift()
      return label === 'control:start' ? { ...answer, value: withHash(answer.value) } : answer
    }
    filled.push(label)
    // Runs recorded before several could work at once were never asked these,
    // so the stub answers them: room for every agent, nothing new to take in.
    if (/^control:(slots-|update)/.test(label)) return undefined
    return fill === 'none' ? { value: null } : undefined
  }
  // A run recorded before start printed a hash of its settings gets one here.
  const withHash = (value) => {
    try {
      return { stdout: JSON.stringify(hashed(JSON.parse(value.stdout))) }
    } catch {
      return value
    }
  }
  const { hashed, runLoop } = await import(pathToFileURL(STUBS).href)
  const fullArgs = { ...argsFrom(entries, journal), ...args }
  const run = await runLoop(fullArgs, { recorded }, { workflow })
  const unused = [...queues].flatMap(([label, left]) => left.map(() => label))
  return { ...run, args: fullArgs, answered, filled, unused }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const opt = (name) => {
    const i = argv.indexOf(`--${name}`)
    return i === -1 ? undefined : argv[i + 1]
  }
  const journal = opt('journal')
  if (!journal || !existsSync(journal)) {
    console.error('Usage: node scripts/loop/replay.mjs --journal <journal.jsonl> [--args <json>] [--workflow <path>] [--fill stub|none] [--prompts]')
    process.exit(1)
  }
  const workflow = opt('workflow') && resolve(opt('workflow'))
  const r = await replay({ journal, args: opt('args') ? JSON.parse(opt('args')) : {}, workflow, fill: opt('fill') ?? 'stub' })
  console.info(
    JSON.stringify(
      {
        result: r.out,
        error: r.error ? String(r.error.message ?? r.error) : null,
        replay: {
          journal: resolve(journal),
          workflow: workflow ?? 'build-loop.js',
          args: r.args,
          answered: r.answered,
          filled: r.filled,
          unused: r.unused,
          calls: r.calls,
          ...(argv.includes('--prompts') ? { prompts: r.prompts } : {}),
        },
        logs: r.logs,
      },
      null,
      2,
    ),
  )
}
