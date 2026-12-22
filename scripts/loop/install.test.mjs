// Tests for install.mjs (at the root of the build loop's repo) on throwaway
// repositories: a copy of this repo as the source, and a project it installs
// into.
//   node --test scripts/loop/install.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { testEnv } from './lib/test-repo.mjs'

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const env = testEnv()
const dirs = []
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const sh = (cwd, cmd, args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env })
  return { status: r.status ?? 1, out: `${r.stdout}${r.stderr}` }
}
const git = (cwd, ...args) => {
  const r = sh(cwd, 'git', args)
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.out}`)
  return r.out.trim()
}
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'loop-install-')))
  dirs.push(d)
  return d
}
// A committed copy of this repo, so a test can change the source without
// touching the real one.
const source = () => {
  const d = temp()
  for (const p of ['install.mjs', 'package.json', '.claude/agents', '.claude/skills', '.claude/workflows', 'scripts'])
    cpSync(join(SOURCE, p), join(d, p), { recursive: true })
  git(d, 'init', '-q', '-b', 'main')
  git(d, 'add', '-A')
  git(d, 'commit', '-q', '-m', 'the loop')
  return d
}
const project = () => {
  const d = temp()
  git(d, 'init', '-q', '-b', 'main')
  writeFileSync(join(d, 'README.md'), 'a project\n')
  git(d, 'add', '-A')
  git(d, 'commit', '-q', '-m', 'start')
  return d
}
const append = (file, text) => writeFileSync(file, `${readFileSync(file, 'utf8')}${text}`)
const read = (file) => readFileSync(file, 'utf8')

// install.mjs lives only at the root of the build loop's own repo; an
// installed copy has none, so these tests are skipped there.
const NO_INSTALLER = existsSync(join(SOURCE, 'install.mjs')) ? false : 'install.mjs lives only in the build loop repo'

describe('install.mjs --sync', { skip: NO_INSTALLER }, () => {
  it("copies a project's changed loop files back into the source's working tree, and commits nothing", () => {
    const src = source()
    const target = project()
    assert.equal(sh(src, 'node', ['install.mjs', target]).status, 0)
    append(join(target, 'scripts/loop/checks.mjs'), '\n// a fix made in the project\n')
    // Setup adds design tools to the researcher's tools line; they stay in the project.
    const researcher = join(target, '.claude/agents/loop-researcher.md')
    writeFileSync(researcher, read(researcher).replace(/^(tools:.*)$/m, '$1, mcp__shots__search').replace('You answer', 'You always answer'))
    rmSync(join(target, 'scripts/loop/cost.mjs'))
    const before = git(src, 'rev-parse', 'HEAD')

    const r = sh(src, 'node', ['install.mjs', '--sync', target])
    assert.equal(r.status, 0, r.out)
    assert.match(read(join(src, 'scripts/loop/checks.mjs')), /a fix made in the project/)
    const back = read(join(src, '.claude/agents/loop-researcher.md'))
    assert.match(back, /You always answer/)
    assert.doesNotMatch(back, /mcp__shots__search/)
    assert.ok(existsSync(join(src, 'scripts/loop/cost.mjs')), 'a file missing in the project is not removed from the source')
    assert.match(r.out, /scripts\/loop\/cost\.mjs/)
    assert.equal(git(src, 'rev-parse', 'HEAD'), before)
    assert.deepEqual(git(src, 'diff', '--name-only').split('\n').sort(), ['.claude/agents/loop-researcher.md', 'scripts/loop/checks.mjs'])
  })

  it('merges a project fix with what changed in the source since the install', () => {
    const src = source()
    const target = project()
    sh(src, 'node', ['install.mjs', target])
    const file = 'scripts/loop/checks.mjs'
    writeFileSync(join(src, file), `// changed in the source since\n${read(join(src, file))}`)
    git(src, 'commit', '-q', '-am', 'a later source change')
    append(join(target, file), '\n// a fix made in the project\n')

    const r = sh(src, 'node', ['install.mjs', '--sync', target])
    assert.equal(r.status, 0, r.out)
    const merged = read(join(src, file))
    assert.match(merged, /^\/\/ changed in the source since/)
    assert.match(merged, /a fix made in the project/)
    assert.doesNotMatch(merged, /<<<<<<<|>>>>>>>/)
  })

  it('refuses to overwrite uncommitted work in the source', () => {
    const src = source()
    const target = project()
    sh(src, 'node', ['install.mjs', target])
    append(join(target, 'scripts/loop/checks.mjs'), '\n// project\n')
    append(join(src, 'scripts/loop/checks.mjs'), '\n// half-done source work\n')
    const r = sh(src, 'node', ['install.mjs', '--sync', target])
    assert.equal(r.status, 1)
    assert.match(r.out, /uncommitted/)
    assert.doesNotMatch(read(join(src, 'scripts/loop/checks.mjs')), /\/\/ project/)
  })

  it('says so when the project has no manifest', () => {
    const r = sh(source(), 'node', ['install.mjs', '--sync', project()])
    assert.equal(r.status, 1)
    assert.match(r.out, /no \.claude\/build-loop\.manifest\.json/)
  })
})

// The maintainer's guide works in this repo only, so it is never installed,
// and every loop file and script it tells the maintainer to use exists.
describe('the loop-maintain skill', { skip: NO_INSTALLER }, () => {
  const skill = join(SOURCE, '.claude/skills/loop-maintain/SKILL.md')

  it('names itself and says when to use it', () => {
    const text = read(skill)
    assert.match(text, /^---\nname: loop-maintain\ndescription: \S.{40,}\n---\n/)
  })

  it('names only loop files and scripts that exist here', () => {
    const named = [...new Set(read(skill).match(/(?:scripts\/loop|\.claude)\/[\w./-]+\.(?:mjs|js|md|json)\b/g) ?? [])]
    assert.ok(named.length >= 6, named.join(', '))
    const absent = named.filter((p) => p !== '.claude/build-loop.manifest.json' && !existsSync(join(SOURCE, p)))
    assert.deepEqual(absent, [])
    assert.match(read(skill), /node install\.mjs --sync/)
    assert.match(read(skill), /run\.mjs proposals --close/)
  })

  it('is not installed into a project', () => {
    const src = source()
    const target = project()
    assert.equal(sh(src, 'node', ['install.mjs', target]).status, 0)
    assert.equal(existsSync(join(target, '.claude/skills/loop-maintain')), false)
    assert.ok(existsSync(join(target, '.claude/skills/build-loop/SKILL.md')))
  })
})

describe('installing again', { skip: NO_INSTALLER }, () => {
  it("keeps the design tools setup added to an agent, and the project's own status line", () => {
    const src = source()
    const target = project()
    sh(src, 'node', ['install.mjs', target])
    const researcher = join(target, '.claude/agents/loop-researcher.md')
    writeFileSync(researcher, read(researcher).replace(/^(tools:.*)$/m, '$1, mcp__shots__search'))
    const settings = join(target, '.claude/settings.json')
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(read(settings)), statusLine: { type: 'command', command: 'mine' } }))
    const r = sh(src, 'node', ['install.mjs', target, '--force'])
    assert.equal(r.status, 0, r.out)
    assert.match(read(researcher), /^tools: .*WebSearch, mcp__shots__search$/m)
    assert.equal(JSON.parse(read(settings)).statusLine.command, 'mine')
    assert.match(r.out, /status line already/)
    assert.equal(sh(src, 'node', ['install.mjs', target, '--check']).status, 0)
  })
})
