// Tests for scripts/loop/shoot.mjs and the port each worktree gets, on a
// throwaway repository. The dummy servers run as child processes: the tests
// call the scripts synchronously, so a server in this process couldn't answer.
//   node --test scripts/loop/shoot.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

const children = []
const repos = []
after(() => {
  for (const child of children) child.kill('SIGTERM')
  for (const repo of repos) repo.remove()
})

/** A free port, found by letting the system pick one. */
const freePort = () =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

/** Starts a server in another process that answers every request, and waits for it. */
function dummyServer(port) {
  const child = spawn('node', ['-e', `require('http').createServer((q, s) => s.end('someone else')).listen(${port}, '127.0.0.1', () => console.log('ready'))`])
  children.push(child)
  return new Promise((resolve) => child.stdout.once('data', () => resolve(child)))
}

const answers = async (port) => {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
    return true
  } catch {
    return false
  }
}

const START = `node -e "require('fs').writeFileSync('.loop/started', '{port}'); require('http').createServer((q, s) => s.end('ok')).listen({port}, '127.0.0.1')"`

function shootRepo() {
  const repo = makeRepo({
    config: { screens: { baseUrl: 'http://127.0.0.1:{port}', start: START, roles: { anonymous: null } } },
  })
  repos.push(repo)
  return repo
}

describe('shoot.mjs', () => {
  it("refuses to shoot a server it did not start that answers on the worktree's port", async () => {
    const port = await freePort()
    await dummyServer(port)
    const repo = shootRepo()
    repo.write('.loop/port', String(port))
    const result = repo.run('shoot.mjs', ['--routes', '/ as anonymous'])
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /did not start/)
    assert.equal(result.json.problems.length, 1)
    assert.equal(existsSync(join(repo.root, '.loop/started')), false)
  })

  it("starts its own server on the worktree's port, filling {port} in, and stops it after", async () => {
    const port = await freePort()
    const repo = shootRepo()
    repo.write('.loop/port', String(port))
    const result = repo.run('shoot.mjs', ['--routes', '/ as anonymous'])
    // The fixture has no Playwright, so it stops there: after its own server answered.
    assert.match(result.json?.reason ?? '', /Playwright isn't installed/, result.stdout + result.stderr)
    assert.equal(readFileSync(join(repo.root, '.loop/started'), 'utf8'), String(port))
    assert.equal(await answers(port), false)
  })
})

// A stand-in for Playwright that fetches the page with the saved session's
// cookie, follows redirects and writes a file for the screenshot.
const PLAYWRIGHT = `
const { readFileSync, writeFileSync } = require('node:fs')
exports.chromium = { launch: async () => ({
  close: async () => {},
  newContext: async ({ storageState }) => {
    const cookie = storageState ? JSON.parse(readFileSync(storageState, 'utf8')).cookie : ''
    return { addCookies: async () => {}, close: async () => {}, newPage: async () => {
      let at = 'about:blank'
      return {
        on: () => {},
        url: () => at,
        goto: async (url) => { const r = await fetch(url, { headers: { cookie } }); at = r.url; return { status: () => r.status } },
        waitForLoadState: async () => {},
        evaluate: async () => false,
        screenshot: async ({ path }) => writeFileSync(path, 'png'),
      }
    } }
  },
}) }`
// Like an e2e server that starts on an empty database: it knows only the
// session handed out since it started, and sends everyone else to /sign-in.
const SERVER = `
const session = 'owner-' + process.pid
require('node:http').createServer((q, s) => {
  if (q.url === '/session') return s.end(session)
  const go = (to) => s.writeHead(302, { location: to }).end()
  if (q.url !== '/sign-in' && q.headers.cookie !== session) return go('/sign-in')
  if (q.url === '/old') return go('/admin')
  s.end('ok')
}).listen(Number(process.env.LOOP_PORT), '127.0.0.1')`
const SIGN_IN = `
const { appendFileSync, writeFileSync } = require('node:fs')
fetch('http://127.0.0.1:' + process.env.LOOP_PORT + '/session').then((r) => r.text()).then((cookie) => {
  appendFileSync('.loop/signed-in', cookie + '\\n')
  writeFileSync('owner.json', JSON.stringify({ cookie }))
})`

async function signedInRepo(screens = {}) {
  const port = await freePort()
  const repo = makeRepo({
    config: {
      screens: {
        baseUrl: 'http://127.0.0.1:{port}',
        start: 'node server.cjs',
        roles: { owner: 'owner.json', anonymous: null },
        widths: [1440],
        themes: ['light'],
        ...screens,
      },
    },
    files: { 'server.cjs': SERVER, 'sign-in.cjs': SIGN_IN, 'owner.json': '{"cookie":"owner-from-last-week"}', 'node_modules/playwright/index.js': PLAYWRIGHT },
  })
  repos.push(repo)
  repo.write('.loop/port', String(port))
  const shoot = (routes) => {
    // No shoot here takes long, so one that hangs fails its test instead of holding it up.
    const result = repo.run('shoot.mjs', ['--routes', routes], { timeout: 30_000 })
    assert.ok(result.json, result.stdout + result.stderr)
    return result.json
  }
  return { repo, port, shoot }
}

describe('shoot.mjs signed in', () => {
  it('fails, naming the route, when a signed-in shot shows the sign-in page', async () => {
    const { shoot, port } = await signedInRepo()
    const json = shoot('/admin as owner,/sign-in as anonymous')
    assert.equal(json.ok, false)
    assert.match(json.reason, /owner \/admin landed on \/sign-in/)
    assert.equal(json.shots.length, 1, 'only the anonymous shot counts')
    assert.match(json.shots[0], /anonymous-sign-in/)
    assert.equal(await answers(port), false)
  })

  it('runs screens.signIn once, when the server answers and before the shots', async () => {
    const { repo, shoot } = await signedInRepo({ signIn: 'node sign-in.cjs' })
    const json = shoot('/admin as owner,/people as owner')
    assert.deepEqual([json.ok, json.shots?.length], [true, 2], JSON.stringify(json))
    assert.equal(readFileSync(join(repo.root, '.loop/signed-in'), 'utf8').trim().split('\n').length, 1)
  })

  it('fails with what the sign-in said when it fails, and shoots nothing', async () => {
    const { shoot, port } = await signedInRepo({ signIn: `node -e "console.error('no code for {port}'); process.exit(1)"` })
    const json = shoot('/admin as owner')
    assert.equal(json.ok, false)
    assert.match(json.reason, new RegExp(`screens.signIn[\\s\\S]*no code for ${port}`))
    assert.equal(json.shots, undefined)
    assert.equal(await answers(port), false)
  })

  it('names a saved session that is not there', async () => {
    const { repo, shoot } = await signedInRepo()
    repo.sh('rm', ['owner.json'])
    const json = shoot('/admin as owner')
    assert.equal(json.ok, false)
    assert.match(json.reason, /owner\.json/)
  })

  it('lets a route say where it should end, and asks nothing of a signed-out role', async () => {
    const { shoot } = await signedInRepo({ signIn: 'node sign-in.cjs' })
    assert.equal(shoot('/old as owner ends at /admin,/admin as anonymous').ok, true)
    const json = shoot('/old as owner,/admin as anonymous ends at /admin')
    assert.equal(json.ok, false)
    assert.match(json.reason, /owner \/old landed on \/admin/)
    assert.match(json.reason, /anonymous \/admin landed on \/sign-in/)
  })
})

describe('shoot.mjs and its time limit', () => {
  const HANG = `node -e "require('fs').writeFileSync('.loop/hanging', String(process.pid)); setInterval(() => {}, 1000)"`
  const gone = (pid) => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }
  const soon = async (test) => {
    for (let i = 0; i < 100 && !(await test()); i++) await new Promise((r) => setTimeout(r, 100))
    return test()
  }

  it('stops itself, its server and what it started when it runs too long', async () => {
    const { repo, port, shoot } = await signedInRepo({ signIn: HANG, limitMinutes: 0.1 })
    const json = shoot('/admin as owner')
    assert.equal(json.ok, false)
    assert.match(json.reason, /longer than 0\.1 minutes/)
    const pid = Number(readFileSync(join(repo.root, '.loop/hanging'), 'utf8'))
    assert.ok(await soon(() => gone(pid)), 'the sign-in still runs')
    assert.ok(await soon(async () => !(await answers(port))), 'the server still runs')
  })

  it('stops its server when it is stopped itself, also under a lock its parent holds', async () => {
    const { repo, port } = await signedInRepo({ signIn: HANG })
    const child = spawn('node', [join(repo.root, 'scripts/loop/shoot.mjs'), '--routes', '/admin as owner'], {
      cwd: repo.root,
      env: { ...repo.env, LOOP_HEAVY_LOCK_PARENT: String(process.pid) },
    })
    children.push(child)
    assert.ok(await soon(() => existsSync(join(repo.root, '.loop/hanging'))), 'it never reached the sign-in')
    assert.equal(await answers(port), true)
    child.kill('SIGTERM')
    assert.ok(await soon(async () => !(await answers(port))), 'the server still runs')
  })
})

describe('run.mjs worktree ports', () => {
  it('gives each worktree its own free port, records it in .loop/port, and keeps it on reuse', async () => {
    const busy = await freePort()
    await dummyServer(busy)
    const origin = makeRepo()
    repos.push(origin)
    const repo = makeRepo({ config: { graph: false, worktree: { ports: [busy, busy + 2] } } })
    repos.push(repo)
    repo.git('remote', 'add', 'origin', origin.root)
    repo.git('fetch', '-q', 'origin')

    const first = repo.run('run.mjs', ['worktree', '--slug', 'one'])
    assert.equal(first.json?.ok, true, first.stdout + first.stderr)
    const second = repo.run('run.mjs', ['worktree', '--slug', 'two'])
    assert.equal(second.json?.ok, true, second.stdout + second.stderr)
    for (const made of [first.json, second.json]) {
      assert.ok(made.port > busy && made.port <= busy + 2, `port ${made.port} is in range and not the busy one`)
      assert.equal(readFileSync(join(made.path, '.loop/port'), 'utf8').trim(), String(made.port))
    }
    assert.notEqual(first.json.port, second.json.port)

    const again = repo.run('run.mjs', ['worktree', '--slug', 'one'])
    assert.equal(again.json?.port, first.json.port)
  })
})
