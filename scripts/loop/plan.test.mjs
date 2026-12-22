// Tests for how usage sets the number of agents (lib/runs.mjs), with no files.
//   node --test scripts/loop/plan.test.mjs
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { believed, mergeUsage, nextPool, risePerMinute, shares, usageLevel } from './lib/runs.mjs'

const MIN = 60_000
const NOW = Date.parse('2026-01-05T10:00:00Z')
const settings = {
  maxRuns: 3, maxPerRun: 5, maxTotal: 8, unknownTotal: 4, changeMinutes: 10, freshMinutes: 30,
  fiveHour: { slow: 80, drain: 90, stop: 95 },
  weekly: { slow: 80, drain: 90, stop: 96 },
}
const FIVE_ENDS = NOW + 150 * MIN
const WEEK_ENDS = NOW + 5000 * MIN
const limits = (five, week, { fiveEnds = FIVE_ENDS, weekEnds = WEEK_ENDS } = {}) => ({
  ...(five == null ? {} : { five_hour: { used_percentage: five, resets_at: fiveEnds / 1000 } }),
  ...(week == null ? {} : { seven_day: { used_percentage: week, resets_at: weekEnds / 1000 } }),
})
/** Readings as [minutes ago, 5-hour, week, session], oldest first. */
const readings = (list, ends) => list.reduce((u, [ago, five, week, session]) => mergeUsage(u, limits(five, week, ends), NOW - ago * MIN, session), null)
const level = (u, now = NOW, since) => usageLevel(u, settings, now, since).level
const five = (u) => believed(u, NOW).five_hour.used

describe('which reading is believed', () => {
  it("is the one that changed last, so an idle session's old number never counts", () => {
    assert.equal(five(readings([[20, 35, 1, 'idle'], [10, 60, 1, 'busy'], [5, 35, 1, 'idle'], [0, 35, 1, 'idle']])), 60)
  })
  it('follows a limit that was raised or reset early, down as well as up', () => {
    const u = readings([[60, 10, 97, 'a'], [0, 10, 24, 'a']])
    assert.equal(level(u), 'grow')
    const early = mergeUsage(readings([[60, 10, 97, 'a']]), limits(10, 3, { weekEnds: NOW + 900 * MIN }), NOW, 'a')
    assert.equal(level(early), 'grow')
  })
  it('starts again when a window resets', () => {
    const later = FIVE_ENDS + MIN
    const u = mergeUsage(readings([[0, 92, 20]]), limits(2, 21, { fiveEnds: later + 300 * MIN }), later)
    assert.equal(believed(u, later).five_hour.used, 2)
  })
  it('survives windows that are missing or make no sense', () => {
    for (const bad of [undefined, null, {}, { five_hour: {} }, { five_hour: { used_percentage: 'x', resets_at: 1 } }, { five_hour: { used_percentage: 99, resets_at: 1 } }])
      assert.deepEqual(believed(mergeUsage(null, bad, NOW), NOW), {})
    for (const damaged of [null, {}, { windows: { five_hour: { a: null } } }, { windows: 3 }]) assert.equal(level(damaged), 'unknown')
  })
})

describe('the pace', () => {
  const rise = (list, since) => risePerMinute(believed(readings(list), NOW).five_hour, NOW, since)
  it('needs eight minutes of readings', () => {
    assert.equal(rise([[7, 40], [0, 50]]), null)
    assert.equal(rise([[20, 40], [0, 50.5]]), 0.5)
  })
  it('counts only what came after the last change in the number of agents', () => {
    assert.equal(rise([[28, 20], [10, 60], [0, 60.5]], NOW - 10 * MIN), 0)
    assert.equal(rise([[28, 20], [5, 60], [0, 61]], NOW - 5 * MIN), null)
  })
  it("never reads the step between two sessions' numbers as a rise", () => {
    assert.equal(rise([[20, 5, null, 'idle'], [9, 35, null, 'live'], [0, 35.5, null, 'live']]), 0)
  })
})

describe('how careful to be', () => {
  for (const [name, list, expected, ends] of [
    ['no reading', [], 'unknown'],
    ['a first reading with plenty left', [[0, 20, 20]], 'grow'],
    ['a pace that ends well below the limits', [[20, 20], [0, 22]], 'grow'],
    ['a pace that ends near them', [[25, 40], [0, 47.5]], 'hold'],
    ['a pace that runs out before the reset', [[20, 40], [0, 60]], 'slow'],
    ['85% used, ten minutes before the reset, at a slow pace', [[20, 84], [0, 85]], 'hold', { fiveEnds: NOW + 10 * MIN }],
    ['the 5-hour window past drain', [[0, 91, 10]], 'drain'],
    ['the 5-hour window past stop', [[0, 95, 10]], 'stop'],
    ['a week past stop, whatever the 5-hour window', [[0, 1, 97]], 'stop'],
  ])
    it(`${name}: ${expected}`, () => assert.equal(level(readings(list, ends)), expected))

  it('treats a number that has not changed for a while as unknown, even if a session keeps showing it', () => {
    const u = readings(Array.from({ length: 61 }, (_, i) => [60 - i, 40, 20]))
    assert.equal(level(u), 'unknown')
  })
  it('counts as unknown while the 5-hour figure is missing, however fresh and low the week', () => {
    const u = readings([[20, null, 25], [0, null, 26]])
    assert.equal(level(u), 'unknown')
    assert.match(usageLevel(u, settings, NOW).reason, /5-hour/)
    assert.equal(level(readings([[0, null, 91]])), 'drain')
    assert.equal(level(readings([[0, null, 97]])), 'stop')
  })
  it('holds drain and stop until the reset, however old the reading', () => {
    assert.equal(level(readings([[120, 96, 10]])), 'stop')
    assert.equal(level(readings([[120, 91, 10]])), 'drain')
    assert.equal(level(readings([[120, 96, 10]]), FIVE_ENDS + MIN), 'unknown')
  })
  it('pauses until the later reset when both windows are out', () => {
    assert.equal(usageLevel(readings([[0, 99, 99]]), settings, NOW).resumeAt, WEEK_ENDS)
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

  const pool = (size, lvl, { ago = 11, want = 10, runCount = 2, half } = {}) =>
    nextPool({ size, changed: NOW - ago * MIN }, { level: lvl, half }, { runs: runCount, want, settings, now: NOW }).size
  it('grows by one, halves, and never leaves a run without an agent', () => {
    assert.equal(pool(4, 'grow'), 5)
    assert.equal(pool(8, 'grow'), 8)
    assert.equal(pool(4, 'grow', { want: 3 }), 4)
    assert.equal(pool(8, 'slow'), 4)
    assert.equal(pool(3, 'slow'), 2)
    assert.equal(pool(6, 'hold'), 6)
    assert.equal(pool(6, 'drain'), 2)
    assert.equal(pool(6, 'stop'), 0)
  })
  it('waits for a change to show before the next, but not when usage is close', () => {
    assert.equal(pool(8, 'slow', { ago: 1 }), 8)
    assert.equal(pool(8, 'drain', { ago: 1 }), 2)
    assert.equal(pool(8, 'stop', { ago: 1 }), 0)
  })
  it('comes back to the starting number without a reading, from above and below', () => {
    assert.equal(pool(8, 'unknown', { ago: 1 }), 4)
    assert.equal(pool(1, 'unknown', { runCount: 1 }), 4)
    assert.equal(pool(0, 'unknown', { ago: 1 }), 4)
    assert.equal(pool(0, 'grow', { ago: 1 }), 4)
  })
  it('works at half strength past the weekly slow mark, not ever less', () => {
    const u = readings([[20, 10, 82], [0, 11, 83]])
    const verdict = usageLevel(u, settings, NOW)
    assert.equal(verdict.half, true)
    let p = { size: 8, changed: NOW - 60 * MIN }
    for (let i = 0; i < 6; i++) p = nextPool(p, verdict, { runs: 1, want: 10, settings, now: NOW + i * 11 * MIN })
    assert.equal(p.size, 4)
  })

  // Ten hours of two hungry runs: two windows, at several costs per agent,
  // with the percentage given exactly and as whole numbers.
  for (const whole of [false, true])
    for (const cost of [0.03, 0.06, 0.09, 0.15, 0.3, 0.6])
      it(`keeps the owner's last share, and still uses the rest, at ${cost}% an agent a minute${whole ? ', in whole numbers' : ''}`, () => {
        let used = 5
        let resets = NOW + 300 * MIN
        let u = null
        let p = null
        let top = 0
        let atReset = 0
        for (let now = NOW; now < NOW + 600 * MIN; now += MIN / 2) {
          if (now >= resets) {
            atReset = used
            used = 0
            resets += 300 * MIN
          }
          u = mergeUsage(u, { five_hour: { used_percentage: whole ? Math.floor(used) : used, resets_at: resets / 1000 } }, now)
          p = nextPool(p, usageLevel(u, settings, now, p?.changed), { runs: 2, want: 10, settings, now })
          used += (p.size * cost) / 2
          top = Math.max(top, used)
        }
        assert.ok(top < 96.5, `reached ${top}`)
        // Eight agents at 0.03 can't spend more than 72 in a window.
        assert.ok(atReset > (cost === 0.03 ? 60 : 80), `only ${atReset} used`)
      })
})
