#!/usr/bin/env node
// The build loop's script checks. Runs every deterministic check in the
// settings (`checks`) on the run's worktree before any gate agent reads a
// line, and prints one JSON result. A failure goes straight to a fixer with
// its error text; gate agents only judge what a script can't.
//
//   node scripts/loop/checks.mjs --base origin/main [--only typecheck,lint] [--outside-sandbox]
//
// Each check is { name, command, when?, files?, rerunFailed?, outsideSandbox? }:
//   when         a pattern; the check runs only when a changed path matches it
//   files        a pattern; the changed paths that match replace {files} in the
//                command, and the check is skipped when none do
//   rerunFailed  { pattern, command }: pattern (one capture group) finds each
//                failing test file in the output, and command ({files}) reruns
//                only those once. A pass then makes them flaky, not failed: a
//                failure in a file the change never touched is often a timer
//                or a race.
//   outsideSandbox
//                true for a check that can't run inside Claude Code's sandbox
//                (it reads a file the sandbox hides, or writes outside the
//                worktree). A plain call leaves it out and names it in
//                leftForOutside; a second call with --outside-sandbox, itself
//                started outside the sandbox, runs only these. One that still
//                meets the sandbox is in couldNotRun, never in failures: it
//                says nothing about the code. --only runs any check it names.
// Prints { ok, failures: [{ check, output }], passed: [check], skipped: [check], flaky?: [file],
// couldNotRun?: [{ check, output }], leftForOutside?: [check] },
// or { ok: false, busy: true, note } when another heavy process kept the machine.
//
// Every check runs at the root of the worktree the command was started in
// (any folder inside it), even when the script itself is another checkout's
// copy of this repository, so the checks always judge the run's own code.
// {port} in a command is that worktree's port (.loop/port, see
// scripts/loop/lib/port.mjs), also passed as LOOP_PORT.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { takeHeavyLock } from './lib/heavy-lock.mjs'
import { MAIN_ROOT, ROOT as SCRIPT_ROOT, loopConfig } from './lib/loop-config.mjs'
import { touchRun } from './lib/runs.mjs'
import { DEFAULT_PORTS, pickPort, recordedPort, usesPort, withPort } from './lib/port.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const real = (path) => (existsSync(path) ? realpathSync(path) : path)
/** The checkout the command was started in, when it belongs to this repository; else this script's. */
function worktreeRoot() {
  try {
    const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const top = git(['rev-parse', '--show-toplevel'], process.cwd())
    const common = dirname(resolve(top, git(['rev-parse', '--git-common-dir'], top)))
    if (real(common) === real(MAIN_ROOT)) return real(top)
  } catch {
    // not in a checkout of this repository
  }
  return SCRIPT_ROOT
}
const ROOT = worktreeRoot()
const worktreeSlug = () => basename(ROOT).match(/^loop-(.+)$/)?.[1] ?? null
const config = loopConfig()
const port =
  recordedPort(ROOT) ??
  (usesPort(config) ? await pickPort({ root: ROOT, range: config.worktree?.ports ?? DEFAULT_PORTS }) : null)
const env = { ...process.env, ...(port ? { LOOP_PORT: String(port) } : {}) }
const base = arg('base') ?? `origin/${config.baseBranch}`
const only = arg('only')
  ?.split(',')
  .map((s) => s.trim())

// Checks need no agents of their own, so the run's share is free meanwhile.
const checking = config.branchPrefix && worktreeSlug()
if (checking) touchRun(checking, { want: 1 })

takeHeavyLock('the loop check script', {
  waitMs: 8 * 60 * 1000,
  // Another run's tests can hold the machine for longer than one command may
  // wait. That says nothing about this change, so it is reported apart from a
  // failure and the caller runs the command again.
  onBusy: (holder) => {
    console.info(
      JSON.stringify({
        ok: false,
        busy: true,
        failures: [],
        note: `Nothing was checked: ${holder.what} (process ${holder.pid}) has used the machine since ${holder.since}. Run this command again; it waits up to 8 minutes each time.`,
      }),
    )
    process.exit(0)
  },
})

function sh(command, args) {
  const r = args
    ? spawnSync(command, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    : spawnSync(command, { cwd: ROOT, env, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024 })
  return { status: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}
const tail = (text, n = 3000) => (text.length > n ? `...${text.slice(-n)}` : text)
const quote = (path) => `'${path.replace(/'/g, "'\\''")}'`

const names = (text) =>
  text
    .split('\n')
    .map((f) => f.trim())
    .filter((f) => f && existsSync(join(ROOT, f)))
const files = [
  ...new Set([
    ...names(sh('git', ['diff', '--name-only', '--diff-filter=ACMR', `${base}...HEAD`]).output),
    ...names(sh('git', ['ls-files', '--others', '--exclude-standard']).output),
    ...names(sh('git', ['diff', '--name-only', '--diff-filter=ACMR', 'HEAD']).output),
  ]),
]

const failures = []
const passed = []
const skipped = []
const flaky = []
const couldNotRun = []
const leftForOutside = []
const outsideCall = process.argv.includes('--outside-sandbox')
const REFUSED = /\bEPERM\b|operation not permitted/i
const fails = (check, command, output) =>
  check.outsideSandbox && REFUSED.test(output)
    ? couldNotRun.push({ check: check.name, command, output: tail(output) })
    : failures.push({ check: check.name, command, output: tail(output) })
for (const check of config.checks) {
  if (only && !only.includes(check.name)) continue
  if (!only && Boolean(check.outsideSandbox) !== outsideCall) {
    if (!outsideCall) leftForOutside.push(check.name)
    continue
  }
  if (check.when && !files.some((f) => new RegExp(check.when).test(f))) {
    skipped.push(check.name)
    continue
  }
  let command = withPort(check.command, port)
  if (check.files) {
    const picked = files.filter((f) => new RegExp(check.files).test(f))
    if (!picked.length) {
      skipped.push(check.name)
      continue
    }
    command = command.replace('{files}', picked.map(quote).join(' '))
  }
  const r = sh(command)
  if (r.status === 0) {
    passed.push(check.name)
    continue
  }
  const failing = check.rerunFailed
    ? [...new Set([...r.output.matchAll(new RegExp(check.rerunFailed.pattern, 'gm'))].map((m) => m[1]).filter(Boolean))]
    : []
  if (!failing.length) {
    fails(check, command, r.output)
    continue
  }
  const rerun = withPort(check.rerunFailed.command, port).replace('{files}', failing.map(quote).join(' '))
  const again = sh(rerun)
  if (again.status === 0) {
    passed.push(check.name)
    flaky.push(...failing)
  } else fails(check, rerun, `Failing: ${failing.join(', ')}\n${tail(again.output)}`)
}
console.info(
  JSON.stringify(
    {
      ok: failures.length === 0 && couldNotRun.length === 0,
      failures,
      passed,
      skipped,
      ...(flaky.length ? { flaky } : {}),
      ...(couldNotRun.length ? { couldNotRun } : {}),
      ...(leftForOutside.length ? { leftForOutside } : {}),
      changedFiles: files.length,
      ...(config.checks.length ? {} : { note: 'No checks are set in loop.config.json.' }),
    },
    null,
    2,
  ),
)
