#!/usr/bin/env node
// The build loop's run controller. A workflow script can't touch the file
// system, so the loop's runner agent calls this at the start and end of a run
// and after each wave. It prints JSON.
//
//   worktree  --slug s                     make (or reuse) the run's worktree on
//                                          <branchPrefix><slug> off origin/<baseBranch>,
//                                          and build its code graph when graphify is
//                                          installed; the lead enters it before starting
//                                          the workflow. Picks a free port for the
//                                          worktree (worktree.ports in the settings),
//                                          writes it to <worktree>/.loop/port and prints
//                                          it as port; the settings use it as {port}
//                                          (scripts/loop/lib/port.mjs)
//   start     --slug s --run r [--planned '{"builder":5,"gate":6}']
//             register the run (refused when its slug or session already
//             has one, when agents.maxRuns are working, or when usage is
//             nearly out), clear its stop, read the settings, what earlier runs of
//             this slug finished, the newest lessons not marked done, and
//             estimate the cost. Returns the open retro proposals, and a
//             warning for each problem a proposal names that came back in
//             another run, and a sha256 of all of this (answerSha256), which
//             the workflow checks. Refuses a copy of the loop whose files differ
//             from what install.mjs recorded, or are missing
//             On macOS it also starts awake, below, unless keepAwake is false
//   awake     --slug s                     keep the Mac from sleeping while the run is
//                                          registered and heard from; started by start,
//                                          and ends by itself soon after finish
//   heartbeat --slug s                     say the run is still working (the guard does
//                                          too, on its agents' commands)
//   slots     --slug s --want n            how many agents this run may use now, of the
//                                          n it has work for; 0 means save and pause
//                                          until resumeAt (a reset within 8 minutes is
//                                          waited for)
//   agents                                 usage, the runs, each one's share, and how
//                                          many more agents this session may start
//   state     --slug s --json '{...}'      record task results (merged) and commit
//             --json-file .loop/x.json     state.json alone, so the worktree is clean for
//             [--sha256 <hex>]             the push; or read them from a file in .loop/
//                                          and remove it. --sha256 refuses a file whose
//                                          text isn't what the workflow wrote.
//                                          gates (each gate's verdict and commit) merge by
//                                          gate. Prints { ok, path, committed, stopped,
//                                          context } (context: what the run has read) or
//                                          { ok: false, reason }
//   save      --slug s --name report.md    write stdin to a file in the run folder; or
//             --json-file .loop/x.json     take {"text"} from a file in .loop/; --commit
//             [--sha256 <hex>] [--commit]  commits it; --sha256 as for state
//   save      --slug s --run r --proposals append the retro's typed proposals, {"proposals":
//             --json-file .loop/x.json     [...]}, to docs/build-loop/proposals.json with
//             [--sha256 <hex>] [--commit]  ids, the run and the date (lib/proposals.mjs);
//                                          refuses any that isn't typed
//   proposals --close p1,p2 --by <ref>     close proposals a check now covers, and mark
//             [--commit]                   the lessons they name done
//   commit    --slug s                     commit the run's own folders and only those: its
//                                          spec and task graph (runs/<slug>) and its
//                                          research (research/<slug>)
//   usage     [--slug s]                   what the run has read so far
//   stop      --slug s | --all             ask one run's agents to wind down, or every
//             [--reason "..."]             run's; without either, the only run there is
//   finish    --slug s --run r [--flow f] [--dir d]
//                                          stop what the run's agents left running in its
//                                          worktree (leftRunning names what may be theirs
//                                          but whose folder can't be read),
//                                          release locks, write the cost report
import { execFileSync, execSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claimLock, releaseLock } from './lib/heavy-lock.mjs'
import {
  COSTS_FILE,
  HEAVY_LOCK,
  LESSONS_FILE,
  LOOP_DIR,
  LOOP_DOCS,
  MAIN_ROOT,
  MANIFEST,
  ROOT,
  RUNS_DIR,
  WORKTREES_DIR,
  alive,
  isHeavy,
  loopConfig,
  manifestDrift,
} from './lib/loop-config.mjs'
import { DEFAULT_PORTS, pickPort, recordedPort, screensWithPort, withPort } from './lib/port.mjs'
import {
  appended,
  markLessonsDone,
  openProposals,
  problemsWith,
  readProposals,
  repeatWarnings,
  writeProposals,
} from './lib/proposals.mjs'
import {
  activeRuns,
  askForSlots,
  currentPlan,
  endRun,
  isStopped,
  plainSlug,
  readRun,
  registerRun,
  stopRun,
  touchRun,
  workingAgents,
} from './lib/runs.mjs'

// The Claude Code session this command runs in, and its process.
const SESSION = process.env.CLAUDE_CODE_SESSION_ID || null
const SESSION_PID = Number(process.env.CLAUDE_PID) || null

const [command, ...rest] = process.argv.slice(2)
const opt = (name) => {
  const i = rest.indexOf(`--${name}`)
  return i === -1 ? undefined : rest[i + 1]
}
// Reads a payload file the workflow had written in .loop/, and removes it.
// Refuses any path outside .loop/. With --sha256 it also refuses a file whose
// text isn't what the workflow wrote: a runner once shortened a payload by
// hand before passing it on. A trailing newline added on the way is ignored.
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const readLoopFile = (file) => {
  const full = resolve(ROOT, file)
  if (!full.startsWith(join(ROOT, '.loop') + sep))
    out({ ok: false, reason: `--json-file must be inside .loop/, not ${file}.` })
  if (!existsSync(full)) out({ ok: false, reason: `${file} doesn't exist.` })
  const raw = readFileSync(full, 'utf8')
  rmSync(full, { force: true })
  const wanted = opt('sha256')?.toLowerCase()
  if (wanted && sha256(raw) !== wanted && sha256(raw.replace(/\s+$/, '')) !== wanted)
    out({
      ok: false,
      reason: `${file} doesn't match --sha256 ${wanted} (it hashes to ${sha256(raw)}), so it was changed on the way. Nothing was saved; write the payload again.`,
    })
  return raw
}
const out = (value) => {
  console.info(JSON.stringify(value, null, 2))
  process.exit(0)
}
const readJson = (path, fallback) =>
  existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback
mkdirSync(LOOP_DIR, { recursive: true })

const statePath = (slug) => join(RUNS_DIR, slug, 'state.json')
const PROPOSALS_FILE = join(LOOP_DOCS, 'proposals.json')
// A lesson marked "- [done]" has a check now, so agents no longer read it.
const lessons = () =>
  existsSync(LESSONS_FILE)
    ? readFileSync(LESSONS_FILE, 'utf8')
        .split('\n')
        .filter((l) => l.startsWith('- ') && !l.startsWith('- [done]'))
        .slice(-20)
    : []

/** Average context tokens per agent of each role, from the last three runs that had it. */
function estimate(planned) {
  const history = readJson(COSTS_FILE, { runs: [] }).runs
  const recent = {}
  for (const run of [...history].reverse())
    for (const role of Object.keys(run.byRole ?? {}))
      if ((recent[role] = recent[role] ?? []).length < 3) recent[role].push(run)
  const per = {}
  for (const [role, runs] of Object.entries(recent))
    for (const run of runs) {
      per[role] ??= { tokens: 0, agents: 0 }
      per[role].tokens += run.byRole[role].tokens
      per[role].agents += run.byRole[role].agents
    }
  let total = 0
  const lines = []
  for (const [role, count] of Object.entries(planned ?? {})) {
    const avg = per[role]?.agents ? per[role].tokens / per[role].agents : null
    if (avg === null) {
      lines.push(`${role}: ${count} agents, no history yet`)
      continue
    }
    total += avg * count
    lines.push(`${role}: ${count} agents at about ${Math.round(avg / 1e6)}M each`)
  }
  return { tokens: Math.round(total), lines }
}

const GRAPH_ARGS = ['extract', '.', '--code-only', '--no-cluster', '--max-workers', '4']
const hasGraph = (dir) => existsSync(join(dir, 'graphify-out', 'graph.json'))

const git = (args, cwd = ROOT) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/**
 * Commits one file of the run's, or a list of its folders, alone, whatever else is changed or
 * staged. Returns { committed } or { reason } when git refused.
 */
function commitRunFile(path, slug, name, plain = `Save the ${slug} run's ${name}`) {
  const paths = [path].flat()
  const { commitStyle, commitTrailer } = loopConfig()
  const subject = commitStyle === 'conventional' ? `chore(loop): ${plain[0].toLowerCase()}${plain.slice(1)}` : plain
  const message = `${subject}${commitTrailer ? `\n\n${commitTrailer}` : ''}`
  const step = (args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  const added = step(['add', '--', ...paths])
  if (added.status !== 0) return { reason: `git add failed: ${added.stderr.slice(0, 300)}` }
  if (!step(['diff', '--cached', '--name-only', '--', ...paths]).stdout.trim()) return { committed: false }
  const done = step(['commit', '-q', '-m', message, '--', ...paths])
  if (done.status !== 0) return { reason: `git commit failed: ${`${done.stdout}${done.stderr}`.slice(0, 300)}` }
  return { committed: true }
}

/** What the running run has read so far, from its transcripts; 0 when they can't be read. */
function spentSoFar(slug) {
  const session = readRun(slug)?.session ?? SESSION
  try {
    return JSON.parse(
      execFileSync('node', [join(ROOT, 'scripts/loop/cost.mjs'), '--latest', '--peek', ...(session ? ['--session', session] : [])], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    )
  } catch (error) {
    return { context: 0, error: String(error.message).slice(0, 200) }
  }
}

if (command === 'usage') out(spentSoFar(opt('slug')))

/** A run's share as the workflow reads it. */
const share = ({ slots, plan }) => ({
  slots,
  level: plan.level,
  reason: plan.reason,
  ...(plan.resumeAt ? { resumeAt: new Date(plan.resumeAt).toISOString() } : {}),
})

if (command === 'slots') {
  const slug = opt('slug')
  const want = Number(opt('want') ?? 1)
  if (!readRun(slug)) out({ ok: false, reason: `No run named ${slug} is registered.` })
  const config = loopConfig()
  let answer = askForSlots(slug, want, config)
  // A reset a few minutes away is waited for here, so the run goes on instead
  // of pausing. An agent's command may take 10 minutes at most.
  const until = Date.now() + 8 * 60_000
  while (answer.slots === 0 && !isStopped(slug) && answer.plan.resumeAt < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
    answer = askForSlots(slug, want, config)
  }
  out({ ok: true, stopped: isStopped(slug), ...share(answer) })
}

if (command === 'agents') {
  const config = loopConfig()
  const plan = currentPlan(config)
  const working = workingAgents().filter((a) => a.role !== 'loop-runner')
  out({
    ok: true,
    level: plan.level,
    reason: plan.reason,
    ...(plan.resumeAt ? { resumeAt: new Date(plan.resumeAt).toISOString() } : {}),
    total: plan.size,
    runs: activeRuns(config).map((r) => ({
      slug: r.slug,
      share: plan.shares[r.slug],
      wants: r.want,
      working: working.filter((a) => a.slug === r.slug).length,
      thisSession: Boolean(SESSION) && r.session === SESSION,
    })),
    outsideRuns: plan.others,
    room: plan.room,
  })
}

if (command === 'worktree') {
  const config = loopConfig()
  const slug = opt('slug')
  if (!slug || !/^[\w.-]+$/.test(slug))
    out({ ok: false, reason: 'Pass --slug with letters, digits, dots, dashes or underscores only.' })
  const path = join(WORKTREES_DIR, `loop-${slug}`)
  const branch = `${config.branchPrefix}${slug}`
  if (!existsSync(path)) {
    try {
      git(['fetch', 'origin', config.baseBranch, '--quiet'], MAIN_ROOT)
      const exists = git(['branch', '--list', branch], MAIN_ROOT) !== ''
      git(
        [
          'worktree',
          'add',
          ...(exists ? [path, branch] : ['-b', branch, path, `origin/${config.baseBranch}`]),
        ],
        MAIN_ROOT,
      )
    } catch (error) {
      out({
        ok: false,
        reason: `git worktree add failed: ${String(error.stderr ?? error.message).slice(0, 300)}`,
      })
    }
  }
  // Untracked files the tests and servers read (env files) don't come with a
  // worktree.
  for (const file of config.worktree.copyFiles ?? [])
    if (existsSync(join(MAIN_ROOT, file)) && !existsSync(join(path, file))) {
      mkdirSync(dirname(join(path, file)), { recursive: true })
      copyFileSync(join(MAIN_ROOT, file), join(path, file))
    }
  // Large untracked folders (seed data, fixtures) are linked to the main
  // checkout's copy rather than copied: without them a fresh worktree can't
  // seed its test database, and so has nobody to sign in as.
  for (const dir of config.worktree.linkPaths ?? [])
    if (existsSync(join(MAIN_ROOT, dir)) && !existsSync(join(path, dir))) {
      mkdirSync(dirname(join(path, dir)), { recursive: true })
      symlinkSync(join(MAIN_ROOT, dir), join(path, dir), 'dir')
    }
  if (config.worktree.install) {
    try {
      execSync(config.worktree.install, { cwd: path, stdio: 'pipe' })
    } catch (error) {
      out({
        ok: false,
        reason: `${config.worktree.install} failed in ${path}: ${String(error.stderr ?? error.message).slice(-300)}`,
      })
    }
  }
  // Each worktree serves on its own port, so a preview never shoots another
  // checkout's server. A worktree made again keeps the port it had.
  const port = await pickPort({ root: path, slug, range: config.worktree?.ports ?? DEFAULT_PORTS })
  // The code graph builders read in their prepared reading (context.mjs). A
  // run without it still works, so a missing graphify or a failed build is
  // reported and never stops the run.
  let graph = config.graph !== false && hasGraph(path)
  if (config.graph !== false && !graph) {
    try {
      execFileSync('graphify', GRAPH_ARGS, { cwd: path, stdio: 'pipe', timeout: 300_000 })
      graph = hasGraph(path)
    } catch {
      graph = false
    }
  }
  out({
    ok: true,
    path,
    branch,
    graph,
    port,
    ...(port ? {} : { note: `Every port in worktree.ports (${(config.worktree?.ports ?? DEFAULT_PORTS).join('-')}) is taken, so this worktree has none.` }),
    next: 'Enter it (EnterWorktree with this path), then run the workflow by scriptPath from there.',
  })
}

if (command === 'start') {
  // The loop's own scripts must parse: a broken edit stops a run here, not at
  // teardown.
  for (const file of ['run.mjs', 'guard.mjs', 'context.mjs', 'cost.mjs', 'checks.mjs', 'ship.mjs', 'shoot.mjs', 'deploy-checklist.mjs', 'usage-line.mjs', 'lib/port.mjs', 'lib/runs.mjs', 'lib/merge-records.mjs']) {
    try {
      execFileSync('node', ['--check', join(ROOT, 'scripts/loop', file)], { stdio: 'pipe' })
    } catch (error) {
      out({
        ok: false,
        reason: `scripts/loop/${file} doesn't parse: ${String(error.stderr ?? error.message).slice(0, 300)}`,
      })
    }
  }
  // One copy of the loop: it changes only in its own repo. A copy edited by
  // hand runs differently from every other one with nothing to show it
  // (review, finding 10). A copy installed before the manifest existed gets a
  // warning until it is installed again.
  const warnings = []
  const drift = manifestDrift(ROOT)
  if (!drift)
    warnings.push(
      `This copy of the loop has no ${MANIFEST}, so nothing shows whether its files were changed by hand. Install it again from the build loop's repo (node install.mjs <this repo> --force) to record one.`,
    )
  else if (drift.changed.length || drift.missing.length)
    out({
      ok: false,
      reason: `This copy of the loop differs from the build loop${drift.commit ? ` at ${drift.commit.slice(0, 12)}` : ''}.${drift.changed.length ? ` Changed: ${drift.changed.join(', ')}.` : ''}${drift.missing.length ? ` Missing: ${drift.missing.join(', ')}.` : ''} The loop changes only in its own repo, so every copy stays the same. Install it again from there (node install.mjs <this repo> --force), or send this change back first: from the build loop's repo run node install.mjs --sync <this repo>, review the diff and open a pull request there.`,
    })
  const slug = opt('slug')
  const run = opt('run')
  const config = loopConfig()
  if (!config.configured)
    out({
      ok: false,
      reason: `${relative(ROOT, join(ROOT, '.claude/workflows/loop.config.json'))} doesn't exist. Run the build-loop skill's setup first.`,
    })
  // A run changes files, commits and pushes, so it only ever works on its own
  // branch in its own worktree, never in the maintainer's checkout.
  let branch = ''
  try {
    branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  } catch {
    branch = ''
  }
  if (branch !== `${config.branchPrefix}${slug}`)
    out({
      ok: false,
      reason: `The loop runs on branch ${config.branchPrefix}${slug} in its own worktree, and this checkout is on "${branch}". Run node scripts/loop/run.mjs worktree --slug ${slug}, enter the path it prints, and start the workflow from there.`,
    })
  const before = currentPlan(config)
  if (before.level === 'stop')
    out({
      ok: false,
      reason: `${before.reason} Runs pause until ${new Date(before.resumeAt).toISOString()}; start this one after that.`,
      resumeAt: new Date(before.resumeAt).toISOString(),
    })
  const registered = registerRun(
    { run, slug, session: SESSION, pid: SESSION_PID, max: Number(opt('max')) || config.agents.maxPerRun },
    config,
  )
  if (registered.reason) out({ ok: false, reason: registered.reason })
  if (config.keepAwake !== false && process.platform === 'darwin')
    spawn(process.execPath, [fileURLToPath(import.meta.url), 'awake', '--slug', slug], { cwd: LOOP_DIR, detached: true, stdio: 'ignore' }).unref()
  const state = readJson(statePath(slug), { tasks: {} })
  const done = Object.entries(state.tasks)
    .filter(([, t]) => t.status === 'done')
    .map(([id]) => id)
  const cost = estimate(opt('planned') ? JSON.parse(opt('planned')) : {})
  const { configured, ...settings } = config
  const proposals = readProposals(PROPOSALS_FILE)
  // The worktree's port, filled into the settings the workflow reads, so its
  // prompts name the address this run serves on.
  const port = recordedPort(ROOT)
  if (port) {
    settings.screens = screensWithPort(settings.screens, port)
    settings.checks = (settings.checks ?? []).map((c) => ({ ...c, command: withPort(c.command, port) }))
  }
  const answer = {
    ok: true,
    port,
    config: settings,
    done,
    openFollowUps: state.followUps ?? [],
    // Task bodies only while they are short: an agent relays this output word
    // for word. Longer pending lists are passed by the lead as args.tasks.
    pendingTasks:
      JSON.stringify(state.pendingTasks ?? []).length <= 4000 ? (state.pendingTasks ?? []) : [],
    pendingTaskIds: (state.pendingTasks ?? []).map((t) => t.id),
    // Every planned task the state knows is unfinished, whatever the pending
    // list carried. The workflow won't verify or approve while any of these
    // is unbuilt.
    unfinishedTaskIds: Object.entries(state.tasks)
      .filter(([id, t]) => t.status !== 'done' && !id.startsWith('follow-'))
      .map(([id]) => id),
    graph: config.graph !== false && hasGraph(ROOT),
    // Each gate's last verdict, findings and gated commit.
    gates: state.gates ?? {},
    lessons: lessons(),
    openProposals: openProposals(proposals),
    warnings: [...warnings, ...repeatWarnings(proposals)],
    estimate: { ...cost, overBudget: cost.tokens > config.budgetTokens },
  }
  // An agent relays this output, so the workflow checks all of it against this.
  // On one line: Bash cuts output at 30,000 characters.
  console.info(JSON.stringify({ ...answer, answerSha256: sha256(JSON.stringify(answer)) }))
  process.exit(0)
}

if (command === 'awake') {
  // A process of its own that watches the run's record, because finish can't
  // stop one started by an earlier command: the sandbox lets a command signal
  // only what it started itself. caffeinate is tied to this process (-w), so
  // it can't outlive it either.
  const slug = opt('slug')
  const lock = join(LOOP_DIR, `awake-${slug}.lock`)
  if (claimLock(lock, { what: `keeping the Mac awake for ${slug}`, pid: process.pid, since: new Date().toISOString() })) process.exit(0)
  process.on('exit', () => releaseLock(lock))
  spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => process.exit(0))
  for (;;) {
    const run = readRun(slug)
    // A heartbeat that can't be read gives NaN, which is never recent.
    const heard = run && Date.now() - Date.parse(run.heartbeat) < 2 * 60 * 60_000
    if (!heard || (run.pid && !alive(run.pid))) process.exit(0)
    await new Promise((done) => setTimeout(done, 3000))
  }
}

if (command === 'heartbeat') {
  touchRun(opt('slug'))
  out({ ok: true, stopped: isStopped(opt('slug')) })
}

if (command === 'state') {
  const slug = opt('slug')
  if (!slug || !/^[\w.-]+$/.test(slug))
    out({ ok: false, reason: 'Pass --slug with letters, digits, dots, dashes or underscores only.' })
  const path = statePath(slug)
  const state = readJson(path, { tasks: {} })
  // --json-file reads the update from a file in .loop/ and removes it. The
  // workflow sends the state that way because the session's shell check
  // refuses a --json argument holding a backslash, and every task brief has one.
  const file = opt('json-file')
  const raw = file ? readLoopFile(file) : (opt('json') ?? '{}')
  let update
  try {
    update = JSON.parse(raw.trim() || '{}')
  } catch (error) {
    out({ ok: false, reason: `The state update isn't JSON: ${String(error.message).slice(0, 200)}` })
  }
  Object.assign(state.tasks, update.tasks ?? {})
  if (update.followUps) state.followUps = update.followUps
  if (update.pendingTasks) state.pendingTasks = update.pendingTasks
  // Each gate's last verdict and the commit it judged, so a later pass of
  // this slug reviews only what changed since.
  if (update.gates) state.gates = { ...(state.gates ?? {}), ...update.gates }
  state.updated = new Date().toISOString()
  mkdirSync(join(RUNS_DIR, slug), { recursive: true })
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n')
  touchRun(slug, { want: 1 })
  // Committed here, so a push after a wave never finds state.json changed.
  // Every run without this reached the gates with no CI run.
  const commit = commitRunFile(path, slug, 'state')
  if (commit.reason)
    out({ ok: false, path: relative(ROOT, path), reason: `state.json was written but not committed: ${commit.reason}` })
  // The spend so far comes back with every save, so the loop checks its budget
  // after a wave without a separate usage call.
  const { context = 0 } = spentSoFar(slug)
  const live = readRun(slug)
  out({
    ok: true,
    path: relative(ROOT, path),
    committed: commit.committed,
    stopped: isStopped(slug),
    context,
    ...(live ? share(askForSlots(slug, 1, loopConfig())) : {}),
  })
}

if (command === 'save' && rest.includes('--proposals')) {
  // The retro's typed proposals, appended to docs/build-loop/proposals.json for
  // the loop's maintainer. The workflow sends them through a .loop/ file like
  // the state.
  const slug = opt('slug')
  const run = opt('run')
  if (!slug || !/^[\w.-]+$/.test(slug) || !run)
    out({ ok: false, reason: 'Pass --slug (letters, digits, dots, dashes or underscores) and --run.' })
  let proposals
  try {
    proposals = JSON.parse(readLoopFile(opt('json-file') ?? '')).proposals
  } catch (error) {
    out({ ok: false, reason: `The payload isn't JSON with a "proposals" list: ${String(error.message).slice(0, 200)}` })
  }
  const wrong = problemsWith(proposals)
  if (wrong.length) out({ ok: false, reason: `Nothing was saved: ${wrong.join('; ')}.` })
  const { list, added } = appended(readProposals(PROPOSALS_FILE), proposals, { run, slug, date: new Date().toISOString() })
  writeProposals(PROPOSALS_FILE, list)
  let committed = false
  if (rest.includes('--commit')) {
    const commit = commitRunFile(PROPOSALS_FILE, slug, 'proposals')
    if (commit.reason) out({ ok: false, path: relative(ROOT, PROPOSALS_FILE), reason: `proposals.json was written but not committed: ${commit.reason}` })
    committed = commit.committed
  }
  out({ ok: true, path: relative(ROOT, PROPOSALS_FILE), ids: added.map((p) => p.id), committed })
}

if (command === 'proposals') {
  // Closes proposals a check now covers (the loop-maintain skill's pull
  // request, once merged and installed), and marks the lessons they name done.
  const ids = (opt('close') ?? '').split(',').map((id) => id.trim()).filter(Boolean)
  const by = opt('by')
  if (!ids.length || !by) out({ ok: false, reason: 'Pass --close with proposal ids (p1,p2) and --by with what closed them.' })
  const list = readProposals(PROPOSALS_FILE)
  const unknown = ids.filter((id) => !list.some((p) => p.id === id))
  if (unknown.length) out({ ok: false, reason: `${relative(ROOT, PROPOSALS_FILE)} holds no ${unknown.join(', ')}.` })
  const date = new Date().toISOString()
  const closing = list.filter((p) => ids.includes(p.id))
  writeProposals(
    PROPOSALS_FILE,
    list.map((p) => (ids.includes(p.id) ? { ...p, status: 'closed', closedBy: by, closed: date } : p)),
  )
  let marked = 0
  const named = closing.map((p) => p.lesson).filter(Boolean)
  if (named.length && existsSync(LESSONS_FILE)) {
    const done = markLessonsDone(readFileSync(LESSONS_FILE, 'utf8'), named)
    writeFileSync(LESSONS_FILE, done.text)
    marked = done.marked
  }
  if (rest.includes('--commit'))
    for (const [path, name] of [[PROPOSALS_FILE, 'proposals'], ...(marked ? [[LESSONS_FILE, 'lessons']] : [])]) {
      const commit = commitRunFile(path, null, name, `Close proposals ${ids.join(', ')} (${name})`)
      if (commit.reason) out({ ok: false, reason: `${name} was written but not committed: ${commit.reason}` })
    }
  out({ ok: true, closed: ids, lessonsMarked: marked })
}

if (command === 'commit') {
  // Nobody else commits these in the owner flow, and ship.mjs update refuses a
  // worktree that isn't clean, so one research file once kept every gate from
  // running.
  const slug = opt('slug')
  if (!slug || !/^\w[\w.-]*$/.test(slug))
    out({ ok: false, reason: 'Pass --slug with letters, digits, dots, dashes or underscores only.' })
  const paths = [join(RUNS_DIR, slug), join(LOOP_DOCS, 'research', slug)].filter((path) => existsSync(path))
  const commit = paths.length ? commitRunFile(paths, slug, 'spec and research') : { committed: false }
  if (commit.reason) out({ ok: false, reason: `The run's files were not committed: ${commit.reason}` })
  out({ ok: true, paths: paths.map((path) => relative(ROOT, path)), committed: commit.committed })
}

if (command === 'save') {
  // The workflow writes {"text": "..."} to a file in .loop/ and passes
  // --json-file: the session refuses heredocs, and refuses a subagent writing a
  // report file itself. Without it the text comes on stdin. --commit commits
  // the saved file alone, so it is in the branch before the loop pushes.
  const slug = opt('slug')
  const name = (opt('name') ?? '').replace(/[^\w.-]/g, '')
  if (!slug || !/^[\w.-]+$/.test(slug) || !name)
    out({ ok: false, reason: 'Pass --slug (letters, digits, dots, dashes or underscores) and --name.' })
  const file = opt('json-file')
  let text = ''
  if (file) {
    try {
      text = String(JSON.parse(readLoopFile(file)).text ?? '')
    } catch (error) {
      out({ ok: false, reason: `${file} isn't JSON with a "text" key: ${String(error.message).slice(0, 200)}` })
    }
  } else for await (const chunk of process.stdin) text += chunk
  const path = join(RUNS_DIR, slug, name)
  mkdirSync(join(RUNS_DIR, slug), { recursive: true })
  writeFileSync(path, text.trim() + '\n')
  let committed = false
  if (rest.includes('--commit')) {
    const commit = commitRunFile(path, slug, name)
    if (commit.reason) out({ ok: false, path: relative(ROOT, path), reason: `${name} was written but not committed: ${commit.reason}` })
    committed = commit.committed
  }
  out({ ok: true, path: relative(ROOT, path), chars: text.length, committed })
}

if (command === 'stop') {
  const runs = activeRuns(loopConfig()).map((r) => r.slug)
  const all = rest.includes('--all')
  const slug = opt('slug') ?? (runs.length === 1 ? runs[0] : undefined)
  if (!all && !slug)
    out({ ok: false, reason: runs.length ? `Several runs are working (${runs.join(', ')}). Pass --slug for one, or --all.` : 'No run is working. Pass --all to refuse every subagent anyway.' })
  if (!all && !/^[\w.-]+$/.test(slug)) out({ ok: false, reason: 'Pass --slug with letters, digits, dots, dashes or underscores only.' })
  stopRun(all ? null : slug, opt('reason') ?? '')
  out({ ok: true, stopped: all ? 'every run' : slug, note: "Its agents' next commands will be refused. Run finish once they are idle." })
}

if (command === 'finish') {
  const slug = opt('slug')
  const run = opt('run')
  const config = loopConfig()
  // Processes the run's agents left behind: heavy commands whose nearest
  // Claude ancestor is this session's and that work inside this run's
  // worktree. A server the person started in their own terminal, another
  // session's, or the lead's own test run elsewhere is never touched.
  // A sandbox may refuse ps; the run still gives its place back below.
  let listing = ''
  try {
    listing = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  } catch {
    listing = ''
  }
  const rows = listing
    .split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, cmd]) => ({ pid: Number(pid), ppid: Number(ppid), cmd }))
  const byPid = new Map(rows.map((r) => [r.pid, r]))
  const nearestClaude = (pid) => {
    for (let r = byPid.get(pid), hops = 0; r && hops < 30; r = byPid.get(r.ppid), hops++)
      if (/(^|\/)claude(\s|$)/.test(r.cmd)) return r.pid
    return null
  }
  const ownClaude = nearestClaude(process.ppid)
  const fromClaude = (row) => ownClaude !== null && nearestClaude(row.ppid) === ownClaude
  // Never this process or the shell that started it: a command line that only
  // mentions a heavy command would otherwise match.
  const ancestors = new Set()
  for (let r = byPid.get(process.pid), hops = 0; r && hops < 30; r = byPid.get(r.ppid), hops++)
    ancestors.add(r.pid)
  const polling = (cmd) => /\b(until|while)\b.*\bdo\b.*\bsleep\b/.test(cmd)
  const found = rows.filter((row) => !ancestors.has(row.pid) && (isHeavy(row.cmd, config) || polling(row.cmd)) && fromClaude(row))
  const real = (path) => {
    try {
      return isAbsolute(path) ? realpathSync.native(path) : null
    } catch {
      return null
    }
  }
  // The folder each of these works in, by pid, as lsof -F prints it: a line
  // p<pid>, then n<path>.
  const folders = new Map()
  if (found.length) {
    const listed = spawnSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', found.map((row) => row.pid).join(',')], { encoding: 'utf8', timeout: 20_000 })
    let pid = null
    for (const line of (listed.stdout ?? '').split('\n'))
      if (line[0] === 'p') pid = Number(line.slice(1))
      else if (line[0] === 'n') folders.set(pid, real(line.slice(1)))
  }
  const worktree = plainSlug(slug) ? real(join(WORKTREES_DIR, `loop-${slug}`)) : null
  const killed = []
  const leftRunning = []
  for (const row of found) {
    const name = `${row.pid} ${row.cmd.slice(0, 80)}`
    const folder = folders.get(row.pid)
    if (!folder) leftRunning.push(`${name} (left running: its folder could not be read)`)
    else if (worktree && (folder === worktree || folder.startsWith(worktree + sep))) {
      try {
        process.kill(row.pid, 'SIGTERM')
        killed.push(name)
      } catch {
        // already gone
      }
    }
  }
  const heavy = readJson(HEAVY_LOCK, null)
  if (heavy && !alive(heavy.pid)) rmSync(HEAVY_LOCK, { force: true })
  const session = readRun(slug)?.session ?? SESSION
  endRun(slug, run)
  let cost = null
  try {
    cost = JSON.parse(
      execFileSync(
        'node',
        [
          join(ROOT, 'scripts/loop/cost.mjs'),
          '--slug',
          slug,
          ...(opt('flow') ? ['--flow', opt('flow')] : []),
          ...(opt('dir') ? ['--dir', opt('dir')] : ['--latest', ...(session ? ['--session', session] : [])]),
        ],
        { encoding: 'utf8' },
      ),
    )
  } catch (error) {
    cost = { error: String(error.message).slice(0, 200) }
  }
  // Committed like the state, so the next start of this slug finds a clean
  // worktree: ship.mjs update refuses one that isn't.
  let branch = ''
  try {
    branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
  } catch {
    branch = ''
  }
  if (slug && branch === `${config.branchPrefix}${slug}`)
    for (const path of [join(RUNS_DIR, slug, 'cost.md'), COSTS_FILE]) {
      const commit = existsSync(path) ? commitRunFile(path, slug, 'cost report') : {}
      if (commit.reason) cost = { ...cost, uncommitted: commit.reason }
    }
  out({ ok: true, killed, leftRunning, cost })
}

console.error(`Unknown command "${command}". See the comment at the top of scripts/loop/run.mjs.`)
process.exit(1)
