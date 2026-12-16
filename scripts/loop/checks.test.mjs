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
