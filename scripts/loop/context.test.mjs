// Tests for scripts/loop/context.mjs on a throwaway repository.
//   node --test scripts/loop/context.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

const home = realpathSync(mkdtempSync(join(tmpdir(), 'loop-home-')))
mkdirSync(join(home, 'design'), { recursive: true })
writeFileSync(join(home, 'design', 'AGENTS.md'), '# Design rules\n\n## Cards\n\nWhite cards with a 1px edge.\n\n## Type\n\nSerif titles.\n')
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'loop-docs-')))
writeFileSync(join(outside, 'tokens.md'), '# Tokens\n\nOnly the tokens in app.css.\n')

const repo = makeRepo({
  config: { graph: false, reading: { ui: [`${outside}/tokens.md`, '~/design/AGENTS.md#Cards'] } },
  files: {
    'docs/rules.md': '# Rules\n\n## Forms\n\nOne column.\n',
    'docs/build-loop/lessons.md': '# Lessons\n\n- 2026-12-01 Commit the state before a push.\n',
  },
  env: { HOME: home },
})
after(() => [home, outside, repo.root].forEach((d) => rmSync(d, { recursive: true, force: true })))

const prepared = (result) => readFileSync(result.json.path, 'utf8')

describe('context.mjs', () => {
  it('reads absolute and ~ paths as given, not joined onto the worktree', () => {
    const result = repo.run('context.mjs', ['--task', 't1', '--areas', 'ui', '--sections', 'docs/rules.md#Forms'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(result.json.ok, true)
    const text = prepared(result)
    assert.match(text, /Only the tokens in app\.css/)
    assert.match(text, /White cards with a 1px edge/)
    assert.doesNotMatch(text, /Serif titles/)
    assert.match(text, /One column/)
    assert.doesNotMatch(text, /\(No file/)
  })

  it('fails with a clear message when a named doc does not exist', () => {
    const result = repo.run('context.mjs', ['--task', 't2', '--sections', 'docs/missing.md#Forms,~/design/NOPE.md'])
    assert.notEqual(result.status, 0)
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /docs\/missing\.md/)
    assert.match(result.json.reason, /~\/design\/NOPE\.md/)
  })

  it('fails with a clear message when a named section does not exist', () => {
    const result = repo.run('context.mjs', ['--task', 't3', '--sections', 'docs/rules.md#Tables'])
    assert.notEqual(result.status, 0)
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /Tables/)
  })

  it('fails when a named research write-up does not exist', () => {
    const result = repo.run('context.mjs', ['--task', 't4', '--research', 'docs/build-loop/research/x/q-1.md'])
    assert.notEqual(result.status, 0)
    assert.match(result.json?.reason ?? '', /q-1\.md/)
  })

  it('includes the newest lessons unless --no-lessons is passed', () => {
    const withLessons = repo.run('context.mjs', ['--task', 't5'])
    assert.match(prepared(withLessons), /Commit the state before a push/)
    const without = repo.run('context.mjs', ['--task', 't6', '--no-lessons'])
    assert.equal(without.json?.ok, true, without.stdout + without.stderr)
    assert.doesNotMatch(prepared(without), /Lessons from earlier runs/)
  })
})
