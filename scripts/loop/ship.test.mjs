// Tests for scripts/loop/ship.mjs pr on a throwaway repository, with a bare
// repository as origin and a stand-in for the gh CLI on the PATH.
//   node --test scripts/loop/ship.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

// The stand-in gh: --version, pr list (empty until pr create) and pr create.
// FAKE_GH_FAIL=list makes pr list fail as gh does when signed out.
const FAKE_GH = `#!/usr/bin/env node
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const store = join(__dirname, 'prs.json')
const prs = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : []
if (args[0] === '--version') { console.log('gh version 0.0.0 (stand-in)'); process.exit(0) }
if (args[0] === 'pr' && args[1] === 'list') {
  if (process.env.FAKE_GH_FAIL === 'list') { console.error('gh: To get started with GitHub CLI, please run: gh auth login'); process.exit(4) }
  console.log(JSON.stringify(prs)); process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  prs.push({ number: prs.length + 1, url: 'https://example.com/pull/' + (prs.length + 1), headRefOid: 'abc' })
  writeFileSync(store, JSON.stringify(prs)); console.log(prs.at(-1).url); process.exit(0)
}
console.error('stand-in gh: unknown command ' + args.join(' ')); process.exit(1)
`

const dirs = []
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-ship-')))
  dirs.push(dir)
  return dir
}
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

function setup({ ghFail } = {}) {
  const bin = temp()
  writeFileSync(join(bin, 'gh'), FAKE_GH)
  chmodSync(join(bin, 'gh'), 0o755)
  const origin = temp()
  spawnSync('git', ['init', '-q', '--bare', origin])
  const repo = makeRepo({
    config: { baseBranch: 'main', branchPrefix: 'loop/', protectedBranches: [] },
    env: { PATH: `${bin}:${process.env.PATH}`, ...(ghFail ? { FAKE_GH_FAIL: ghFail } : {}) },
  })
  dirs.push(repo.root)
  repo.git('remote', 'add', 'origin', origin)
  repo.git('push', '-q', 'origin', 'main')
  repo.git('checkout', '-q', '-b', 'loop/s')
  return { repo, origin }
}

describe('ship.mjs pr', () => {
  it('pushes and opens a pull request after run.mjs state, which leaves the worktree clean', () => {
    const { repo } = setup()
    const state = repo.run('run.mjs', ['state', '--slug', 's', '--json', '{"tasks":{"a":{"status":"done"}}}'])
    assert.equal(state.json?.ok, true, state.stdout + state.stderr)
    const pr = repo.run('ship.mjs', ['pr', '--slug', 's', '--title', 'feat: a thing'])
    assert.equal(pr.json?.ok, true, pr.stdout + pr.stderr)
    assert.equal(pr.json.number, 1)
    assert.equal(pr.json.pushed, true)
  })

  it('returns ok false with a reason when the worktree has uncommitted changes', () => {
    const { repo } = setup()
    repo.write('notes.txt', 'not committed')
    const pr = repo.run('ship.mjs', ['pr', '--slug', 's'])
    assert.equal(pr.json?.ok, false, pr.stdout + pr.stderr)
    assert.equal(pr.json.stage, 'dirty')
    assert.match(pr.json.reason, /uncommitted/)
    assert.match(pr.json.reason, /notes\.txt/)
  })

  it('returns ok false with a reason when the push is refused', () => {
    const { repo, origin } = setup()
    writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho "pushes are closed" >&2\nexit 1\n')
    chmodSync(join(origin, 'hooks', 'pre-receive'), 0o755)
    const pr = repo.run('ship.mjs', ['pr', '--slug', 's'])
    assert.equal(pr.json?.ok, false, pr.stdout + pr.stderr)
    assert.equal(pr.json.stage, 'push')
    assert.match(pr.json.reason, /pushes are closed/)
  })

  it('returns ok false with a reason, not a stack trace, when gh fails after the push', () => {
    const { repo } = setup({ ghFail: 'list' })
    const pr = repo.run('ship.mjs', ['pr', '--slug', 's'])
    assert.equal(pr.json?.ok, false, pr.stdout + pr.stderr)
    assert.equal(pr.json.stage, 'pull-request')
    assert.equal(pr.json.pushed, true)
    assert.match(pr.json.reason, /gh auth login/)
  })
})
