// Tests for how usage sets the number of agents (lib/runs.mjs), with no files.
//   node --test scripts/loop/plan.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { loopConfig } from './lib/loop-config.mjs'
import { mergeUsage, nextPool, risePerMinute, shares, usageLevel } from './lib/runs.mjs'

const MIN = 60_000
const NOW = Date.parse('2026-01-05T10:00:00Z')
const settings = {
  ...loopConfig().agents,
  maxRuns: 3, maxPerRun: 5, maxTotal: 8, unknownTotal: 4, changeMinutes: 5, freshMinutes: 10,
  fiveHour: { slow: 80, drain: 90, stop: 95 },
  weekly: { slow: 80, drain: 90, stop: 96 },
}
const limits = (five, week, { fiveIn = 150, weekIn = 5000, now = NOW } = {}) => ({
  ...(five == null ? {} : { five_hour: { used_percentage: five, resets_at: (now + fiveIn * MIN) / 1000 } }),
  ...(week == null ? {} : { seven_day: { used_percentage: week, resets_at: (now + weekIn * MIN) / 1000 } }),
})
const usage = (...args) => mergeUsage(null, limits(...args), NOW)
const rising = (from, to, minutes, opts = {}) => {
  const start = NOW - minutes * MIN
  const resets = { fiveIn: (opts.fiveIn ?? 150) + minutes, now: start }
  return mergeUsage(mergeUsage(null, limits(from, null, resets), start), limits(to, null, opts), NOW)
}
const level = (u, now = NOW) => usageLevel(u, settings, now).level

describe('the usage reading', () => {
  it('keeps the highest number within a window, so an idle session never lowers it', () => {
    const u = mergeUsage(usage(60, 20), limits(35, 18), NOW + 1000)
    assert.equal(u.windows.five_hour.used, 60)
    assert.equal(u.windows.seven_day.used, 20)
  })
  it('starts again when the window resets, and then ignores the old window', () => {
    const later = NOW + 151 * MIN
    const fresh = mergeUsage(usage(90, 20), limits(2, 21, { fiveIn: 300, now: later }), later)
    assert.equal(fresh.windows.five_hour.used, 2)
    const old = mergeUsage(usage(4, null, { fiveIn: 290 }), limits(90, null, { fiveIn: 10 }), NOW + 1000)
    assert.equal(old.windows.five_hour.used, 4)
  })
  it('keeps what it knew when a session has no numbers yet, without calling it fresh', () => {
    const known = usage(60, 20)
    assert.deepEqual(mergeUsage(known, undefined, NOW + 20 * MIN), known)
  })
  it('measures the pace only from five minutes of readings', () => {
    assert.equal(risePerMinute(usage(50).windows.five_hour, NOW), null)
    assert.equal(risePerMinute(rising(40, 50, 20).windows.five_hour, NOW), 0.5)
  })
})

describe('how careful to be', () => {
  for (const [name, u, expected] of [
    ['no reading', null, 'unknown'],
    ['plenty left', usage(20, 20), 'grow'],
    ['a pace that ends well below the limits', rising(20, 22, 20), 'grow'],
    ['a pace that ends near them', rising(40, 45, 25, { fiveIn: 200 }), 'hold'],
    ['a pace that runs out before the reset', rising(40, 60, 20), 'slow'],
    ['85% used with the reset ten minutes away and a slow pace', rising(84, 85, 20, { fiveIn: 10 }), 'hold'],
    ['a week past slow', usage(10, 82), 'slow'],
    ['the 5-hour window past drain', usage(91, 10), 'drain'],
    ['the 5-hour window past stop', usage(95, 10), 'stop'],
    ['a week past stop, whatever the 5-hour window', usage(1, 97), 'stop'],
  ])
    it(`${name}: ${expected}`, () => assert.equal(level(u), expected))

  it('treats an old reading as none', () => assert.equal(level(usage(20, 20), NOW + 11 * MIN), 'unknown'))
  it('ignores a window whose reset has passed', () => {
    const u = usage(99, 10, { fiveIn: 5 })
    assert.equal(level(u), 'stop')
    assert.equal(level(u, NOW + 6 * MIN), 'grow')
  })
  it('pauses until the later reset when both windows are out', () => {
    const v = usageLevel(usage(99, 99), settings, NOW)
    assert.equal(v.resumeAt, NOW + 5000 * MIN)
  })
})

describe('sharing agents out', () => {
  const runs = (...wants) => wants.map((want, i) => ({ slug: `r${i + 1}`, want, max: 5 }))
  it('gives each run one before any run gets two, and only what it can use', () => {
    assert.deepEqual(shares(8, runs(5, 5, 1)), { r1: 4, r2: 3, r3: 1 })
    assert.deepEqual(shares(4, runs(5, 1)), { r1: 3, r2: 1 })
    assert.deepEqual(shares(8, runs(2)), { r1: 2 })
    assert.deepEqual(shares(0, runs(5, 5)), { r1: 0, r2: 0 })
  })
  it('keeps to the most a run was started with', () => assert.deepEqual(shares(8, [{ slug: 'a', want: 5, max: 2 }]), { a: 2 }))

  const pool = (size, lvl, more = {}) => nextPool({ size, changed: NOW - 6 * MIN }, lvl, { runs: 2, want: 10, settings, now: NOW, ...more }).size
  it('grows by one, halves, and never leaves a run without an agent', () => {
    assert.equal(pool(4, 'grow'), 5)
    assert.equal(pool(8, 'grow'), 8)
    assert.equal(pool(4, 'grow', { want: 3 }), 4)
    assert.equal(pool(8, 'slow'), 4)
    assert.equal(pool(3, 'slow'), 2)
    assert.equal(pool(6, 'hold'), 6)
    assert.equal(pool(6, 'drain'), 2)
    assert.equal(pool(6, 'stop'), 0)
    assert.equal(pool(8, 'unknown'), 4)
    assert.equal(pool(0, 'grow'), 4)
  })
  it('waits for a change to show before the next, but not when usage is close', () => {
    const recent = { size: 8, changed: NOW - MIN }
    const of = (lvl) => nextPool(recent, lvl, { runs: 1, want: 10, settings, now: NOW }).size
    assert.equal(of('slow'), 8)
    assert.equal(of('drain'), 1)
    assert.equal(of('stop'), 0)
  })

  // Six and a half hours of two hungry runs, at several costs per agent.
  for (const perAgentMinute of [0.02, 0.06, 0.15, 0.4])
    it(`never spends the owner's last share when an agent costs ${perAgentMinute}% a minute`, () => {
      let used = 10
      let resets = NOW + 300 * MIN
      let u = null
      let before = null
      let top = 0
      let afterReset = 0
      for (let now = NOW; now < NOW + 390 * MIN; now += MIN) {
        if (now >= resets) {
          used = 0
          resets += 300 * MIN
        }
        u = mergeUsage(u, { five_hour: { used_percentage: used, resets_at: resets / 1000 } }, now)
        before = nextPool(before, usageLevel(u, settings, now).level, { runs: 2, want: 10, settings, now })
        used += before.size * perAgentMinute
        top = Math.max(top, used)
        if (now > NOW + 330 * MIN) afterReset = Math.max(afterReset, before.size)
      }
      assert.ok(top < 97, `reached ${top}`)
      // 90% over 300 minutes pays for this many; with room it grows past the start.
      const affordable = Math.floor(0.3 / perAgentMinute)
      assert.ok(afterReset >= Math.max(2, Math.min(6, affordable)), `only ${afterReset} agents after the reset`)
    })
})
