// Tests for scripts/loop/run.mjs on a throwaway repository.
//   node --test scripts/loop/run.test.mjs
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { loopFileHash, MANIFEST } from './lib/loop-config.mjs'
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

describe('run.mjs commit', () => {
  it("commits the run's spec, task graph and research, and nothing else", () => {
    const r = repo()
    r.write('docs/build-loop/runs/s/spec.md', 'spec')
    r.write('docs/build-loop/runs/s/tasks.json', '[]')
    r.write('docs/build-loop/runs/other/spec.md', "another run's")
    r.write('docs/build-loop/research/s/a.md', 'decision')
    r.write('docs/build-loop/research/other/b.md', "another run's")
    r.write('notes.txt', 'work in progress')
    r.write('staged.txt', 'staged by someone')
    r.git('add', 'staged.txt')
    const result = r.run('run.mjs', ['commit', '--slug', 's'])
    assert.deepEqual([result.json?.ok, result.json?.committed], [true, true], result.stdout + result.stderr)
    assert.equal(r.git('show', '--name-only', '--format=', 'HEAD').split('\n').join(' '), 'docs/build-loop/research/s/a.md docs/build-loop/runs/s/spec.md docs/build-loop/runs/s/tasks.json')
    assert.deepEqual(r.git('status', '--porcelain', '-uall').split('\n').map((l) => l.trim().split(/\s+/)[1]).sort(), [
      'docs/build-loop/research/other/b.md',
      'docs/build-loop/runs/other/spec.md',
      'notes.txt',
      'staged.txt',
    ])
  })

  it('commits a spec that came with no research', () => {
    const r = repo()
    r.write('docs/build-loop/runs/s/spec.md', 'spec')
    assert.equal(r.run('run.mjs', ['commit', '--slug', 's']).json?.committed, true)
    assert.equal(r.git('status', '--porcelain'), '')
  })

  it('answers ok with nothing to commit, and refuses a slug that leaves the folder', () => {
    const r = repo()
    assert.deepEqual([r.run('run.mjs', ['commit', '--slug', 's']).json?.committed], [false])
    assert.equal(r.run('run.mjs', ['commit', '--slug', '..']).json?.ok, false)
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

// A retro's typed proposals, saved for the loop's maintainer (docs/build-loop/proposals.json).
const proposal = (more = {}) => ({
  kind: 'dry-run-case',
  target: '.claude/workflows/dry-run.mjs',
  problem: 'The copy gate failed on minor findings alone, and no fixer was given them.',
  evidence: 'recheck:copy "None of the three findings is fixed."',
  check: 'A dry-run case: a gate with only minor findings passes and sends no recheck.',
  ...more,
})
const saveProposals = (r, run, proposals, extra = []) => {
  const payload = JSON.stringify({ proposals })
  r.write('.loop/proposals.json', payload)
  return r.run('run.mjs', ['save', '--slug', 's', '--run', run, '--proposals', '--json-file', '.loop/proposals.json', '--sha256', sha256(payload), ...extra])
}
const readProposals = (r) => JSON.parse(readFileSync(join(r.root, 'docs/build-loop/proposals.json'), 'utf8')).proposals
const startRun = (r, run = 'r9') => r.run('run.mjs', ['start', '--slug', 's', '--run', run])

describe('run.mjs save --proposals', () => {
  it('appends each proposal with an id, the run, the slug, the date and status open, and commits the file alone', () => {
    const r = repo()
    r.write('notes.txt', 'work in progress')
    const first = saveProposals(r, 'r1', [proposal()], ['--commit'])
    assert.equal(first.json?.ok, true, first.stdout + first.stderr)
    assert.deepEqual(first.json.ids, ['p1'])
    const second = saveProposals(r, 'r2', [proposal({ kind: 'setting', target: 'loop.config.json' })], ['--commit'])
    assert.deepEqual(second.json.ids, ['p2'])
    const list = readProposals(r)
    assert.deepEqual(list.map((p) => [p.id, p.run, p.slug, p.status, p.kind]), [
      ['p1', 'r1', 's', 'open', 'dry-run-case'],
      ['p2', 'r2', 's', 'open', 'setting'],
    ])
    assert.ok(!Number.isNaN(Date.parse(list[0].date)))
    assert.equal(r.git('status', '--porcelain'), '?? notes.txt')
    assert.equal(r.git('show', '--name-only', '--format=', 'HEAD'), 'docs/build-loop/proposals.json')
  })

  it('refuses a proposal that is not typed, and saves nothing', () => {
    const r = repo()
    const result = saveProposals(r, 'r1', [proposal(), { ...proposal(), kind: 'advice' }, { ...proposal(), evidence: '' }])
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /proposal 2.*kind/)
    assert.match(result.json.reason, /proposal 3.*evidence/)
    assert.equal(existsSync(join(r.root, 'docs/build-loop/proposals.json')), false)
  })
})

describe('run.mjs start and earlier proposals', () => {
  it('warns about a proposal whose problem came back in a second run, naming both', () => {
    const r = repo()
    saveProposals(r, 'r1', [proposal(), proposal({ kind: 'script-check', target: 'scripts/loop/cost.mjs', problem: 'cost.md counts each response twice.' })])
    saveProposals(r, 'r2', [proposal({ problem: 'Minor findings on the copy gate failed it, and no fixer was given them.' })])
    r.git('checkout', '-q', '-b', 'loop/s')
    const result = startRun(r)
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    const warnings = result.json.warnings.filter((w) => /repeats/.test(w))
    assert.equal(warnings.length, 1, JSON.stringify(result.json.warnings))
    assert.match(warnings[0], /p1, p3/)
    assert.match(warnings[0], /2 runs/)
    assert.deepEqual(result.json.openProposals.map((p) => p.id), ['p1', 'p2', 'p3'])
  })

  it('counts a proposal the retro marked as repeating an earlier one, whatever its words', () => {
    const r = repo()
    saveProposals(r, 'r1', [proposal()])
    saveProposals(r, 'r2', [proposal({ problem: 'Rechecks ran on findings nobody fixed.', repeats: 'p1' })])
    r.git('checkout', '-q', '-b', 'loop/s')
    const result = startRun(r)
    assert.ok(result.json.warnings.some((w) => /p1, p2/.test(w) && /repeats/.test(w)), JSON.stringify(result.json.warnings))
  })

  it('gives no repeat warning for one run, however many proposals it made', () => {
    const r = repo()
    saveProposals(r, 'r1', [proposal(), proposal({ target: 'scripts/loop/run.mjs' })])
    r.git('checkout', '-q', '-b', 'loop/s')
    assert.deepEqual(startRun(r).json.warnings.filter((w) => /repeats/.test(w)), [])
  })

  it('leaves lessons marked done out of the lessons it returns', () => {
    const r = repo({ files: { 'docs/build-loop/lessons.md': '- 2026-12-01: still open\n- [done] 2026-12-02: has a check now\n' } })
    r.git('checkout', '-q', '-b', 'loop/s')
    assert.deepEqual(startRun(r).json.lessons, ['- 2026-12-01: still open'])
  })
})

describe('run.mjs start and the answer it prints', () => {
  it('prints the sha256 of its whole answer, so the workflow can tell when any of it was cut on the way', () => {
    const r = repo({ config: { owner: 'Zoë', checks: [{ name: 'unit', command: 'test {port}' }] } })
    r.git('checkout', '-q', '-b', 'loop/s')
    r.write('.loop/port', '4321')
    const { json, stdout } = startRun(r)
    // Bash cuts output at 30,000 characters, and an agent copies all of this.
    assert.equal(stdout.trim(), JSON.stringify(json), 'start pads its answer')
    assert.equal(json.config.checks[0].command, 'test 4321')
    const { answerSha256, ...answer } = json
    for (const read of ['config', 'done', 'openFollowUps', 'pendingTasks', 'pendingTaskIds', 'unfinishedTaskIds', 'graph', 'gates', 'lessons', 'openProposals', 'warnings', 'estimate'])
      assert.ok(read in answer, `start no longer prints ${read}`)
    assert.equal(answerSha256, sha256(JSON.stringify(answer)))
  })
})

// A run once slept with the Mac: a wait of 9 minutes came back after 6 hours.
describe('run.mjs start keeps a Mac awake', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  // A stand-in for caffeinate that notes its arguments and ends with the process it is tied to.
  const FAKE = `#!/usr/bin/env node
require('node:fs').appendFileSync('LOG', process.pid + ' ' + process.argv.slice(2).join(' ') + '\\n')
const tied = Number(process.argv[process.argv.indexOf('-w') + 1])
setInterval(() => { try { process.kill(tied, 0) } catch { process.exit(0) } }, 100)`
  const awakeRepo = (config = {}) => {
    const r = repo({ config: { keepAwake: true, ...config } })
    const log = join(r.root, '.loop/caffeinate.log')
    // .loop/bin comes first on every fixture's PATH.
    r.write('.loop/bin/caffeinate', FAKE.replace('LOG', log))
    chmodSync(join(r.root, '.loop/bin/caffeinate'), 0o755)
    r.git('checkout', '-q', '-b', 'loop/s')
    return { r, start: () => r.run('run.mjs', ['start', '--slug', 's', '--run', 'r1']), lines: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
  }
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const soon = async (test) => {
    for (let i = 0; i < 120 && !test(); i++) await new Promise((done) => setTimeout(done, 100))
    return test()
  }

  it('from start to finish, once however often start is asked, and leaves nothing behind', async () => {
    const { r, start, lines } = awakeRepo()
    assert.equal(start().json?.ok, true)
    assert.ok(await soon(() => lines().length === 1), 'caffeinate never started')
    assert.equal(start().json?.ok, true)
    const [pid, , , keeper] = lines()[0].split(' ').map(Number)
    assert.match(lines()[0], /^\d+ -i -w \d+$/)
    assert.ok(alive(pid) && alive(keeper))
    r.run('run.mjs', ['finish', '--slug', 's', '--run', 'r1'])
    assert.ok(await soon(() => !alive(pid) && !alive(keeper)), 'it was left behind after finish')
    assert.equal(lines().length, 1)
  })

  const ended = [
    ['nothing was heard from the run for 2 hours', { heartbeat: new Date(Date.now() - 121 * 60_000).toISOString() }],
    ['the session that started the run ended', { pid: spawnSync('true').pid }],
    ['its record has no process and no heartbeat', { pid: undefined, heartbeat: undefined }],
    ["its record's heartbeat can't be read", { pid: undefined, heartbeat: 'soon' }],
  ]
  for (const [why, change] of ended) it(`until ${why}, when it ended without finish`, async () => {
    const { r, start, lines } = awakeRepo()
    assert.equal(start().json?.ok, true)
    assert.ok(await soon(() => lines().length === 1), 'caffeinate never started')
    const file = join(r.root, '.loop/active/s.json')
    r.write('.loop/active/s.json', JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...change }))
    assert.ok(await soon(() => !alive(Number(lines()[0].split(' ')[0]))), 'it holds a Mac awake for a dead run')
  })

  it('not when the project turned it off', async () => {
    const { start, lines } = awakeRepo({ keepAwake: false })
    assert.equal(start().json?.ok, true)
    await new Promise((done) => setTimeout(done, 1000))
    assert.deepEqual(lines(), [])
  })
})

// finish once stopped every heavy or polling process of its session: the
// lead's own test run, and work in other folders.
describe('run.mjs finish', () => {
  const started = []
  after(() => started.forEach((child) => child.kill('SIGKILL')))
  /**
   * A repo with the worktree of run s and a process per row, each listed by
   * the stand-in ps as this session's child (this test poses as Claude) and by
   * the stand-in lsof in the folder given, when one is.
   */
  const finishBeside = (rows) => {
    const r = repo()
    r.git('worktree', 'add', '-q', '-b', 'loop/s', join(r.root, '.claude/worktrees/loop-s'))
    symlinkSync(join(r.root, '.claude/worktrees/loop-s'), join(r.root, 'link'))
    const children = rows.map(({ folder, shown, command }) => {
      if (folder) mkdirSync(join(r.root, folder), { recursive: true })
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      started.push(child)
      return { child, folder, shown, command, ended: new Promise((done) => child.on('exit', (code, signal) => done(signal))) }
    })
    r.write('.loop/bin/ps.txt', [`${process.pid} 1 /usr/local/bin/claude`, ...children.map((c) => `${c.child.pid} ${process.pid} ${c.command}`)].join('\n'))
    r.write('.loop/bin/lsof.txt', children.filter((c) => c.folder || c.shown !== undefined).map((c) => `p${c.child.pid}\nfcwd\nn${c.shown ?? join(r.root, c.folder)}`).join('\n'))
    const finish = (script = '.claude/worktrees/loop-s/scripts/loop/run.mjs') => {
      const { stdout, stderr } = r.sh('node', [join(r.root, script), 'finish', '--slug', 's', '--run', 'r1'], { cwd: join(r.root, '.claude/worktrees/loop-s') })
      assert.ok(stdout, stderr)
      return JSON.parse(stdout)
    }
    /** Which rows were stopped. A signal already sent arrives well inside a second. */
    const stopped = () =>
      Promise.all(children.map((c) => Promise.race([c.ended, new Promise((done) => setTimeout(done, 1000, null))]))).then((all) => all.map((signal) => signal === 'SIGTERM'))
    return { r, children, finish, stopped }
  }
  const heavy = 'node scripts/loop/shoot.mjs --routes /'
  const polling = 'sh -c until curl -s localhost; do sleep 1; done'

  it("sees none of this machine's processes in a test, unless the test lists them", () => {
    const r = repo()
    for (const name of ['ps', 'lsof']) assert.deepEqual(r.sh(name, ['-p', String(process.pid)]), { status: 0, stdout: '', stderr: '' })
  })

  it("stops what the run's agents left in its worktree, also when it is named through a link", async () => {
    const { r, children, finish, stopped } = finishBeside([
      { folder: '.claude/worktrees/loop-s/app', command: heavy },
      { folder: 'link', command: polling },
      { folder: '.claude/worktrees/loop-s', command: 'node something-light.mjs' },
    ])
    const json = finish()
    assert.deepEqual(await stopped(), [true, true, false])
    assert.deepEqual([json.killed.length, json.leftRunning], [2, []])
    const asked = readFileSync(join(r.root, '.loop/bin/lsof.asked'), 'utf8')
    assert.ok(!asked.includes(String(children[2].child.pid)), 'it read the folder of a process it would not stop')
  })

  it('leaves the same commands alone in any other folder, whichever checkout it runs from', async () => {
    const { finish, stopped } = finishBeside([
      { folder: 'elsewhere', command: heavy },
      { folder: '.claude/worktrees/loop-s2', command: heavy },
      { folder: '.', command: polling },
    ])
    for (const script of [undefined, 'scripts/loop/run.mjs']) assert.deepEqual([finish(script).killed, await stopped()], [[], [false, false, false]])
  })

  it('leaves a process alone when its folder cannot be read, and names it', async () => {
    const { r, children, finish, stopped } = finishBeside([
      { command: heavy },
      { folder: '.claude/worktrees/loop-s', command: heavy },
      // finish runs in the worktree, where an empty or relative name would point.
      { shown: '', command: heavy },
      { shown: 'app (Permission denied)', command: heavy },
    ])
    mkdirSync(join(r.root, '.claude/worktrees/loop-s/app (Permission denied)'))
    const json = finish()
    assert.deepEqual(await stopped(), [false, true, false, false])
    assert.equal(json.leftRunning?.length, 3)
    assert.match(json.leftRunning[0], new RegExp(`^${children[0].child.pid} node scripts/loop/shoot\\.mjs.*folder`))
  })
})

describe('run.mjs proposals --close', () => {
  it('closes proposals with what closed them, and marks their lessons done', () => {
    const r = repo({ files: { 'docs/build-loop/lessons.md': '- 2026-12-01: Copy findings stayed open because no fix task owned them.\n- 2026-12-01: another lesson\n' } })
    saveProposals(r, 'r1', [proposal({ lesson: 'Copy findings stayed open because no fix task owned them.' }), proposal({ target: 'x' })], ['--commit'])
    const result = r.run('run.mjs', ['proposals', '--close', 'p1', '--by', 'https://github.com/example/loop/pull/3', '--commit'])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.deepEqual(result.json.closed, ['p1'])
    const [p1, p2] = readProposals(r)
    assert.equal(p1.status, 'closed')
    assert.equal(p1.closedBy, 'https://github.com/example/loop/pull/3')
    assert.equal(p2.status, 'open')
    const lessons = readFileSync(join(r.root, 'docs/build-loop/lessons.md'), 'utf8')
    assert.match(lessons, /^- \[done\] 2026-12-01: Copy findings/m)
    assert.match(lessons, /^- 2026-12-01: another lesson/m)
    assert.equal(r.git('status', '--porcelain'), '')
  })

  it('refuses an id it does not hold', () => {
    const r = repo()
    saveProposals(r, 'r1', [proposal()])
    const result = r.run('run.mjs', ['proposals', '--close', 'p7', '--by', 'x'])
    assert.equal(result.json?.ok, false)
    assert.match(result.json.reason, /p7/)
  })
})

// One copy of the loop: install.mjs records a hash per file, and a run refuses
// a copy that was changed by hand (review, finding 10: three copies differed
// by up to 129 lines, all saying version 2.0).
describe('run.mjs start and the install manifest', () => {
  const install = (r, files) => {
    const hashes = Object.fromEntries(files.map((f) => [f, existsSync(join(r.root, f)) ? loopFileHash(r.root, f) : sha256(f)]))
    r.write(MANIFEST, JSON.stringify({ source: { commit: 'abc1234def' }, files: hashes }))
    r.commit('install the loop')
  }

  it('refuses a copy whose loop files differ from the manifest or are missing, naming them', () => {
    const r = repo()
    install(r, ['scripts/loop/run.mjs', 'scripts/loop/checks.mjs', 'scripts/loop/gone.mjs'])
    r.write('scripts/loop/checks.mjs', `${readFileSync(join(r.root, 'scripts/loop/checks.mjs'), 'utf8')}\n// a local patch\n`)
    r.commit('patch checks')
    r.git('checkout', '-q', '-b', 'loop/s')
    const result = startRun(r)
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /scripts\/loop\/checks\.mjs/)
    assert.match(result.json.reason, /Missing: scripts\/loop\/gone\.mjs/)
    assert.match(result.json.reason, /abc1234/)
    assert.match(result.json.reason, /install\.mjs .*--force/)
    assert.match(result.json.reason, /install\.mjs --sync/)
    assert.equal(existsSync(join(r.root, '.loop/run.lock')), false)
  })

  it('runs when every loop file matches the manifest', () => {
    const r = repo()
    install(r, ['scripts/loop/run.mjs', 'scripts/loop/checks.mjs'])
    r.git('checkout', '-q', '-b', 'loop/s')
    const result = startRun(r)
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.deepEqual(result.json.warnings.filter((w) => /manifest/.test(w)), [])
  })

  it('warns, and still runs, when the copy has no manifest', () => {
    const r = repo()
    r.git('checkout', '-q', '-b', 'loop/s')
    const result = startRun(r)
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.ok(result.json.warnings.some((w) => /no \.claude\/build-loop\.manifest\.json/.test(w)), JSON.stringify(result.json.warnings))
  })
})
