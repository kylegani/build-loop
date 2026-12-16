// Tests for scripts/loop/run.mjs on a throwaway repository.
//   node --test scripts/loop/run.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const repos = []
const repo = (options) => {
  const r = makeRepo(options)
  repos.push(r)
  return r
}
after(() => repos.forEach((r) => r.remove()))

describe('run.mjs state', () => {
  it('writes state.json and commits it, so the worktree is clean afterwards', () => {
    const r = repo()
    const payload = JSON.stringify({ tasks: { a: { status: 'done' } } })
    r.write('.loop/state-1.json', payload)
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json-file', '.loop/state-1.json', '--sha256', sha256(payload)])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.equal(result.json.committed, true)
    assert.equal(r.git('status', '--porcelain'), '')
    const state = JSON.parse(readFileSync(join(r.root, 'docs/build-loop/runs/s/state.json'), 'utf8'))
    assert.equal(state.tasks.a.status, 'done')
    assert.match(r.git('log', '-1', '--format=%s'), /state/)
    assert.equal(existsSync(join(r.root, '.loop/state-1.json')), false)
  })

  it('returns what the run has read so far, so the loop needs no separate usage call', () => {
    const r = repo()
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json', '{"tasks":{"a":{"status":"done"}}}'])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.equal(typeof result.json.context, 'number')
  })

  it('commits only state.json, leaving other changes alone', () => {
    const r = repo()
    r.write('notes.txt', 'work in progress')
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json', '{"tasks":{"b":{"status":"partial"}}}'])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.equal(r.git('status', '--porcelain'), '?? notes.txt')
    assert.equal(r.git('show', '--name-only', '--format=', 'HEAD'), 'docs/build-loop/runs/s/state.json')
  })

  it('refuses a payload whose sha256 differs, and writes nothing', () => {
    const r = repo()
    const payload = JSON.stringify({ tasks: { a: { status: 'done' } } })
    r.write('.loop/state-2.json', payload.replace('done', 'partial'))
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json-file', '.loop/state-2.json', '--sha256', sha256(payload)])
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /sha256/)
    assert.equal(existsSync(join(r.root, 'docs/build-loop/runs/s/state.json')), false)
    assert.equal(r.git('status', '--porcelain'), '')
  })

  it('accepts a payload that only gained a trailing newline on the way', () => {
    const r = repo()
    const payload = JSON.stringify({ tasks: { a: { status: 'done' } } })
    r.write('.loop/state-3.json', `${payload}\n`)
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json-file', '.loop/state-3.json', '--sha256', sha256(payload)])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
  })
})

describe('run.mjs state, gate records', () => {
  it("keeps each gate's last verdict and commit, merged gate by gate", () => {
    const r = repo()
    const first = { gates: { access: { sha: 'abc1234', pass: false, findings: ['[major] a.ts:1: open'] }, words: { sha: 'abc1234', pass: true, findings: [] } } }
    r.run('run.mjs', ['state', '--slug', 's', '--json', JSON.stringify(first)])
    const result = r.run('run.mjs', ['state', '--slug', 's', '--json', JSON.stringify({ gates: { access: { sha: 'def5678', pass: true, findings: [] } } })])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    const state = JSON.parse(readFileSync(join(r.root, 'docs/build-loop/runs/s/state.json'), 'utf8'))
    assert.equal(state.gates.access.sha, 'def5678')
    assert.equal(state.gates.words.sha, 'abc1234')
  })
})

describe('run.mjs save', () => {
  it('refuses a payload whose sha256 differs', () => {
    const r = repo()
    const payload = JSON.stringify({ text: '# Report\n\nAll good.' })
    r.write('.loop/report.json', payload.replace('good', 'bad'))
    const result = r.run('run.mjs', ['save', '--slug', 's', '--name', 'report.md', '--json-file', '.loop/report.json', '--sha256', sha256(payload), '--commit'])
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /sha256/)
    assert.equal(existsSync(join(r.root, 'docs/build-loop/runs/s/report.md')), false)
  })

  it('saves and commits a payload whose sha256 matches', () => {
    const r = repo()
    const payload = JSON.stringify({ text: '# Report\n\nAll good.' })
    r.write('.loop/report.json', payload)
    const result = r.run('run.mjs', ['save', '--slug', 's', '--name', 'report.md', '--json-file', '.loop/report.json', '--sha256', sha256(payload), '--commit'])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.equal(result.json.committed, true)
    assert.equal(r.git('status', '--porcelain'), '')
  })
})
