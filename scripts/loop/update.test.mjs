// Tests for taking in what other runs merged (ship.mjs update and merge).
//   node --test scripts/loop/update.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { mergeCosts, mergeLessons, mergeProposals } from './lib/merge-records.mjs'
import { makeRepo } from './lib/test-repo.mjs'

const dirs = []
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-update-')))
  dirs.push(dir)
  return dir
}
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const GH = `#!/bin/sh
case "$1 $2" in
  "--version ") echo gh;;
  "pr list") echo "[{\\"number\\":1,\\"url\\":\\"u\\",\\"headRefOid\\":\\"$(git ls-remote origin refs/heads/loop/s | cut -f1)\\"}]";;
  "pr merge") echo merged >> "$(dirname "$0")/merges";;
  "pr view") echo '{"mergeCommit":{"oid":"m"},"url":"u","state":"MERGED"}';;
esac
`
/** A run's branch, and `other(files)`, which merges another change into main. */
function setup(files = {}) {
  const bin = temp()
  writeFileSync(join(bin, 'gh'), GH)
  chmodSync(join(bin, 'gh'), 0o755)
  const origin = temp()
  spawnSync('git', ['init', '-q', '--bare', origin])
  const repo = makeRepo({
    config: { baseBranch: 'main', protectedBranches: [], commitStyle: 'plain', migrations: '^drizzle/.*\\.sql$', approve: { mode: 'merge' } },
    files,
    env: { PATH: `${bin}:${process.env.PATH}` },
  })
  dirs.push(repo.root)
  repo.git('remote', 'add', 'origin', origin)
  repo.git('push', '-q', 'origin', 'main')
  repo.git('checkout', '-q', '-b', 'loop/s')
  const change = (changes, message) => {
    for (const [path, text] of Object.entries(changes)) repo.write(path, text)
    return repo.commit(message)
  }
  const other = (changes) => {
    repo.git('checkout', '-q', 'main')
    change(changes, 'another run')
    repo.git('push', '-q', 'origin', 'main')
    repo.git('checkout', '-q', 'loop/s')
  }
  const ship = (command) => repo.run('ship.mjs', [command, '--slug', 's']).json
  const push = () => repo.git('push', '-q', 'origin', 'loop/s')
  const read = (path) => readFileSync(join(repo.root, path), 'utf8')
  const merges = () => spawnSync('cat', [join(bin, 'merges')], { encoding: 'utf8' }).stdout.trim()
  return { repo, change, other, push, ship, read, merges }
}

describe('ship.mjs update', () => {
  it('does nothing when the base branch has not moved', () => {
    const t = setup()
    t.change({ 'a.txt': 'a' }, 'mine')
    const head = t.repo.git('rev-parse', 'HEAD')
    assert.equal(t.ship('update').updated, false)
    assert.equal(t.repo.git('rev-parse', 'HEAD'), head)
  })
  it('merges in what another run added and leaves the worktree clean', () => {
    const t = setup()
    t.change({ 'a.txt': 'a' }, 'mine')
    t.other({ 'b.txt': 'b' })
    assert.equal(t.ship('update').updated, true)
    assert.equal(t.read('b.txt'), 'b')
    assert.equal(t.repo.git('status', '--porcelain'), '')
    assert.equal(t.repo.git('log', '-1', '--format=%s'), 'Merge main into loop/s')
  })
  it('names the files that conflict and puts the branch back as it was', () => {
    const t = setup({ 'x.ts': 'start\n' })
    t.change({ 'x.ts': 'mine\n' }, 'mine')
    t.other({ 'x.ts': 'theirs\n' })
    const head = t.repo.git('rev-parse', 'HEAD')
    const r = t.ship('update')
    assert.equal(r.stage, 'conflict')
    assert.deepEqual(r.conflicts, ['x.ts'])
    assert.equal(t.repo.git('rev-parse', 'HEAD'), head)
    assert.equal(t.repo.git('status', '--porcelain'), '')
    assert.equal(t.read('x.ts'), 'mine\n')
  })
  it('starts over from a merge someone left half done', () => {
    const t = setup({ 'x.ts': 'start\n' })
    t.change({ 'x.ts': 'mine\n' }, 'mine')
    t.other({ 'x.ts': 'theirs\n' })
    t.repo.sh('git', ['fetch', '-q', 'origin'])
    t.repo.sh('git', ['merge', 'origin/main'])
    assert.equal(t.ship('update').stage, 'conflict')
    assert.equal(t.repo.git('status', '--porcelain'), '')
  })
  it("joins the loop's own records without a person", () => {
    const costs = (...runs) => JSON.stringify({ runs: runs.map((run, i) => ({ run, at: `2026-01-0${i + 1}` })) }, null, 2)
    const t = setup({ 'docs/build-loop/costs.json': costs('one'), 'docs/build-loop/lessons.md': '- first\n' })
    t.change({ 'docs/build-loop/costs.json': costs('one', 'mine'), 'docs/build-loop/lessons.md': '- first\n- mine\n' }, 'mine')
    t.other({ 'docs/build-loop/costs.json': costs('one', 'theirs'), 'docs/build-loop/lessons.md': '- first\n- theirs\n' })
    assert.equal(t.ship('update').updated, true)
    assert.deepEqual(JSON.parse(t.read('docs/build-loop/costs.json')).runs.map((r) => r.run).sort(), ['mine', 'one', 'theirs'])
    assert.equal(t.read('docs/build-loop/lessons.md'), '- first\n- theirs\n- mine\n')
    assert.equal(t.repo.git('status', '--porcelain'), '')
  })
  it('refuses two migrations with one number, which git merges without a word', () => {
    const t = setup({ 'drizzle/0001_start.sql': 'x' })
    t.change({ 'drizzle/0002_mine.sql': 'x' }, 'mine')
    t.other({ 'drizzle/0002_theirs.sql': 'y' })
    const r = t.ship('update')
    assert.equal(r.stage, 'migrations')
    assert.match(r.reason, /0002_mine\.sql and drizzle\/0002_theirs\.sql/)
    t.repo.git('mv', 'drizzle/0002_mine.sql', 'drizzle/0003_mine.sql')
    t.repo.commit('renumber')
    assert.equal(t.ship('update').ok, true)
  })
})

describe('ship.mjs merge beside other runs', () => {
  it('merges a branch that holds the newest base branch', () => {
    const t = setup()
    t.change({ 'a.txt': 'a' }, 'mine')
    t.push()
    assert.equal(t.ship('merge').ok, true)
    assert.equal(t.merges(), 'merged')
  })
  it('refuses one that was never checked with what merged since, until it takes that in', () => {
    const t = setup()
    t.change({ 'a.txt': 'a' }, 'mine')
    t.push()
    t.other({ 'b.txt': 'b' })
    const r = t.ship('merge')
    assert.equal(r.ok, false)
    assert.equal(r.behind, true)
    assert.equal(t.merges(), '')
    t.ship('update')
    assert.equal(t.ship('merge').ok, false, 'taken in here, but not pushed: GitHub would merge the old commit')
    assert.equal(t.merges(), '')
    assert.equal(t.ship('update').updated, true, 'asked again, it still says there is something to check and push')
    t.push()
    assert.equal(t.ship('update').updated, false)
    assert.equal(t.ship('merge').ok, true)
  })
})

describe("joining the loop's records", () => {
  const p = (id, more = {}) => ({ id, run: 'r', slug: 's', date: 'd', status: 'open', kind: 'setting', target: 't', problem: `problem ${id}`, evidence: 'e', check: 'c', ...more })
  const file = (...proposals) => JSON.stringify({ note: 'n', proposals })
  it('gives proposals that took the same id new ones, and keeps what they repeat', () => {
    const out = JSON.parse(mergeProposals(file(p('p1')), file(p('p1'), p('p2', { problem: 'mine' }), p('p3', { repeats: 'p2' })), file(p('p1'), p('p2', { problem: 'theirs' })))).proposals
    assert.deepEqual(out.map((x) => x.id), ['p1', 'p2', 'p3', 'p4'])
    assert.equal(out[2].problem, 'mine')
    assert.equal(out[3].repeats, 'p3')
  })
  it('keeps a proposal closed that either side closed', () => {
    const closed = p('p1', { status: 'closed', closedBy: 'x' })
    for (const [ours, theirs] of [[file(closed), file(p('p1'))], [file(p('p1')), file(closed)]])
      assert.equal(JSON.parse(mergeProposals(file(p('p1')), ours, theirs)).proposals[0].status, 'closed')
  })
  it('keeps one entry per run and a lesson marked done', () => {
    const runs = (...r) => JSON.stringify({ runs: r.map((run) => ({ run, at: run })) })
    assert.deepEqual(JSON.parse(mergeCosts('', runs('a', 'b'), runs('a', 'c'))).runs.map((r) => r.run), ['a', 'b', 'c'])
    assert.equal(mergeLessons('- one\n', '- [done] one\n', '- one\n- two\n'), '- [done] one\n- two\n')
  })
})
