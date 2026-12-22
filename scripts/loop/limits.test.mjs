// Tests for what the loop does near a usage limit, and the status line it
// reads usage from.
//   node --test scripts/loop/limits.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { believed } from './lib/runs.mjs'
import { limits, removeAll, setup } from './lib/test-runs.mjs'

after(removeAll)

describe('near a usage limit', () => {
  it('refuses to start a run once usage is nearly out, and says when it may', () => {
    const t = setup()
    t.use(96)
    const r = t.start('a').json
    assert.equal(r.ok, false)
    assert.match(r.reason, /96% of the 5-hour limit/)
    assert.ok(Date.parse(r.resumeAt) > Date.now())
  })

  it('answers a share with room, and none when usage is nearly out', () => {
    const t = setup()
    t.start('a')
    t.use(20)
    assert.ok(t.script('a', 'run.mjs', ['slots', '--slug', 'a', '--want', '3']).json.slots >= 2)
    t.use(96)
    const r = t.script('a', 'run.mjs', ['slots', '--slug', 'a', '--want', '3']).json
    assert.equal(r.slots, 0)
    assert.ok(r.resumeAt)
  })

  it('keeps a run to maxParallel agents without a reading', () => {
    const t = setup()
    t.start('a')
    assert.equal(t.script('a', 'run.mjs', ['slots', '--slug', 'a', '--want', '5']).json.slots, 2)
  })

  it('winds down the newest agent beyond the share, lets it save, and leaves the oldest working', () => {
    const t = setup()
    t.start('a')
    t.use(30)
    assert.equal(t.guard('a', 'old').status, 0)
    assert.equal(t.guard('a', 'new').status, 0)
    t.use(91)
    const told = t.guard('a', 'new')
    assert.equal(told.status, 2)
    assert.match(told.stderr, /Wind down/)
    assert.equal(t.guard('a', 'old').status, 0)
    assert.match(told.stderr, /woundDown/)
    // The settings wire the guard too, without a role, so each call runs it twice.
    for (let i = 0; i < 8; i++) {
      assert.equal(t.guard('a', 'new').status, 0, `call ${i + 1} to save its work`)
      assert.equal(t.guard('a', 'new', { role: null, agent_type: 'loop-builder' }).status, 0)
    }
    assert.equal(t.guard('a', 'new').status, 2)
    assert.equal(t.guard('a', 'old').status, 0)
  })

  it('does not count an agent that has ended', () => {
    const t = setup()
    t.start('a')
    t.guard('a', 'first')
    t.guard('a', 'second')
    t.guard('a', 'first', { hook_event_name: 'Stop' })
    t.use(91)
    assert.equal(t.guard('a', 'second').status, 0)
  })

  it('winds down every agent when usage is nearly out, except those that save the work', () => {
    const t = setup()
    t.start('a')
    t.use(96)
    assert.equal(t.guard('a', 'b1').status, 2)
    for (const role of ['loop-integrator', 'loop-runner', 'loop-approver']) assert.equal(t.guard('a', role, { role }).status, 0, role)
  })

  it('refuses new agents in the main session only past the stop, and never its other work', () => {
    const t = setup()
    const lead = (tool) => t.guard('a', undefined, { role: null, tool }).status
    t.use(91)
    assert.equal(lead('Agent'), 0)
    t.use(96)
    assert.equal(lead('Agent'), 2)
    assert.equal(lead('Workflow'), 2)
    assert.equal(lead('Bash'), 0)
    const off = setup({ holdLead: false })
    off.use(96)
    assert.equal(off.guard('a', undefined, { role: null, tool: 'Agent' }).status, 0)
    assert.equal(off.guard('a', 'asked-for', { role: null, cwd: off.r.root, session: 'lead' }).status, 0, 'and the agent they asked for may work')
  })

  it('counts agents started by hand against the total, and says how many more fit', () => {
    const t = setup()
    t.use(20)
    const room = () => t.script('a', 'run.mjs', ['agents']).json
    assert.equal(room().room, 4)
    t.guard('a', 'mine', { role: null, cwd: t.r.root, session: 'other' })
    assert.equal(room().outsideRuns, 1)
    assert.equal(room().room, 3)
  })

  it('still enforces its other rules when the shared files are damaged', () => {
    const t = setup()
    t.start('a')
    mkdirSync(t.file('agents'), { recursive: true })
    for (const f of ['usage.json', 'pool.json', 'agents/x.json', 'active/a.json']) writeFileSync(t.file(f), '{broken')
    assert.equal(t.guard('a', 'x').status, 0)
    assert.equal(t.guard('a', 'x', { tool_input: { command: 'git push' } }).status, 2)
  })
})

describe('the usage status line', () => {
  const line = (t, input) => t.r.sh('node', [join(t.r.root, 'scripts/loop/usage-line.mjs')], { input })
  it('saves the reading and shows it', () => {
    const t = setup()
    const out = line(t, JSON.stringify({ rate_limits: limits(34.4, 12, { now: Date.now() }) }))
    assert.match(out.stdout, /^5-hour 34% \(resets \d\d:\d\d\) · week 12%$/)
    assert.equal(believed(JSON.parse(readFileSync(t.file('usage.json'), 'utf8'))).five_hour.used, 34.4)
  })
  it('says so when the 5-hour figure is missing', () => {
    const t = setup()
    const out = line(t, JSON.stringify({ rate_limits: limits(null, 26) }))
    assert.equal(out.stdout, '5-hour not reported · week 26%')
  })
  it('always prints one line and exits 0, whatever it is given', () => {
    const t = setup()
    for (const input of ['', 'not json', '{}', '{"rate_limits":null}', '{"rate_limits":{"five_hour":{}}}']) {
      const out = line(t, input)
      assert.equal(out.status, 0)
      assert.ok(out.stdout.length > 0 && !out.stdout.includes('\n'), input)
    }
  })
})
