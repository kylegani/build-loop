// A port per worktree. Two checkouts serving on one port shoot each other's
// code: the maintainer's own dev server once held the loop's port, and four of
// five design previews judged screens they never saw. `run.mjs worktree`
// picks a free port for each run's worktree and writes it to that worktree's
// .loop/port; the settings use it as {port} in screens.baseUrl, screens.start
// and screens.command, and in the check commands. Scripts also pass it on as
// LOOP_PORT in the environment.
//
// Ports come from worktree.ports in the settings ([from, to], default
// [5200, 5999]). A port another worktree of this repo already recorded is
// never given out again, nor one something answers on.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { MAIN_ROOT } from './loop-config.mjs'

export const DEFAULT_PORTS = [5200, 5999]
const portFile = (root) => join(root, '.loop', 'port')
const real = (path) => (existsSync(path) ? realpathSync(path) : path)

/** The port recorded for a checkout, or null. */
export function recordedPort(root) {
  try {
    const port = Number(readFileSync(portFile(root), 'utf8').trim())
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

export function recordPort(root, port) {
  mkdirSync(join(root, '.loop'), { recursive: true })
  writeFileSync(portFile(root), `${port}\n`)
}

/** Ports the repo's other checkouts recorded. */
function claimedElsewhere(root) {
  const claimed = new Set()
  let list = ''
  try {
    list = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: MAIN_ROOT, encoding: 'utf8' })
  } catch {
    return claimed
  }
  for (const line of list.split('\n')) {
    if (!line.startsWith('worktree ')) continue
    const path = line.slice('worktree '.length)
    if (real(path) === real(root)) continue
    const port = recordedPort(path)
    if (port) claimed.add(port)
  }
  return claimed
}

const connects = (port, host) =>
  new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (value) => {
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })

const binds = (port) =>
  new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => server.close(() => resolve(true)))
  })

/** True when nothing listens on the port on this machine. */
export async function portFree(port) {
  if ((await connects(port, '127.0.0.1')) || (await connects(port, '::1'))) return false
  return binds(port)
}

/**
 * The checkout's port: the one it recorded, unless another checkout holds it
 * too; else the first free one in the range, starting at a place set by the
 * slug so two runs rarely try the same ports. Records it. Null when every
 * port in the range is taken.
 */
export async function pickPort({ root, slug = '', range = DEFAULT_PORTS }) {
  const others = claimedElsewhere(root)
  const recorded = recordedPort(root)
  if (recorded && !others.has(recorded)) return recorded
  const [from, to] = range
  const size = to - from + 1
  let start = 0
  for (const ch of slug || root) start = (start * 31 + ch.charCodeAt(0)) % size
  for (let i = 0; i < size; i++) {
    const port = from + ((start + i) % size)
    if (others.has(port) || !(await portFree(port))) continue
    recordPort(root, port)
    return port
  }
  return null
}

/** Text with {port} filled in; unchanged when there is no port. */
export const withPort = (text, port) => (typeof text === 'string' && port ? text.replaceAll('{port}', String(port)) : text)

/** The screens settings with {port} filled in. */
export function screensWithPort(screens, port) {
  if (!screens || !port) return screens
  return {
    ...screens,
    baseUrl: withPort(screens.baseUrl, port),
    start: withPort(screens.start, port),
    signIn: withPort(screens.signIn, port),
    command: withPort(screens.command, port),
  }
}

/** True when the settings use {port} anywhere a server is started or reached. */
export const usesPort = (config) =>
  /\{port\}/.test(JSON.stringify([config.screens ?? null, (config.checks ?? []).map((c) => c.command)]))
