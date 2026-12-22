// Tests for the machine's heavy lock and the process check behind it.
//   node --test scripts/loop/heavy-lock.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it, mock } from 'node:test'
import { CLEARING_STALE_MS, claimLock, releaseLock } from './lib/heavy-lock.mjs'
import { alive } from './lib/loop-config.mjs'

const HEAVY_LOCK_MODULE = new URL('./lib/heavy-lock.mjs', import.meta.url).href
const dirs = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function lockFile() {
  const dir = mkdtempSync(join(tmpdir(), 'heavy-lock-'))
  dirs.push(dir)
  return join(dir, 'heavy.lock')
}

const entry = (pid, what = `run ${pid}`) => ({ what, pid, since: '2026-12-21T09:00:00.000Z' })
const write = (file, holder) => writeFileSync(file, JSON.stringify(holder))
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid

describe('alive', () => {
  const killThrows = (code) =>
    mock.method(process, 'kill', () => {
      throw Object.assign(new Error(code), { code })
    })

  it('counts a process this one may not signal as alive (EPERM, as in the macOS sandbox)', (t) => {
    t.after(() => mock.restoreAll())
    killThrows('EPERM')
    assert.equal(alive(4242), true)
  })

  it('counts a process that does not exist as dead (ESRCH)', (t) => {
    t.after(() => mock.restoreAll())
    killThrows('ESRCH')
    assert.equal(alive(4242), false)
  })

  it('counts a process it can signal as alive, and no pid as dead', () => {
    assert.equal(alive(process.pid), true)
    assert.equal(alive(null), false)
    assert.equal(alive(0), false)
  })
})

describe('claimLock', () => {
  it('takes a free lock and writes who holds it', () => {
    const file = lockFile()
    assert.equal(claimLock(file, entry(101)), null)
    assert.deepEqual(read(file), entry(101))
  })

  it("never takes a live holder's lock, even one created just before its own create", () => {
    const file = lockFile()
    // The other taker created the lock after this one last looked: with a
    // check and then a write, both would hold it.
    write(file, entry(202))
    assert.deepEqual(claimLock(file, entry(101), { isAlive: () => true }), entry(202))
    assert.deepEqual(read(file), entry(202))
  })

  it("takes over a dead holder's lock", () => {
    const file = lockFile()
    write(file, entry(202))
    assert.equal(claimLock(file, entry(101), { isAlive: (pid) => pid !== 202 }), null)
    assert.deepEqual(read(file), entry(101))
  })

  for (const [name, text] of [
    ['an empty file', ''],
    ['text that is not JSON', 'not json'],
    ['JSON with no pid', '{"what":"x"}'],
    ['JSON with a pid that is not a number', '{"pid":"12"}'],
  ]) {
    it(`takes over a lock that holds ${name}`, () => {
      const file = lockFile()
      writeFileSync(file, text)
      assert.equal(claimLock(file, entry(101), { isAlive: () => true }), null)
      assert.deepEqual(read(file), entry(101))
    })
  }

  it("leaves another taker's lock alone when it took over the dead holder's first", () => {
    const file = lockFile()
    write(file, entry(202))
    // While this taker decides 202 is dead, another taker clears 202's lock
    // and takes it.
    const isAlive = (pid) => {
      if (pid === 202) write(file, entry(303))
      return pid === 303
    }
    assert.deepEqual(claimLock(file, entry(101), { isAlive }), entry(303))
    assert.deepEqual(read(file), entry(303))
  })

  it("leaves a dead holder's lock to the taker that is clearing it", () => {
    const file = lockFile()
    write(file, entry(202))
    write(`${file}.clearing`, { pid: 303 })
    assert.deepEqual(claimLock(file, entry(101), { isAlive: (pid) => pid !== 202 }), entry(202))
    assert.deepEqual(read(file), entry(202))
  })

  it('removes a clearing guard left over by a taker that crashed, then takes over', () => {
    const file = lockFile()
    write(file, entry(202))
    write(`${file}.clearing`, { pid: 303 })
    const old = (Date.now() - CLEARING_STALE_MS - 1000) / 1000
    utimesSync(`${file}.clearing`, old, old)
    assert.equal(claimLock(file, entry(101), { isAlive: (pid) => pid !== 202 }), null)
    assert.deepEqual(read(file), entry(101))
    assert.equal(existsSync(`${file}.clearing`), false)
  })

  it('answers null without writing again when this process already holds it', () => {
    const file = lockFile()
    write(file, { ...entry(101), since: 'earlier' })
    assert.equal(claimLock(file, entry(101)), null)
    assert.equal(read(file).since, 'earlier')
  })

  it('leaves no file of its own beside the lock', () => {
    const file = lockFile()
    write(file, entry(202))
    claimLock(file, entry(101), { isAlive: () => false })
    claimLock(file, entry(404), { isAlive: () => true })
    assert.deepEqual(readdirSync(join(file, '..')), ['heavy.lock'])
  })
})

describe('takers racing in separate processes', () => {
  // Each child waits for the same moment, makes one claim, says whether it
  // took the lock, and stays alive until every child has tried.
  function race(file, takers) {
    const start = Date.now() + 1500
    const script = `
      import { claimLock } from ${JSON.stringify(HEAVY_LOCK_MODULE)}
      while (Date.now() < ${start}) {}
      const holder = claimLock(${JSON.stringify(file)}, { what: 'racer', pid: process.pid, since: 'now' })
      console.log(holder ? 'held' : 'took')
      setTimeout(() => {}, ${start + 1500} - Date.now())
    `
    return Promise.all(
      Array.from({ length: takers }, () => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script])
        let out = ''
        child.stdout.on('data', (chunk) => (out += chunk))
        child.stderr.on('data', (chunk) => (out += chunk))
        return new Promise((done) => child.on('close', () => done(out.trim())))
      }),
    )
  }

  it('lets exactly one of several takers hold a free lock', async () => {
    const file = lockFile()
    const answers = await race(file, 8)
    assert.equal(answers.filter((a) => a === 'took').length, 1, answers.join(', '))
    assert.equal(answers.filter((a) => a === 'held').length, 7, answers.join(', '))
  })

  it("lets exactly one of several takers take over a dead holder's lock", async () => {
    const file = lockFile()
    write(file, entry(deadPid()))
    const answers = await race(file, 8)
    assert.equal(answers.filter((a) => a === 'took').length, 1, answers.join(', '))
    assert.equal(answers.filter((a) => a === 'held').length, 7, answers.join(', '))
  })
})

describe('releaseLock', () => {
  it('leaves the lock when another process holds it', () => {
    const file = lockFile()
    write(file, entry(202))
    releaseLock(file, 101)
    assert.deepEqual(read(file), entry(202))
  })

  it('removes the lock when this process holds it', () => {
    const file = lockFile()
    write(file, entry(101))
    releaseLock(file, 101)
    assert.equal(existsSync(file), false)
  })

  it('does nothing when there is no lock', () => {
    const file = lockFile()
    assert.doesNotThrow(() => releaseLock(file, 101))
  })
})
