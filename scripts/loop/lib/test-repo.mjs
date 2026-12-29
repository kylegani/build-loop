// A throwaway git repository with the loop's scripts copied in, for the
// scripts' own tests. The scripts find their checkout from where they sit, so
// a copy run inside the fixture reads the fixture's settings and writes its
// records there, never in the repo under test.
//
//   const repo = makeRepo({ config: { baseBranch: 'main' }, files: { 'a.txt': 'x' } })
//   repo.run('run.mjs', ['state', '--slug', 's', '--json', '{}'])  -> { status, stdout, stderr, json }
//   repo.git('status', '--porcelain')                              -> stdout, trimmed
//   repo.write('b.txt', 'y'); repo.commit('add b')
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..')

/** git and the scripts, cut off from the machine's own git settings and hooks. */
export function testEnv(extra = {}) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Loop Test',
    GIT_AUTHOR_EMAIL: 'loop-test@example.com',
    GIT_COMMITTER_NAME: 'Loop Test',
    GIT_COMMITTER_EMAIL: 'loop-test@example.com',
    ...extra,
  }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'LOOP_HEAVY_LOCK_PARENT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_PID'])
    if (!(key in extra)) delete env[key]
  return env
}

export function makeRepo({ config = {}, files = {}, env = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loop-test-')))
  const runEnv = testEnv(env)
  const sh = (cmd, args, options = {}) => {
    const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', env: runEnv, ...options })
    return { status: r.status ?? 1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() }
  }
  const git = (...args) => {
    const r = sh('git', args)
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout
  }
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const commit = (message) => {
    git('add', '-A')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  const run = (script, args = [], options = {}) => {
    const r = sh('node', [join(root, 'scripts/loop', script), ...args], options)
    let json = null
    try {
      json = JSON.parse(r.stdout)
    } catch {
      // not JSON; the test reads stdout itself
    }
    return { ...r, json }
  }

  git('init', '-q', '-b', 'main')
  cpSync(SCRIPTS, join(root, 'scripts/loop'), { recursive: true })
  write('.gitignore', '.loop/\nnode_modules/\n')
  // No test looks at this machine's processes: run.mjs finish stops some of
  // those it finds, so ps and lsof print only what a test wrote for them in
  // .loop/bin/ps.txt and lsof.txt, and nothing otherwise.
  const standIns = join(root, '.loop/bin')
  for (const name of ['ps', 'lsof']) {
    write(`.loop/bin/${name}`, `#!/bin/sh\necho "$@" >> '${standIns}/${name}.asked'\ncat '${standIns}/${name}.txt' 2>/dev/null\nexit 0\n`)
    chmodSync(join(standIns, name), 0o755)
  }
  runEnv.PATH = `${standIns}:${runEnv.PATH}`
  // A test's run keeps no Mac awake unless the test is about that.
  write('.claude/workflows/loop.config.json', JSON.stringify({ keepAwake: false, ...config }, null, 2))
  for (const [path, text] of Object.entries(files)) write(path, text)
  commit('start')
  return { root, env: runEnv, sh, git, write, commit, run, remove: () => rmSync(root, { recursive: true, force: true }) }
}
