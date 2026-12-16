#!/usr/bin/env node
// Copies the build loop into a repository, or checks a copy against what was
// installed.
//
//   node install.mjs /path/to/your/repo [--force]
//   node install.mjs /path/to/your/repo --check
//
// Copies the skills, agent types, workflow and scripts, adds the guard hook
// (for Bash and for every write tool) to the repo's .claude/settings.json,
// and adds .loop/, .claude/worktrees/ and graphify-out/ to its .gitignore. It
// never overwrites a file that already exists unless --force is given, and
// lists what it skipped. It records this repo's commit and a sha256 per file
// in .claude/build-loop.manifest.json; --check lists every file that differs
// from it, or is missing, and exits 1 when any does. When the settings have
// no rule for them yet, it denies reading the keys files and turns on the
// operating system sandbox. It writes no settings for the project: open
// Claude Code in the repo and ask it to set up the build loop.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MANIFEST, loopFileHash, manifestDrift } from './scripts/loop/lib/loop-config.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const target = args.find((a) => !a.startsWith('--'))
const root = target && resolve(target)
const force = args.includes('--force')
const check = args.includes('--check')
if (!root || !existsSync(join(root, '.git'))) {
  console.error('Usage: node install.mjs /path/to/a/git/repo [--force | --check]')
  process.exit(1)
}

if (check) {
  const drift = manifestDrift(root)
  if (!drift) {
    console.error(`${root} has no ${MANIFEST}: install the loop with node install.mjs ${target}.`)
    process.exit(1)
  }
  const { commit, changed, missing } = drift
  if (!changed.length && !missing.length) {
    console.info(`Every installed loop file matches the build loop at ${commit}.`)
    process.exit(0)
  }
  if (changed.length) console.error(`Differ from the build loop at ${commit}:\n${changed.map((f) => `  ${f}`).join('\n')}`)
  if (missing.length) console.error(`Missing:\n${missing.map((f) => `  ${f}`).join('\n')}`)
  console.error('Make loop changes in the build loop repo and install them again, so every copy stays the same.')
  process.exit(1)
}

const SOURCES = [
  '.claude/skills/build-loop',
  '.claude/skills/change-spec',
  '.claude/skills/question-research',
  '.claude/skills/screen-design',
  '.claude/skills/screen-verify',
  '.claude/skills/security-check',
  '.claude/skills/tests-judge',
  '.claude/skills/merge-approve',
  '.claude/agents',
  '.claude/workflows',
  'scripts/loop',
]

const files = (path) =>
  statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => files(join(path, name))) : [path]

const copied = []
const skipped = []
const hashes = {}
for (const source of SOURCES)
  for (const file of files(join(HERE, source))) {
    const rel = relative(HERE, file)
    hashes[rel] = loopFileHash(HERE, rel)
    const dest = join(root, rel)
    if (existsSync(dest) && !force) {
      skipped.push(rel)
      continue
    }
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(file, dest)
    copied.push(rel)
  }

const git = (...a) => {
  try {
    return execFileSync('git', ['-C', HERE, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}
const manifest = {
  note: 'Written by the build loop installer. node install.mjs <repo> --check lists every file that differs from this.',
  source: { commit: git('rev-parse', 'HEAD'), uncommitted: Boolean(git('status', '--porcelain', '--', ...SOURCES)) },
  installed: new Date().toISOString(),
  files: hashes,
}
mkdirSync(join(root, '.claude'), { recursive: true })
writeFileSync(join(root, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`)

const settingsPath = join(root, '.claude', 'settings.json')
const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {}
const before = JSON.stringify(settings)
const GUARD = 'node "$CLAUDE_PROJECT_DIR/scripts/loop/guard.mjs"'
settings.hooks ??= {}
settings.hooks.PreToolUse ??= []
// The guard reads Bash commands and the paths of every write tool.
const added = []
for (const matcher of ['Bash', 'Write|Edit|MultiEdit|NotebookEdit']) {
  const wired = settings.hooks.PreToolUse.some(
    (entry) => entry.matcher === matcher && (entry.hooks ?? []).some((h) => h.command === GUARD),
  )
  if (wired) continue
  settings.hooks.PreToolUse.push({ matcher, hooks: [{ type: 'command', command: GUARD }] })
  added.push(matcher)
}
const wired = !added.length

// Defaults the owner can change: no tool reads the keys files, and Bash runs
// in the operating system sandbox, which also takes these read rules. Added
// only where the settings say nothing yet.
const denied = []
settings.permissions ??= {}
settings.permissions.deny ??= []
for (const rule of ['Read(**/.dev.vars)', 'Read(**/.env)', 'Read(**/*.pem)'])
  if (!settings.permissions.deny.includes(rule)) {
    settings.permissions.deny.push(rule)
    denied.push(rule)
  }
// Dev servers and test browsers listen on localhost; git, gh and installs
// reach GitHub and npm. Any other host falls to the permission mode.
const sandboxed = settings.sandbox === undefined
if (sandboxed)
  settings.sandbox = {
    enabled: true,
    network: {
      allowLocalBinding: true,
      allowedDomains: [
        'localhost',
        '127.0.0.1',
        'github.com',
        'api.github.com',
        'githubusercontent.com',
        '*.githubusercontent.com',
        'registry.npmjs.org',
      ],
    },
  }

if (JSON.stringify(settings) !== before) {
  mkdirSync(dirname(settingsPath), { recursive: true })
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n')
}

const ignorePath = join(root, '.gitignore')
const ignore = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : ''
const missing = ['.loop/', '.claude/worktrees/', 'graphify-out/'].filter(
  (line) => !ignore.split('\n').some((l) => l.trim() === line || l.trim() === line.replace(/\/$/, '')),
)
if (missing.length)
  writeFileSync(ignorePath, `${ignore}${ignore && !ignore.endsWith('\n') ? '\n' : ''}\n# build loop\n${missing.join('\n')}\n`)

console.info(`Copied ${copied.length} files into ${root}.`)
if (skipped.length)
  console.info(`Skipped ${skipped.length} that already exist (pass --force to overwrite):\n${skipped.map((f) => `  ${f}`).join('\n')}`)
console.info(`Recorded the source commit and a hash per file in ${MANIFEST}; node install.mjs ${target} --check compares them.`)
console.info(
  wired
    ? 'The guard hook was already in .claude/settings.json.'
    : `Added the guard hook to .claude/settings.json for ${added.join(' and ')}.`,
)
if (denied.length) console.info(`Denied reading ${denied.join(', ')} in .claude/settings.json.`)
if (sandboxed)
  console.info(
    'Turned on the sandbox in .claude/settings.json: Bash runs in the operating system sandbox, and only localhost, GitHub and npm are reachable without asking. Add the hosts your installs and tests need to sandbox.network.allowedDomains.',
  )
if (missing.length) console.info(`Added ${missing.join(' and ')} to .gitignore.`)
console.info(`
Steps only you can take, once. The guard stops agents that drift; these stop
a command it can't see:
  1. Protect the base branch on GitHub: require a pull request and passing
     checks, and allow no force pushes or deletions. GitHub needs a paid plan
     for this on a private repo.
  2. Give the loop a token scoped to this one repo (a fine-grained token with
     contents and pull requests, no admin rights), not your own sign-in.
  3. Sign out of deploy and cloud tools (wrangler, vercel, fly, aws, gcloud)
     while a run works, so no agent can deploy or touch production.`)
console.info('\nNext: open Claude Code in the repo and say "set up the build loop".')
