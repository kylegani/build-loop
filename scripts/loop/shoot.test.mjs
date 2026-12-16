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
