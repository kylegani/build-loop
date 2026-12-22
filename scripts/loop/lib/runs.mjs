// The runs working in this repository now, the agents they may use, and how
// close the account is to its usage limits. Several runs work at once, each
// from its own session in its own worktree, so everything here is shared
// through files in LOOP_DIR:
//
//   active/<slug>.json   one per run: run id, session, process, heartbeat, and
//                        how many agents it could use now (want)
//   stops/<slug>         stops one run; the file `stop` stops them all
//   agents/<id>.json     subagents seen by the guard hook, with when each was
//                        first and last seen
//   usage.json           the 5-hour and weekly percentages, written by the
//                        status line (usage-line.mjs)
//   pool.json            how many agents all the runs may use together
//
// Claude Code gives the percentages to the status line only, so that is where
// they come from. Without a fresh reading the plan is a fixed, small number.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { claimLock, releaseLock } from './heavy-lock.mjs'
import { LOOP_DIR, RUN_LOCK, STOP_FILE, WORKTREES_DIR, alive } from './loop-config.mjs'

export const ACTIVE_DIR = join(LOOP_DIR, 'active')
export const STOPS_DIR = join(LOOP_DIR, 'stops')
export const AGENTS_DIR = join(LOOP_DIR, 'agents')
export const USAGE_FILE = join(LOOP_DIR, 'usage.json')
export const POOL_FILE = join(LOOP_DIR, 'pool.json')
const PLAN_LOCK = join(LOOP_DIR, 'plan.lock')

const MINUTE = 60_000
const SLUG = /^[\w][\w.-]*$/
export const plainSlug = (slug) => typeof slug === 'string' && SLUG.test(slug)

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** Writes a whole file at once, so another process never reads half of it. */
export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const mine = `${path}.${process.pid}.new`
  writeFileSync(mine, JSON.stringify(value))
  renameSync(mine, path)
}

const list = (dir) => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
}

/** Runs `fn` while no other process changes the runs or the pool. */
export function exclusively(fn) {
  const until = Date.now() + 10_000
  const entry = { what: 'the agent plan', pid: process.pid, since: new Date().toISOString() }
  while (claimLock(PLAN_LOCK, entry)) {
    if (Date.now() > until) throw new Error(`${PLAN_LOCK} was busy for 10 seconds.`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 60)
  }
  try {
    return fn()
  } finally {
    releaseLock(PLAN_LOCK)
  }
}

// --- Runs ----------------------------------------------------------------------

const runFile = (slug) => join(ACTIVE_DIR, `${slug}.json`)
export const readRun = (slug) => (plainSlug(slug) ? readJson(runFile(slug)) : null)
export const writeRun = (run) => writeJson(runFile(run.slug), run)

/** False when a run's session has ended, or nothing was heard from it for abandonedLockMinutes. */
export function runIsLive(run, config, now = Date.now()) {
  if (!run?.heartbeat) return false
  if (run.pid && !alive(run.pid)) return false
  return now - Date.parse(run.heartbeat) < config.abandonedLockMinutes * MINUTE
}

/** The live runs, oldest first. */
export function activeRuns(config, now = Date.now()) {
  return list(ACTIVE_DIR)
    .map((f) => readJson(join(ACTIVE_DIR, f)))
    .filter((r) => plainSlug(r?.slug) && runIsLive(r, config, now))
    .sort((a, b) => a.started.localeCompare(b.started) || a.slug.localeCompare(b.slug))
}

/**
 * Registers a run, or says why it can't start. `run` is { run, slug, session,
 * pid, max }.
 */
export function registerRun(run, config, now = Date.now()) {
  return exclusively(() => {
    // A copy of the loop from before runs could share the machine holds
    // run.lock, and its guard would point every agent at its own worktree.
    const old = readJson(RUN_LOCK)
    if (old && now - Date.parse(old.heartbeat) < config.abandonedLockMinutes * MINUTE)
      return { reason: `Run ${old.run} (${old.slug}) was started by an older copy of the loop, which allows one run at a time. Wait for it, or finish it from its worktree.` }
    const runs = activeRuns(config, now)
    const same = runs.find((r) => r.slug === run.slug)
    if (same && (same.run !== run.run || (same.session ?? null) !== (run.session ?? null)))
      return { reason: `Run ${same.run} (${same.slug}) is already working in another session, last heard from ${Math.round((now - Date.parse(same.heartbeat)) / MINUTE)} minutes ago. Stop it with node scripts/loop/run.mjs stop --slug ${same.slug}, or pick another slug.` }
    const sameSession = runs.find((r) => r.slug !== run.slug && run.session && r.session === run.session)
    if (sameSession)
      return { reason: `This session already runs ${sameSession.slug}. Start each run from its own Claude Code session, so its agents and costs stay apart.` }
    const others = runs.filter((r) => r.slug !== run.slug)
    if (others.length >= config.agents.maxRuns)
      return { reason: `${others.length} runs are working already (${others.map((r) => r.slug).join(', ')}), the most agents.maxRuns allows. Wait for one to finish, or raise the setting.` }
    const at = new Date(now).toISOString()
    writeRun({ ...run, started: same?.started ?? at, heartbeat: at, want: 1 })
    rmSync(join(STOPS_DIR, run.slug), { force: true })
    // The switch that stops every run is cleared only when none is left to stop.
    if (!others.length) rmSync(STOP_FILE, { force: true })
    return { others: others.map((r) => r.slug) }
  })
}

/** Says a run is still working; `changes` may set `want`. A run that isn't registered stays that way. */
export function touchRun(slug, changes = {}, now = Date.now()) {
  const run = readRun(slug)
  if (run) writeRun({ ...run, ...changes, heartbeat: new Date(now).toISOString() })
  return run
}

export function endRun(slug, runId) {
  exclusively(() => {
    const run = readRun(slug)
    if (run && (!runId || run.run === runId)) rmSync(runFile(slug), { force: true })
    rmSync(join(STOPS_DIR, slug), { force: true })
    for (const a of agentsSeen()) if (a.slug === slug) forgetAgent(a.id)
  })
}

export const isStopped = (slug) => existsSync(STOP_FILE) || (plainSlug(slug) && existsSync(join(STOPS_DIR, slug)))

export function stopRun(slug, reason = '') {
  writeJson(slug ? join(STOPS_DIR, slug) : STOP_FILE, { at: new Date().toISOString(), reason })
}

/**
 * The run a tool call belongs to: the one its session started, else the one
 * whose worktree it works in, else the only one there is. Null when several
 * runs work and nothing says which.
 */
export function runOfCall({ session, cwd }, config) {
  const runs = activeRuns(config)
  const bySession = session && runs.find((r) => r.session === session)
  if (bySession) return bySession
  const rel = cwd ? relative(WORKTREES_DIR, cwd) : ''
  const folder = rel.split(sep)[0]
  if (folder.startsWith('loop-')) {
    const slug = folder.slice(5)
    return runs.find((r) => r.slug === slug) ?? { slug }
  }
  return runs.length === 1 && !(session && runs[0].session) ? runs[0] : null
}

// --- Agents --------------------------------------------------------------------

// An agent that ended without its end being seen drops out after this long. A
// working agent quiet for longer (one slow command) is left out of the count
// too, which only makes the loop wind down fewer agents, never the wrong one.
export const QUIET_MS = 4 * MINUTE
const agentFile = (id) => join(AGENTS_DIR, `${id}.json`)
const plainId = (id) => typeof id === 'string' && /^[\w-]+$/.test(id)

export function agentsSeen(now = Date.now()) {
  const seen = []
  for (const f of list(AGENTS_DIR)) {
    const agent = readJson(join(AGENTS_DIR, f))
    if (!agent?.id) continue
    if (now - agent.last > 60 * MINUTE) rmSync(join(AGENTS_DIR, f), { force: true })
    else seen.push(agent)
  }
  return seen
}

export const workingAgents = (now = Date.now()) => agentsSeen(now).filter((a) => now - a.last < QUIET_MS)

/** Notes that an agent made a tool call, and answers what is known of it. */
export function seeAgent({ id, slug = null, session = null, role = null }, now = Date.now()) {
  if (!plainId(id)) return null
  const before = readJson(agentFile(id))
  const agent = { first: now, ...before, id, slug, session, role, last: now }
  writeJson(agentFile(id), agent)
  return agent
}
export const saveAgent = (agent) => writeJson(agentFile(agent.id), agent)
export const forgetAgent = (id) => plainId(id) && rmSync(agentFile(id), { force: true })

// --- Usage ---------------------------------------------------------------------

const WINDOWS = ['five_hour', 'seven_day']
const SAMPLE_MS = 30 * MINUTE

/**
 * Adds one session's reading (the status line's rate_limits) to what is
 * known. Each session holds the numbers from its own last answer, so an idle
 * one repeats an old number: within one window usage only rises, so the
 * highest wins, and a window that ends later replaces an earlier one.
 */
export function mergeUsage(known, limits, now = Date.now()) {
  const next = { at: known?.at ?? 0, windows: { ...(known?.windows ?? {}) } }
  for (const name of WINDOWS) {
    const used = Number(limits?.[name]?.used_percentage)
    const resetsAt = Number(limits?.[name]?.resets_at) * 1000
    if (limits?.[name]?.used_percentage == null || !Number.isFinite(used) || !(resetsAt > now)) continue
    const before = next.windows[name]
    next.at = now
    // The reset time can differ by seconds between answers.
    const same = before && Math.abs(before.resetsAt - resetsAt) < 5 * MINUTE
    if (before && !same && resetsAt < before.resetsAt) continue
    const top = same ? Math.max(before.used, used) : used
    const samples = (same ? before.samples : []).filter(([t]) => now - t < SAMPLE_MS)
    const last = samples.at(-1)
    if (!last || last[1] !== top || now - last[0] >= MINUTE) samples.push([now, top])
    next.windows[name] = { used: top, resetsAt: same ? before.resetsAt : resetsAt, samples }
  }
  return next
}

/** Percentage points a window rises per minute, or null before 5 minutes of readings. */
export function risePerMinute(window, now = Date.now()) {
  const samples = window.samples.filter(([t]) => now - t < SAMPLE_MS)
  if (!samples.length || now - samples[0][0] < 5 * MINUTE) return null
  return Math.max(0, (window.used - samples[0][1]) / ((now - samples[0][0]) / MINUTE))
}

/**
 * How careful to be, from the usage alone:
 *   unknown  no fresh reading: a fixed, small number of agents
 *   grow     room to spare: one more agent at a time
 *   hold     on course to come close: no more, no fewer
 *   slow     on course to run out before the reset: half as many
 *   drain    close: one agent per run, the newest wind down
 *   stop     nearly out: every run saves and pauses until resumeAt
 */
export function usageLevel(usage, settings, now = Date.now()) {
  const known = Object.entries(usage?.windows ?? {})
  if (!known.length || now - usage.at > settings.freshMinutes * MINUTE)
    return { level: 'unknown', reason: 'No usage reading in the last few minutes (the status line gives it).' }
  const ORDER = ['grow', 'hold', 'slow', 'drain', 'stop']
  let worst = { level: 'grow', reason: 'Usage has room.' }
  const raise = (level, reason, resetsAt) => {
    if (level === 'stop' && worst.level === 'stop') worst.resumeAt = Math.max(worst.resumeAt, resetsAt)
    else if (ORDER.indexOf(level) > ORDER.indexOf(worst.level)) worst = { level, reason, ...(level === 'stop' ? { resumeAt: resetsAt } : {}) }
  }
  for (const [name, w] of known) {
    if (w.resetsAt <= now) continue
    const label = name === 'five_hour' ? '5-hour' : 'weekly'
    const limits = settings[name === 'five_hour' ? 'fiveHour' : 'weekly']
    const used = `${Math.round(w.used)}% of the ${label} limit is used`
    if (w.used >= limits.stop) raise('stop', `${used}.`, w.resetsAt)
    else if (w.used >= limits.drain) raise('drain', `${used}.`)
    else if (name === 'five_hour') {
      const rise = risePerMinute(w, now)
      // Where the window ends at this pace. A half hour's pace says nothing
      // about a week, so the weekly window goes by what is used alone.
      const end = rise === null ? null : w.used + rise * ((w.resetsAt - now) / MINUTE)
      if (end !== null && end > limits.drain) raise('slow', `${used}, and at this pace it runs out before the reset.`)
      else if (end === null ? w.used >= limits.slow : end > limits.slow) raise('hold', `${used}.`)
    } else if (w.used >= limits.slow) raise('slow', `${used}.`)
  }
  return worst
}

// --- The plan ------------------------------------------------------------------

/**
 * How many agents all the runs may use together, from the number they had. It
 * grows by one and halves, at most once per settings.changeMinutes, so a cut
 * shows in the readings before the next one. Every run keeps one agent until
 * usage is nearly out.
 */
export function nextPool(before, level, { runs, want, settings, now = Date.now() }) {
  const floor = Math.max(1, runs)
  const clamp = (n) => Math.min(settings.maxTotal, Math.max(floor, n))
  const start = clamp(settings.unknownTotal)
  const pool = before ? clamp(before.size) : start
  const due = !before || now - before.changed >= settings.changeMinutes * MINUTE
  const set = (size) => ({ size, changed: size === before?.size ? before.changed : now })
  if (level === 'stop') return { size: 0, changed: now }
  if (level === 'drain') return set(floor)
  if (level === 'unknown') return set(Math.min(pool, start))
  if (before?.size === 0) return set(start)
  if (!due) return { size: pool, changed: before.changed }
  if (level === 'slow') return set(clamp(Math.floor(pool / 2)))
  if (level === 'grow' && want > pool) return set(clamp(pool + 1))
  return { size: pool, changed: before?.changed ?? now }
}

/** Splits the pool: one agent each, oldest run first, then one more at a time to runs that can use it. */
export function shares(size, runs) {
  const out = Object.fromEntries(runs.map((r) => [r.slug, 0]))
  let left = size
  for (let more = true; more && left > 0; ) {
    more = false
    for (const r of runs) {
      const cap = Math.max(1, Math.min(r.want ?? 1, r.max ?? Infinity))
      if (left > 0 && out[r.slug] < cap) {
        out[r.slug] += 1
        left -= 1
        more = true
      }
    }
  }
  return out
}

/**
 * The plan now: { level, reason, resumeAt?, size, shares, others, room }.
 * `others` counts working agents that belong to no run (started by hand in a
 * session); they use the same allowance, so the runs share what they leave,
 * and `room` is how many more a session may start.
 */
export function currentPlan(config, { save = false, now = Date.now() } = {}) {
  const settings = config.agents
  const runs = activeRuns(config, now)
  const verdict = usageLevel(readJson(USAGE_FILE), settings, now)
  const others = workingAgents(now).filter((a) => !a.slug).length
  const want = runs.reduce((n, r) => n + Math.max(1, Math.min(r.want ?? 1, r.max ?? Infinity)), 0) + others
  const pool = nextPool(readJson(POOL_FILE), verdict.level, { runs: runs.length, want, settings, now })
  if (save) writeJson(POOL_FILE, pool)
  const forRuns = pool.size === 0 ? 0 : Math.max(runs.length, pool.size - others)
  const split = shares(forRuns, runs)
  const used = Object.values(split).reduce((a, b) => a + b, 0)
  return { ...verdict, size: pool.size, shares: split, others, room: Math.max(0, pool.size - used - others) }
}

/** Records what a run could use and answers its share. */
export function askForSlots(slug, want, config, now = Date.now()) {
  return exclusively(() => {
    touchRun(slug, { want: Math.max(1, want) }, now)
    const plan = currentPlan(config, { save: true, now })
    return { slots: plan.shares[slug] ?? (plan.size === 0 ? 0 : 1), plan }
  })
}

// Roles that finish and save work, so they are never wound down.
const KEEP = new Set(['loop-runner', 'loop-integrator', 'loop-approver', 'loop-retro'])

/**
 * Why this agent should wind down now, or null. Nearly out: every agent but
 * those that save work. Close: the newest of a run's agents beyond its share,
 * because they have the least to lose.
 */
export function windDownReason(agent, config, now = Date.now()) {
  if (KEEP.has(agent.role)) return null
  const plan = currentPlan(config, { now })
  if (plan.level === 'stop') return plan.reason
  if (plan.level !== 'drain' || !agent.slug) return null
  const share = plan.shares[agent.slug]
  if (share === undefined) return null
  const mates = workingAgents(now)
    .filter((a) => a.slug === agent.slug && !KEEP.has(a.role) && !a.windingDown)
    .sort((a, b) => a.first - b.first || a.id.localeCompare(b.id))
  return mates.findIndex((a) => a.id === agent.id) >= share ? plan.reason : null
}
