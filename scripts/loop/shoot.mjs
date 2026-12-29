#!/usr/bin/env node
// Screenshots for the build loop's UI gate and design previews. Shoots each
// screen at every width and theme in the `screens` settings, signed in as the
// role that sees it, under the machine's heavy lock.
//
//   node scripts/loop/shoot.mjs --routes "/settings as admin,/ as anonymous"
//
// --scroll-to "<text>" scrolls the first element showing that text into view
// before each shot, for what sits below the first screenful (many apps scroll
// inside their own frame, so a full-page shot can't reach it):
//
//   node scripts/loop/shoot.mjs --scroll-to "Billing address" --routes "/settings as admin"
//
// Roles are the keys of screens.roles; each maps to a Playwright storage
// state file (a saved session) or null for signed out. When starting the
// server ends the saved sessions (it empties the test database, say), set
// screens.signIn to the command that saves them again. It runs once the server
// answers and before the shots, with LOOP_PORT, and the shoot fails when it does.
//
// A shot by a role with a saved session has to end at the route asked for. One
// that lands elsewhere, such as the sign-in page, fails the shoot and is left
// out of shots. A route that redirects on purpose names its end:
//
//   node scripts/loop/shoot.mjs --routes "/settings/old as admin ends at /settings"
//
// The whole script stops itself after screens.limitMinutes (20 when unset),
// and stops the server it started however it ends.
//
// {port} in screens.baseUrl, start, signIn and command is the
// worktree's own port (.loop/port, written by `run.mjs worktree`; picked here
// when there is none), also passed as LOOP_PORT. When screens.start is set,
// this script starts the server itself, waits for it, and stops it after. If
// something already answers at screens.baseUrl then, it is a server this
// script did not start (another checkout's, or one left running), so it shoots
// nothing and reports it as a problem: the maintainer's own server once held
// the loop's port, and previews judged screens of the wrong code. With no
// screens.start, the project serves its own screens and whatever answers is shot.
//
// When screens.command is set, that command is run instead, with LOOP_SHOTS
// (the routes as JSON), LOOP_SHOTS_OUT (the folder), LOOP_SHOTS_SCROLL_TO and
// LOOP_PORT in its environment; it must write report.json there in the shape
// below, and signs in by itself. An entry with url (where the page ended) is
// held to its route like the built-in shots.
//
// Prints { ok, out, shots: [file], problems: [text] }: a page that answers
// with an error status, logs a browser error or scrolls sideways is a
// problem, and the UI gate reports each one. A shoot that failed prints
// { ok: false, reason, problems: [reason] }.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { takeHeavyLock } from './lib/heavy-lock.mjs'
import { LOOP_DIR, ROOT, loopConfig } from './lib/loop-config.mjs'
import { DEFAULT_PORTS, pickPort, recordedPort, screensWithPort, usesPort } from './lib/port.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
// Everything this script starts gets a process group of its own, so what a
// command starts in turn stops with it. The exit event covers every end but a
// kill -9: out(), an error, the time limit and a signal.
const groups = new Set()
const stopAll = () => {
  for (const pid of groups)
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      // already gone
    }
  groups.clear()
}
process.on('exit', stopAll)
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => process.exit(code))
const start = (command, options) => {
  const child = spawn(command, { cwd: ROOT, shell: true, detached: true, ...options })
  groups.add(child.pid)
  return child
}
/** Runs a command to its end without holding up the time limit: { code, output }. */
const run = (command, env) =>
  new Promise((done) => {
    const child = start(command, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...portEnv, ...env } })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))
    child.on('close', (code) => done({ code: code ?? 1, output }))
  })
const out = (value) => {
  stopAll()
  console.info(JSON.stringify(value, null, 2))
  process.exit(0)
}
const config = loopConfig()
if (!config.screens) out({ ok: false, reason: 'This project has no screens setting, so there is nothing to shoot.' })
const port =
  recordedPort(ROOT) ??
  (usesPort(config) ? await pickPort({ root: ROOT, range: config.worktree?.ports ?? DEFAULT_PORTS }) : null)
if (usesPort(config) && !port)
  out({ ok: false, reason: 'The screens settings use {port}, and no free port was found for this checkout.' })
const screens = screensWithPort(config.screens, port)
const limit = screens.limitMinutes ?? 20
setTimeout(() => {
  const reason = `The shoot took longer than ${limit} minutes (screens.limitMinutes), so it was stopped. Shoot fewer routes at a time.`
  out({ ok: false, reason, problems: [reason] })
}, limit * 60_000).unref()
const portEnv = port ? { LOOP_PORT: String(port) } : {}
const roles = screens.roles ?? { anonymous: null }
const firstRole = Object.keys(roles)[0] ?? 'anonymous'
const routes = (arg('routes') ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((entry) => {
    const [shown, end] = entry.split(/\s+ends at\s+/)
    const [path, role] = shown.split(/\s+as\s+/)
    return { path: path.trim(), role: (role ?? firstRole).trim(), ...(end ? { end: end.trim() } : {}) }
  })
if (!routes.length) out({ ok: false, reason: 'Pass --routes "/path as role,...".' })
const unknown = routes.filter((r) => !(r.role in roles))
if (unknown.length)
  out({
    ok: false,
    reason: `Unknown roles: ${[...new Set(unknown.map((r) => r.role))].join(', ')}. Known: ${Object.keys(roles).join(', ')}.`,
  })

const scrollTo = arg('scroll-to') ?? ''
// A folder per worktree, so two runs never judge each other's screenshots.
const dir = arg('out') ?? join(LOOP_DIR, 'shots', basename(ROOT))
rmSync(dir, { recursive: true, force: true })
mkdirSync(dir, { recursive: true })
takeHeavyLock('loop screenshots', { waitMs: 8 * 60 * 1000 })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const answers = async (url) => {
  try {
    await fetch(url, { signal: AbortSignal.timeout(5000) })
    return true
  } catch {
    return false
  }
}

/** Who listens on the address's port, when lsof can tell: ": process 123 (node)". */
function listener(url) {
  try {
    const { port, protocol } = new URL(url)
    const r = spawnSync('lsof', ['-nP', `-iTCP:${port || (protocol === 'https:' ? 443 : 80)}`, '-sTCP:LISTEN', '-Fpc'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    const pid = r.stdout?.match(/^p(\d+)/m)?.[1]
    const name = r.stdout?.match(/^c(.+)$/m)?.[1]
    return pid ? `: process ${pid}${name ? ` (${name})` : ''}` : ''
  } catch {
    return ''
  }
}

async function builtIn() {
  const require = createRequire(join(ROOT, 'package.json'))
  let chromium
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    try {
      chromium = require(name).chromium
      break
    } catch {
      // try the next one
    }
  }
  if (!chromium)
    out({
      ok: false,
      reason:
        "Playwright isn't installed in this repo, so the built-in screenshots can't run. Install it, or set screens.command to the project's own screenshot command.",
    })
  const lost = [...new Set(routes.map((r) => roles[r.role]).filter((file) => file && !existsSync(join(ROOT, file))))]
  if (lost.length)
    out({ ok: false, reason: `No saved session at ${lost.join(', ')}, so nothing was shot signed in. Set screens.signIn to the command that saves it.` })
  const widths = screens.widths ?? [1440, 375]
  const themes = screens.themes ?? ['light', 'dark']
  const browser = await chromium.launch()
  const report = []
  try {
    for (const route of routes)
      for (const width of widths)
        for (const theme of themes) {
          const context = await browser.newContext({
            storageState: roles[route.role] ? join(ROOT, roles[route.role]) : undefined,
            viewport: { width, height: width < 600 ? 812 : 900 },
            colorScheme: theme === 'dark' ? 'dark' : 'light',
          })
          if (screens.themeCookie)
            await context.addCookies([{ name: screens.themeCookie, value: theme, url: screens.baseUrl }])
          const page = await context.newPage()
          const errors = []
          page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 300)))
          page.on('pageerror', (e) => errors.push(e.message.slice(0, 300)))
          let status = null
          try {
            const response = await page.goto(new URL(route.path, screens.baseUrl).href)
            status = response?.status() ?? null
            await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
          } catch (error) {
            errors.push(String(error.message).slice(0, 300))
          }
          if (scrollTo) {
            const target = page.getByText(scrollTo).first()
            const found = await target
              .scrollIntoViewIfNeeded({ timeout: 5000 })
              .then(() => true)
              .catch(() => false)
            if (!found) errors.push(`Nothing on the screen shows "${scrollTo}" to scroll to.`)
          }
          const sidewaysScroll = await page
            .evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
            .catch(() => false)
          const file = join(
            dir,
            `${route.role}${route.path.replace(/[^\w]+/g, '-').replace(/-$/, '') || '-home'}-${width}-${theme}.png`,
          )
          await page.screenshot({ path: file, animations: 'disabled' }).catch(() => {})
          report.push({ ...route, url: page.url(), width, theme, file, status, errors, sidewaysScroll })
          await context.close()
        }
  } finally {
    await browser.close()
  }
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2))
}

try {
  if (screens.command) {
    const { output } = await run(screens.command, { LOOP_SHOTS: JSON.stringify(routes), LOOP_SHOTS_OUT: dir, LOOP_SHOTS_SCROLL_TO: scrollTo })
    if (!existsSync(join(dir, 'report.json')))
      out({ ok: false, reason: `No screenshots were taken. The command said:\n${output.slice(-2000)}` })
  } else {
    const already = await answers(screens.baseUrl)
    if (already && screens.start) {
      const reason = `Something this script did not start already answers at ${screens.baseUrl}${listener(screens.baseUrl)}. It may serve another checkout's code, so nothing was shot. Stop it, or give this worktree another port in .loop/port, and shoot again.`
      out({ ok: false, reason, problems: [reason] })
    }
    if (!already) {
      if (!screens.start)
        out({ ok: false, reason: `Nothing answers at ${screens.baseUrl} and screens.start isn't set.` })
      const server = start(screens.start, { stdio: 'ignore', env: { ...process.env, ...portEnv } })
      let exited = null
      server.on('exit', (code) => (exited = code ?? 'a signal'))
      const until = Date.now() + 180000
      while (exited === null && !(await answers(screens.baseUrl)) && Date.now() < until) await sleep(2000)
      if (exited !== null)
        out({ ok: false, reason: `"${screens.start}" exited with ${exited} before anything answered at ${screens.baseUrl}.` })
      if (!(await answers(screens.baseUrl)))
        out({ ok: false, reason: `Started "${screens.start}" but nothing answered at ${screens.baseUrl} within 3 minutes.` })
    }
    if (screens.signIn) {
      const { code, output } = await run(screens.signIn)
      if (code !== 0) {
        const reason = `screens.signIn ("${screens.signIn}") exited with ${code}, so nothing was shot. It said:\n${output.slice(-2000)}`
        out({ ok: false, reason, problems: [reason] })
      }
    }
    await builtIn()
  }
} finally {
  stopAll()
}

const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'))
if (!report.length) out({ ok: false, reason: 'No screenshots were taken: report.json is empty.' })
// Where each shot should have ended: the route's own end, else the route
// itself for a role with a saved session. A page that never loaded has no
// address to compare, and its error is a problem below.
const pathOf = (url) => new URL(url, screens.baseUrl).pathname.replace(/(.)\/$/, '$1')
const landedElsewhere = (s) => {
  const wanted = s.end ?? (roles[s.role] ? s.path : null)
  return wanted && /^https?:/.test(s.url ?? '') && pathOf(s.url) !== pathOf(wanted) ? `${s.role} ${s.path} landed on ${pathOf(s.url)}, not ${pathOf(wanted)}` : null
}
const elsewhere = [...new Set(report.map(landedElsewhere).filter(Boolean))]
const problems = [
  ...elsewhere,
  ...report.flatMap((s) => [
    ...(s.status && s.status >= 400 ? [`${s.role} ${s.path} answered ${s.status}`] : []),
    ...(s.sidewaysScroll ? [`${s.role} ${s.path} scrolls sideways at ${s.width}px (${s.theme})`] : []),
    ...(s.errors ?? []).map((e) => `${s.role} ${s.path} at ${s.width}px (${s.theme}) logged: ${e}`),
  ]),
]
out({
  ok: !elsewhere.length,
  ...(elsewhere.length
    ? { reason: `These shots don't show the route asked for, so they prove nothing about it: ${elsewhere.join('; ')}. If a session ended, set screens.signIn. If the route redirects on purpose, add "ends at <path>" to it.` }
    : {}),
  out: dir,
  shots: report.filter((s) => !landedElsewhere(s)).map((s) => s.file),
  problems: [...new Set(problems)],
})
