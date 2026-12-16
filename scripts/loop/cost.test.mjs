// Tests for scripts/loop/cost.mjs on a fixture transcript folder.
//   node --test scripts/loop/cost.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

const usage = (input, write, read, output) => ({
  input_tokens: input,
  cache_creation_input_tokens: write,
  cache_read_input_tokens: read,
  output_tokens: output,
})
const assistant = (id, u, content) => ({
  type: 'assistant',
  message: { id, model: 'claude-opus-5-5', usage: u, content },
})
const lines = (entries) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n'

// One response is written as several lines, one per content block, each
// repeating the same usage. msg_1 has three lines and must count once.
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'loop-cost-')))
writeFileSync(
  join(dir, 'journal.jsonl'),
  lines([
    { agentId: 'a1', label: 'build:sign-in' },
    { agentId: 'a2', label: 'gate:ui' },
  ]),
)
writeFileSync(
  join(dir, 'agent-a1.jsonl'),
  lines([
    { type: 'user', message: { content: 'Build the sign-in task.' } },
    assistant('msg_1', usage(2, 1000, 5000, 100), [{ type: 'thinking', thinking: '' }]),
    assistant('msg_1', usage(2, 1000, 5000, 100), [{ type: 'tool_use', name: 'Bash', input: { command: 'grep -rn signIn app' } }]),
    assistant('msg_1', usage(2, 1000, 5000, 100), [{ type: 'tool_use', name: 'Read', input: { file_path: 'a.ts' } }]),
    { type: 'user', message: { content: [{ type: 'tool_result' }] } },
    assistant('msg_2', usage(3, 200, 6000, 50), [{ type: 'tool_use', name: 'Bash', input: { command: 'graphify affected app/a.ts --depth 1' } }]),
  ]),
)
writeFileSync(join(dir, 'agent-a2.jsonl'), lines([assistant('msg_9', usage(1, 4000, 0, 10), [{ type: 'text', text: 'Done.' }])]))

const repo = makeRepo({
  files: {
    // A run recorded before the split counts: only the old keys.
    'docs/build-loop/costs.json': JSON.stringify({
      runs: [{ run: 'wf_old', slug: 'old', totals: { context: 9, output: 1, turns: 1 }, byRole: { build: { agents: 1, tokens: 9, output: 1, models: {} } } }],
    }),
  },
})
after(() => [dir, repo.root].forEach((d) => rmSync(d, { recursive: true, force: true })))

describe('cost.mjs', () => {
  it('counts usage once per model response, and splits cache reads, cache writes, uncached input and output', () => {
    const result = repo.run('cost.mjs', ['--dir', dir, '--peek'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.deepEqual(
      { ...result.json, run: undefined },
      {
        run: undefined,
        agents: 2,
        turns: 3,
        context: 2 + 1000 + 5000 + 3 + 200 + 6000 + 1 + 4000,
        output: 160,
        cacheRead: 11000,
        cacheWrite: 5200,
        input: 6,
      },
    )
  })

  it("records each agent's first request, and keeps the old totals keys beside the new ones", () => {
    const result = repo.run('cost.mjs', ['--slug', 'x', '--dir', dir])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    const history = JSON.parse(readFileSync(join(repo.root, 'docs/build-loop/costs.json'), 'utf8'))
    assert.equal(history.runs[0].run, 'wf_old')
    const run = history.runs.at(-1)
    assert.equal(run.slug, 'x')
    assert.equal(run.totals.context, 16206)
    assert.equal(run.totals.output, 160)
    assert.equal(run.totals.turns, 3)
    assert.equal(run.totals.cacheWrite, 5200)
    assert.equal(run.byRole.build.tokens, 12205)
    assert.equal(run.byRole.build.agents, 1)
    assert.equal(run.byRole.build.firstRequest, 6002)
    assert.equal(run.byRole.build.cacheRead, 11000)
    assert.equal(run.byRole.gate.firstRequest, 4001)
    const report = readFileSync(join(repo.root, 'docs/build-loop/runs/x/cost.md'), 'utf8')
    assert.match(report, /\| build:sign-in \| opus-5-5 \| 2 \| 3 \| 1 \| 1 \| 6k \|/)
    assert.match(report, /Cache reads/)
    assert.match(report, /First request/)
  })
})
