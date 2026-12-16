// Tests for scripts/loop/replay.mjs: a recorded run played through the
// workflow again, every agent answered from its journal, at no token cost.
//   node --test scripts/loop/replay.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
// Invented, shaped like the last pass of a real run: the ui gate failed on
// minor findings only, the words gate (copy and docs) on minor wording and one
// major docs finding, and the fix round gave the minor findings to nobody.
const JOURNAL = join(HERE, 'fixtures', 'minor-gates.journal.jsonl')
const temp = mkdtempSync(join(tmpdir(), 'loop-replay-'))
after(() => rmSync(temp, { recursive: true, force: true }))

const replay = (...extra) => {
  const r = spawnSync('node', [join(HERE, 'replay.mjs'), '--journal', JOURNAL, ...extra], { cwd: ROOT, encoding: 'utf8' })
  let json = null
  try {
    json = JSON.parse(r.stdout)
  } catch {
    // the assertion below shows the output
  }
  assert.ok(json, `replay.mjs printed no JSON (exit ${r.status}):\n${r.stdout}\n${r.stderr}`)
  return json
}

describe('replay.mjs', () => {
  it('plays a recorded run through the workflow and prints its result', () => {
    const out = replay()
    assert.equal(out.error, null)
    assert.ok(out.result, 'no result')
    assert.deepEqual(
      out.result.gates.map((g) => g.gate).sort(),
      ['access', 'tests', 'ui', 'words'],
    )
    // The recording asked control:usage after the wave and before the fix round.
    // The spend after a wave now comes back from the state save, so only the
    // second is asked and the first recorded answer goes unused.
    assert.equal(out.replay.answered['control:usage'], 1)
    assert.ok(out.replay.unused.includes('control:usage'), JSON.stringify(out.replay.unused))
    assert.ok(out.replay.answered['gate:words'] === 1 && out.replay.answered['control:verify-ci-1'] === 1)
  })

  it('works out the stages and the tasks from the journal when no args are given', () => {
    const out = replay()
    assert.deepEqual(out.replay.args.stages, ['build', 'verify', 'document', 'approve', 'retro'])
    assert.deepEqual(
      out.replay.args.tasks.map((t) => t.id),
      ['invite-list', 'join-copy'],
    )
    assert.deepEqual(out.replay.args.tasks[0].files, ['app/routes/invite.tsx', 'app/invites/list.server.ts'])
  })

  it("answers what the journal lacks from the dry run's stubs and names each one", () => {
    const out = replay()
    // The fix plan is newer than the recording.
    assert.ok(out.replay.filled.includes('fix:plan-r1'), JSON.stringify(out.replay.filled))
    assert.ok(!out.replay.filled.includes('gate:words'))
  })

  it('answers nothing the journal lacks with --fill none', () => {
    const out = replay('--fill', 'none')
    assert.ok(out.replay.filled.includes('fix:plan-r1'))
    assert.ok(out.logs.some((m) => /fix plan|plan left out/.test(m)), out.logs.join('\n'))
  })

  it('takes args that override what it works out', () => {
    const out = replay('--args', JSON.stringify({ stages: ['build'] }))
    assert.deepEqual(out.result.gates, [])
    assert.ok(out.replay.unused.includes('gate:words'))
  })

  it('replays another copy of the workflow with --workflow', () => {
    const file = join(temp, 'tiny.js')
    writeFileSync(
      file,
      "const r = await agent('p', { label: 'control:start' })\nreturn { goal: args.goal, start: JSON.parse(r.stdout).ok }\n",
    )
    const out = replay('--workflow', file, '--args', JSON.stringify({ goal: 'tiny' }))
    assert.deepEqual(out.result, { goal: 'tiny', start: true })
  })

  // The fault in the recorded run: the copy and ui gates failed on minor
  // findings only, no fixer was given them, and the rechecks failed the gates
  // again (Minerva, first slice, last pass). Replayed through today's
  // workflow, a gate with only minors passes and keeps its minors for the
  // owner, and the one major reaches a fixer.
  it('a gate that failed on minor findings alone passes on replay, and the major reaches a fixer', () => {
    const out = replay('--prompts')
    const gate = (name) => out.result.gates.find((g) => g.gate === name)
    assert.equal(gate('words').pass, false)
    assert.equal(gate('ui').pass, true)
    assert.ok(out.result.minor.some((m) => /Pending/.test(m)), JSON.stringify(out.result.minor))
    assert.ok(!out.replay.calls.includes('recheck:ui'))
    assert.ok(Object.values(out.replay.prompts).some((p) => /AGENTS\.md:12/.test(p) && /not built yet/.test(p)))
  })
})
