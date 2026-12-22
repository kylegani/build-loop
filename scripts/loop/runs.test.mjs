// Tests for several runs working at once: who may start, stop and write where.
//   node --test scripts/loop/runs.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { removeAll, setup } from './lib/test-runs.mjs'

after(removeAll)

describe('several runs at once', () => {
  it('starts runs side by side, up to agents.maxRuns, and frees the place of one that finishes', () => {
    const t = setup({ maxRuns: 2 })
    assert.equal(t.start('a').json?.ok, true)
    assert.equal(t.start('b').json?.ok, true)
    const third = t.start('c').json
    assert.equal(third.ok, false)
    assert.match(third.reason, /a, b/)
    t.script('a', 'run.mjs', ['finish', '--slug', 'a', '--run', 'a'])
    assert.equal(t.start('c').json?.ok, true)
  })

  it('leaves a clean worktree when a run finishes, so the same slug can go on', () => {
    const t = setup()
    t.start('a')
    t.r.write('.claude/worktrees/loop-a/docs/build-loop/costs.json', '{"runs":[]}')
    t.script('a', 'run.mjs', ['finish', '--slug', 'a', '--run', 'a'])
    assert.equal(t.r.sh('git', ['status', '--porcelain'], { cwd: t.tree('a') }).stdout, '')
  })

  it('gives its share back while it only runs checks', () => {
    const t = setup()
    t.start('a')
    const wants = () => JSON.parse(readFileSync(t.file('active/a.json'), 'utf8')).want
    t.script('a', 'run.mjs', ['slots', '--slug', 'a', '--want', '4'])
    assert.equal(wants(), 4)
    t.script('a', 'checks.mjs', ['--base', 'main'])
    assert.equal(wants(), 1)
  })

  it('refuses the same slug from another session, and a second run in one session', () => {
    const t = setup()
    t.start('a')
    assert.match(t.start('a', [], 'someone-else').json.reason, /another session/)
    assert.match(t.start('b', [], 'session-a').json.reason, /already runs a/)
    assert.equal(t.start('a').json.ok, true, 'its own session may start it again')
  })

  it('takes over at once from a run whose session has ended', () => {
    const t = setup()
    t.start('a')
    const path = t.file('active/a.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), pid: 2 ** 22 + 1 }))
    assert.equal(t.start('a', [], 'after-restart').json.ok, true)
  })

  it('stops one run and leaves the other working', () => {
    const t = setup()
    t.start('a')
    t.start('b')
    assert.equal(t.script('a', 'run.mjs', ['stop']).json.ok, false, 'two runs: it must be told which')
    t.script('a', 'run.mjs', ['stop', '--slug', 'a'])
    assert.equal(t.guard('a', 'one').status, 2)
    assert.equal(t.guard('b', 'two').status, 0)
    t.start('c')
    assert.equal(t.guard('a', 'one').status, 2, 'a run that starts does not clear it')
    t.script('a', 'run.mjs', ['stop', '--all'])
    assert.equal(t.guard('b', 'two').status, 2)
  })

  it("holds each run's agents to that run's worktree, even when they work from another folder", () => {
    const t = setup()
    t.start('a')
    t.start('b')
    const write = (slug, target) =>
      t.guard(slug, `w-${slug}`, { tool: 'Write', tool_input: { file_path: join(t.tree(target), 'src/x.ts') }, cwd: t.r.root }).status
    assert.equal(write('a', 'a'), 0)
    assert.equal(write('b', 'b'), 0)
    assert.equal(write('a', 'b'), 2)
    assert.equal(write('b', 'a'), 2)
  })

  it("never lets an agent write the shared plan's files", () => {
    const t = setup()
    t.start('a')
    for (const path of ['usage.json', 'pool.json', 'active/a.json', 'agents/x.json', 'stops/a', 'merge.lock'])
      assert.equal(t.guard('a', 'w', { tool: 'Write', tool_input: { file_path: t.file(path) } }).status, 2, path)
  })

  it('writes the prepared reading of two runs to different files', () => {
    const t = setup()
    const at = (slug) => t.script(slug, 'context.mjs', ['--task', 'schema', '--areas', 'none', '--files', 'x.ts']).json.path
    assert.notEqual(at('a'), at('b'))
  })

  it('loses no request when many ask at once', async () => {
    const t = setup({ maxRuns: 4 })
    for (const s of ['a', 'b', 'c', 'd']) t.start(s)
    const ask = (slug) =>
      new Promise((done) => {
        const child = spawn('node', [join(t.tree(slug), 'scripts/loop/run.mjs'), 'slots', '--slug', slug, '--want', '3'], { cwd: t.tree(slug), env: t.r.env })
        let text = ''
        child.stdout.on('data', (d) => (text += d))
        child.on('close', () => done(JSON.parse(text)))
      })
    const answers = await Promise.all(['a', 'b', 'c', 'd', 'a', 'b', 'c', 'd'].map(ask))
    assert.ok(answers.every((a) => a.ok && a.slots >= 1), JSON.stringify(answers))
    for (const s of ['a', 'b', 'c', 'd']) assert.equal(JSON.parse(readFileSync(t.file(`active/${s}.json`), 'utf8')).want, 3)
    assert.equal(existsSync(t.file('plan.lock')), false)
  })
})
