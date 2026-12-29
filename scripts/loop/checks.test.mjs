// Tests for scripts/loop/checks.mjs on a throwaway repository.
//   node --test scripts/loop/checks.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

// A check that fails on purpose, so its output (where it ran, and its port) comes back.
const WHERE = `node -e "console.log('cwd=' + process.cwd() + ' env=' + process.env.LOOP_PORT + ' arg={port}'); process.exit(1)"`
const repo = makeRepo({ config: { checks: [{ name: 'where', command: WHERE }] } })
after(() => repo.remove())

const ranIn = (result) => {
  assert.equal(result.json?.ok, false, result.stdout + result.stderr)
  return result.json.failures[0].output.trim()
}

describe('checks.mjs', () => {
  it("runs every check at the worktree's root, even when started from a folder inside it", () => {
    mkdirSync(join(repo.root, 'app'), { recursive: true })
    const result = repo.run('checks.mjs', ['--base', 'main'], { cwd: join(repo.root, 'app') })
    assert.match(ranIn(result), new RegExp(`^cwd=${repo.root} `))
  })

  it("runs in the worktree it was started from, with that worktree's port, when the script is another checkout's copy", () => {
    const worktree = join(repo.root, '.claude', 'worktrees', 'loop-w')
    repo.git('worktree', 'add', '-q', '-b', 'loop/w', worktree)
    repo.sh('node', ['-e', "require('fs').mkdirSync('.loop', { recursive: true }); require('fs').writeFileSync('.loop/port', '5555')"], { cwd: worktree })
    const result = repo.run('checks.mjs', ['--base', 'main'], { cwd: worktree })
    assert.equal(ranIn(result), `cwd=${worktree} env=5555 arg=5555`)
  })
})

describe('checks marked outsideSandbox', () => {
  const says = (text, code) => `node -e "console.log('${text}'); process.exit(${code})"`
  const checksRepo = (build) => makeRepo({ config: { checks: [{ name: 'lint', command: says('fine', 0) }, build] } })
  const run = (build, ...flags) => {
    const r = checksRepo(build)
    after(() => r.remove())
    const result = r.run('checks.mjs', ['--base', 'main', ...flags])
    assert.ok(result.json, result.stdout + result.stderr)
    return result.json
  }

  it('are left to a second call, which runs them alone', () => {
    const build = { name: 'build', command: says('built', 0), outsideSandbox: true }
    const first = run(build)
    assert.deepEqual([first.ok, first.passed, first.leftForOutside], [true, ['lint'], ['build']])
    const second = run(build, '--outside-sandbox')
    assert.deepEqual([second.ok, second.passed, second.leftForOutside], [true, ['build'], undefined])
  })

  it('run when --only names them, so an answer never says ok about a check nobody ran', () => {
    const json = run({ name: 'build', command: says('broken', 1), outsideSandbox: true }, '--only', 'build')
    assert.deepEqual(json.failures.map((f) => f.check), ['build'])
  })

  it('say they could not run here when the sandbox refused them, and that is not a failure of the code', () => {
    const json = run({ name: 'build', command: says('Error: EPERM: operation not permitted, unlink x', 1), outsideSandbox: true }, '--outside-sandbox')
    assert.equal(json.ok, false)
    assert.deepEqual(json.failures, [])
    assert.deepEqual(json.couldNotRun.map((c) => c.check), ['build'])
    assert.match(json.couldNotRun[0].output, /EPERM/)
  })

  it('leave a project with none of them as it was', () => {
    const json = run({ name: 'build', command: says('EPERM', 1) })
    assert.deepEqual(json.failures.map((f) => f.check), ['build'])
    assert.equal('couldNotRun' in json || 'leftForOutside' in json, false)
  })
})
