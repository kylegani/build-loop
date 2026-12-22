// Reads the build loop's settings and the paths its scripts share. The
// defaults sit beside this file (loop.defaults.json); a project's own
// .claude/workflows/loop.config.json, written by the build-loop skill's setup,
// is laid over them key by key.
//
// A run works in its own git worktree, so two kinds of path exist:
//   - ROOT is the checkout this file sits in (the run's worktree during a
//     run). Run records, research, lessons and costs are files in it,
//     committed with the run's branch.
//   - LOOP_DIR sits beside the repository's shared .git, so the run lock,
//     the stop switches and the heavy lock hold across every worktree on the
//     machine: several runs work at once (lib/runs.mjs) and one heavy process
//     at a time, whichever checkout they started in.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { codeLiterals, parseShell } from './shell.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = join(HERE, '..', '..', '..')

function commonRoot() {
  try {
    const dir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return dirname(isAbsolute(dir) ? dir : resolve(ROOT, dir))
  } catch {
    return ROOT
  }
}

export const MAIN_ROOT = commonRoot()
export const LOOP_DIR = join(MAIN_ROOT, '.loop')
// Written only by copies of the loop from before runs could work side by side.
export const RUN_LOCK = join(LOOP_DIR, 'run.lock')
export const STOP_FILE = join(LOOP_DIR, 'stop')
export const HEAVY_LOCK = join(LOOP_DIR, 'heavy.lock')
export const WORKTREES_DIR = join(MAIN_ROOT, '.claude', 'worktrees')
export const LOOP_DOCS = join(ROOT, 'docs', 'build-loop')
export const RUNS_DIR = join(LOOP_DOCS, 'runs')
export const COSTS_FILE = join(LOOP_DOCS, 'costs.json')
export const LESSONS_FILE = join(LOOP_DOCS, 'lessons.md')
export const PROJECT_CONFIG = join(ROOT, '.claude', 'workflows', 'loop.config.json')

const strip = (raw) =>
  Object.fromEntries(
    Object.entries(raw).filter(([key]) => key !== 'note' && !key.endsWith('Why')),
  )

export function loopConfig() {
  const defaults = strip(JSON.parse(readFileSync(join(HERE, 'loop.defaults.json'), 'utf8')))
  const project = existsSync(PROJECT_CONFIG)
    ? strip(JSON.parse(readFileSync(PROJECT_CONFIG, 'utf8')))
    : {}
  // agents holds several numbers, so a project may set one and keep the rest.
  const agents = { ...strip(defaults.agents ?? {}), ...strip(project.agents ?? {}) }
  for (const window of ['fiveHour', 'weekly'])
    agents[window] = { ...defaults.agents?.[window], ...project.agents?.[window] }
  return { ...defaults, ...project, agents, configured: existsSync(PROJECT_CONFIG) }
}

// Words that only start another program: env assignments, shells, package
// managers and language runners. Taken off the front of a command and of a
// pattern alike, so `FOO=1 pnpm exec playwright test`, `npx playwright test`
// and `playwright test` all read as `playwright test`. bare() works on plain
// text, for a process's command line; the guard reads commands with
// parseShell (lib/shell.mjs) and strips the same words from each one.
const RUNNER =
  /^(\w+=\S*\s+|(sh|bash|zsh)\s+-c\s+["']?|(pnpm|npm|yarn|bun)\s+(exec|run|dlx|x)\s+|(pnpm|yarn|bun)\s+(?!add\b|install\b|remove\b)|npx\s+|bunx\s+|tsx\s+|node\s+|deno\s+run\s+(-\S+\s+)*|(uv|poetry|pipenv|hatch|pdm|rye)\s+run\s+|bundle\s+exec\s+|python3?\s+-m\s+|python3?\s+|\.\/)/

export function bare(command) {
  let text = command.trim()
  for (let previous = ''; previous !== text; ) {
    previous = text
    text = text.replace(RUNNER, '')
  }
  return text
}

const CASELESS = process.platform === 'darwin' || process.platform === 'win32'
const fold = (text) => (CASELESS ? text.toLowerCase() : text)
const base = (text) => text.replace(/\/+$/, '').split('/').pop()
const texts = (words) => words.map((w) => w.text)
const plainWord = (text) => ({ text, loose: text, dynamic: false, quoted: false })
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/
const KEYWORDS = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time', 'coproc'])

// Programs that run the rest of their words as a command. Returns the words
// of the command that really runs, or null when nothing runs (command -v).
function unwrap(words) {
  let w = words.slice()
  let viaXargs = false
  const skip = (valued = []) => {
    while (w.length && w[0].text.startsWith('-') && w[0].text !== '-') {
      const option = w.shift().text
      if (option === '--') break
      if (valued.includes(option)) w.shift()
    }
  }
  for (let n = 0; n < 32 && w.length; n++) {
    const t = w[0].text
    if (KEYWORDS.has(t) || ASSIGNMENT.test(t)) {
      w.shift()
      continue
    }
    const name = base(t)
    if (name === 'env') {
      w.shift()
      while (w.length && (w[0].text.startsWith('-') || ASSIGNMENT.test(w[0].text))) {
        const option = w.shift().text
        if (option === '-S' || option === '--split-string' || option.startsWith('--split-string=')) {
          const value = option.includes('=') ? option.slice(option.indexOf('=') + 1) : w.shift()?.text ?? ''
          w = [...(parseShell(value)[0]?.words ?? []), ...w]
          break
        }
        if (['-u', '--unset', '-C', '--chdir'].includes(option)) w.shift()
      }
    } else if (name === 'command' || name === 'builtin') {
      w.shift()
      if (w[0] && /^-[pvV]+$/.test(w[0].text)) {
        if (/[vV]/.test(w[0].text)) return null
        w.shift()
      }
    } else if (name === 'exec') {
      w.shift()
      skip(['-a'])
    } else if (name === 'nohup') {
      w.shift()
      skip()
    } else if (name === 'nice') {
      w.shift()
      skip(['-n', '--adjustment'])
    } else if (name === 'sudo' || name === 'doas') {
      w.shift()
      skip(['-u', '-g', '-C', '-h', '-p', '-U', '-r', '-t', '-D', '-R', '-T'])
    } else if (name === 'timeout') {
      w.shift()
      skip(['-s', '--signal', '-k', '--kill-after'])
      w.shift()
    } else if (name === 'stdbuf') {
      w.shift()
      skip(['-i', '-o', '-e'])
    } else if (name === 'caffeinate') {
      w.shift()
      skip(['-t', '-w'])
    } else if (name === 'xargs') {
      w.shift()
      skip(['-I', '-i', '-L', '-l', '-n', '-P', '-s', '-d', '-E', '-e', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--replace'])
      viaXargs = true
    } else break
  }
  return { words: w, viaXargs }
}

// Package managers and task runners in front of the program they start.
function runnerless(words) {
  let w = words.slice()
  for (let n = 0; n < 16 && w.length; n++) {
    const [x, y] = texts(w.slice(0, 2))
    const dropOptions = () => {
      while (w.length && w[0].text.startsWith('-')) w.shift()
    }
    if (ASSIGNMENT.test(x) || x === '--') w.shift()
    else if (/^(pnpm|npm|yarn|bun)$/.test(x) && /^(exec|run|run-script|dlx|x)$/.test(y ?? '')) {
      w.splice(0, 2)
      dropOptions()
    } else if (/^(pnpm|yarn|bun)$/.test(x) && y && !/^(add|install|i|remove|rm|uninstall)$/.test(y)) w.shift()
    else if (/^(npx|bunx|pnpx)$/.test(x)) {
      w.shift()
      dropOptions()
    } else if (/^(uv|poetry|pipenv|hatch|pdm|rye)$/.test(x) && y === 'run') w.splice(0, 2)
    else if (x === 'bundle' && y === 'exec') w.splice(0, 2)
    else break
  }
  return w
}

// The program a command runs with runners and language runners taken off,
// as bare() does for plain text.
function bareWords(words) {
  let w = runnerless(words)
  for (let n = 0; n < 8 && w.length; n++) {
    const [x, y] = texts(w.slice(0, 2))
    if (/^(node|tsx|ts-node)$/.test(base(x))) w = runnerless(w.slice(1))
    else if (x === 'deno' && y === 'run') {
      w = w.slice(2)
      while (w.length && w[0].text.startsWith('-')) w.shift()
    } else if (/^python[0-9.]*$/.test(base(x)) && y === '-m') w = runnerless(w.slice(2))
    else if (/^python[0-9.]*$/.test(base(x))) w = runnerless(w.slice(1))
    else break
  }
  if (w[0]?.text.startsWith('./')) w = [{ ...w[0], text: w[0].text.slice(2) }, ...w.slice(1)]
  return w
}

// git's own options before its subcommand (-C dir, -c key=value, --git-dir).
function gitParts(words) {
  const config = []
  let i = 1
  while (i < words.length) {
    const t = words[i].text
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--attr-source'].includes(t)) {
      if (t === '-c' || t === '--config-env') config.push(words[i + 1]?.text ?? '')
      i += 2
    } else if (/^--config-env=/.test(t)) {
      config.push(t.slice(13))
      i++
    } else if (/^-c./.test(t)) {
      config.push(t.slice(2))
      i++
    } else if (t.startsWith('-')) i++
    else break
  }
  return { sub: words[i]?.text ?? null, args: words.slice(i + 1), config }
}

function ghParts(words) {
  const rest = []
  for (let i = 1; i < words.length; i++) {
    const t = words[i].text
    if (t === '-R' || t === '--repo' || t === '--hostname') i++
    else if (!/^(--repo|--hostname)=/.test(t) && !/^-R./.test(t)) rest.push(words[i])
  }
  return rest
}

// A command's words as the patterns in the settings are written: runners
// off, git's and gh's own options off.
function plain(words) {
  const w = bareWords(words)
  if (!w.length) return []
  const name = base(w[0].text)
  if (name === 'git') {
    const { sub, args } = gitParts(w)
    return ['git', ...(sub ? [sub] : []), ...texts(args)]
  }
  if (name === 'gh') return ['gh', ...texts(ghParts(w))]
  return [w[0].text, ...texts(w.slice(1))]
}

/**
 * True when a command's words run a pattern from the settings, such as
 * "git push" or "scripts/loop/checks.mjs". The program must match (by name,
 * by path, or as the end of a longer path); the pattern's other words must
 * be the command's first plain words in order; an option in the pattern
 * (--hard) may sit anywhere among the command's words.
 */
function matches(argv, pattern) {
  const p = texts(bareWords(pattern.trim().split(/\s+/).map(plainWord)))
  if (!p.length || !argv.length) return false
  const head = argv[0].replace(/^\.\//, '')
  const first = p[0]
  if (!(head === first || (first.includes('/') ? head.endsWith(`/${first}`) : base(head) === first))) return false
  const rest = argv.slice(1)
  const positional = rest.filter((t) => !t.startsWith('-'))
  let k = 0
  for (const want of p.slice(1)) {
    if (want.startsWith('-')) {
      if (!rest.some((t) => t === want || t.startsWith(`${want}=`))) return false
    } else if (positional[k++] !== want) return false
  }
  return true
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish'])
const CODE_FLAGS = {
  js: ['-e', '--eval', '-p', '--print'],
  py: ['-c'],
  perl: ['-e', '-E'],
  ruby: ['-e'],
  php: ['-r'],
  osa: ['-e'],
}
const langOf = (name) =>
  /^(node|nodejs|bun|deno|tsx)$/.test(name)
    ? 'js'
    : /^python[0-9.]*$/.test(name)
      ? 'py'
      : { perl: 'perl', ruby: 'ruby', php: 'php', osascript: 'osa' }[name] ?? null
const SPAWNS =
  /child_process|\bexec(Sync|File|FileSync)?\s*\(|\bspawn(Sync)?\s*\(|\bfork\s*\(|subprocess|\bos\.(system|popen|exec\w*|spawn\w*)|\bsystem\s*\(|Popen|Bun\.(spawn|\$)|Deno\.(run|Command)|\bexeca\b|do shell script/
const WRITES =
  /writeFile|appendFile|createWriteStream|copyFile|\brename(Sync)?\s*\(|\bunlink|\brm(Sync)?\s*\(|symlink|\bopen\s*\([^)]*['"][wax+]|write_text|write_bytes|shutil\.|os\.(remove|rename|replace)/

/**
 * Reads a command line into what it runs. runs: every command that runs,
 * with wrappers (env, xargs, sudo, timeout) taken off, including those inside
 * $( ), backticks, sh -c, eval, heredocs fed to a shell, and the string
 * literals of node -e or python -c code that starts processes. cmds: every
 * command as written. texts: string literals of inline code, as words.
 * dynamic: a command built while the shell runs (sh -c "$X", eval "$(..)").
 * stdin: a shell or language runner reading its program from a pipe.
 */
export function analyse(command) {
  const r = { runs: [], cmds: [], texts: [], dynamic: false, stdin: false, deep: false }
  walk(parseShell(command), 0, r)
  return r
}

function walk(cmds, depth, r) {
  if (cmds.deep || depth > 6) r.deep = true
  if (depth > 6) return
  for (const cmd of cmds) visit(cmd, depth, r)
}

function visit(cmd, depth, r) {
  r.cmds.push(cmd)
  const u = unwrap(cmd.words)
  if (!u || !u.words.length) return
  r.runs.push({ words: u.words, cmd, viaXargs: u.viaXargs })
  const w = runnerless(u.words)
  if (!w.length) return
  const name = base(w[0].text)
  const inner = (text, dynamic) => {
    if (dynamic) r.dynamic = true
    walk(parseShell(text), depth + 1, r)
  }
  if (SHELLS.has(name)) {
    let i = 1
    let script = null
    let stdin = false
    for (; i < w.length; i++) {
      const t = w[i].text
      if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file'].includes(t)) i++
      else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
        script = w[i + 1] ?? plainWord('')
        break
      } else if (/^-[A-Za-z]*s[A-Za-z]*$/.test(t)) stdin = true
      else if (t === '--') {
        i++
        break
      } else if (!t.startsWith('-') && !t.startsWith('+')) break
    }
    if (script) inner(script.text, script.dynamic)
    else if (stdin || i >= w.length) {
      if (cmd.heredoc !== null) inner(cmd.heredoc, false)
      else if (cmd.piped || stdin) r.stdin = true
    }
    return
  }
  if (name === 'eval') {
    inner(texts(w.slice(1)).join(' '), w.slice(1).some((x) => x.dynamic))
    return
  }
  const lang = langOf(name)
  if (!lang) return
  let code = null
  let file = false
  for (let i = 1; i < w.length; i++) {
    const t = w[i].text
    const flags = CODE_FLAGS[lang]
    if (name === 'deno' && i === 1 && t === 'eval') {
      code = w[2] ?? plainWord('')
      break
    }
    if (flags.includes(t) || (lang === 'py' && /^-[A-Za-z]*c$/.test(t)) || ((lang === 'perl' || lang === 'ruby') && /^-[A-Za-z]*[eE]$/.test(t))) {
      code = w[i + 1] ?? plainWord('')
      break
    }
    const long = flags.find((f) => f.startsWith('--') && t.startsWith(`${f}=`))
    if (long) {
      code = { ...w[i], text: t.slice(long.length + 1) }
      break
    }
    if (t === '-') break
    if (!t.startsWith('-') || (lang === 'py' && t === '-m')) {
      file = true
      break
    }
    if (lang === 'js' && ['-r', '--require', '--import', '--loader', '-C', '--conditions'].includes(t)) i++
  }
  const scan = (source, dynamic) => {
    if (dynamic) r.dynamic = true
    const { literals, groups } = codeLiterals(source)
    const writes = WRITES.test(source)
    for (const text of literals)
      r.texts.push({ words: [text, ...text.split(/\s+/)].filter(Boolean).map(plainWord), writes })
    const spawns =
      SPAWNS.test(source) || ((lang === 'perl' || lang === 'ruby') && /`|\bqx\b/.test(source))
    if (spawns) for (const text of [...literals, ...groups]) walk(parseShell(text), depth + 1, r)
  }
  if (code) scan(code.text, code.dynamic)
  else if (!file) {
    if (cmd.heredoc !== null) scan(cmd.heredoc, false)
    else if (cmd.piped) r.stdin = true
  }
}

/** The programs a shell command runs, each as bare() reads it. */
export function segments(command) {
  return analyse(command).runs.map((run) => texts(bareWords(run.words)).join(' '))
}

const runsAny = (command, patterns) =>
  analyse(command).runs.some((run) => {
    const argv = plain(run.words)
    return patterns.some((pattern) => matches(argv, pattern))
  })

/**
 * True when a shell command runs a heavy program itself. A command that only
 * mentions one (grep "playwright test", cat scripts/loop/checks.mjs) is not
 * heavy: matching the text alone refuses read-only commands.
 */
export function invokesHeavy(command, config = loopConfig()) {
  return runsAny(command, config.heavyCommands)
}

/** True when a command runs something only the approver may run. */
export function invokesOutward(command, config = loopConfig()) {
  return runsAny(command, config.approverCommands)
}

/** The commands of a command line that run something only the approver may run, except those in `allowed`. */
export function outwardRuns(command, config = loopConfig(), allowed = []) {
  return analyse(command)
    .runs.map((run) => plain(run.words))
    .filter((argv) => config.approverCommands.some((p) => matches(argv, p)) && !allowed.some((p) => matches(argv, p)))
    .map((argv) => argv.join(' '))
}

/** True when a command line commits (git commit, however it is wrapped). */
export function invokesCommit(command) {
  return analyse(command).runs.some((run) => {
    const argv = plain(run.words)
    return argv[0] && base(argv[0]) === 'git' && argv[1] === 'commit'
  })
}

// git settings that can hide another command behind a harmless one.
const RISKY_GIT_CONFIG =
  /^(alias\.|core\.(hookspath|sshcommand|pager|editor|fsmonitor|askpass|gitproxy)|sequence\.editor|credential\.|url\..*\.(insteadof|pushinsteadof)|remote\..*\.(push|url|pushurl|receivepack|uploadpack)|branch\..*\.(merge|remote|pushremote)|push\.default|diff\..*\.(textconv|command)|filter\.|merge\..*\.driver|pager\.|gpg\.program)/i
const headsOf = (ref) => ref.replace(/^\+/, '').replace(/^refs\/heads\//, '').replace(/^heads\//, '')

function gitReason(words, branches, viaXargs) {
  const { sub, args, config } = gitParts(words)
  if (config.some((c) => RISKY_GIT_CONFIG.test(c))) return 'a git setting that can hide another command'
  if (!sub) return null
  const isBranch = (text) => branches.includes(headsOf(text))
  if (viaXargs && ['push', 'checkout', 'switch', 'branch', 'worktree', 'update-ref', 'symbolic-ref', 'reset'].includes(sub))
    return `git ${sub} with arguments read from stdin`
  if (sub === 'push') {
    const positional = []
    for (let i = 0; i < args.length; i++) {
      const t = args[i].text
      if (t === '--') {
        positional.push(...args.slice(i + 1))
        break
      }
      if (t.startsWith('--')) {
        const name = t.split('=')[0]
        if (/^--(force|force-with-lease|force-if-includes|delete|mirror|all|branches|prune|receive-pack|exec)$/.test(name))
          return `git push ${name}`
        if (['--repo', '--push-option'].includes(name) && !t.includes('=')) i++
      } else if (t.startsWith('-') && t.length > 1) {
        if (/[fd]/.test(t.slice(1))) return `git push ${t}`
        if (t.endsWith('o')) i++
      } else positional.push(args[i])
    }
    for (const ref of positional.slice(1)) {
      if (ref.dynamic) return 'a push to a branch only known when the shell runs'
      const t = ref.text
      if (t.startsWith('+')) return 'a force push'
      if (t.startsWith(':')) return 'a push that deletes a branch'
      const target = t.includes(':') ? t.slice(t.lastIndexOf(':') + 1) : t
      if (target.includes('*')) return 'a push to a pattern of branches'
      if (isBranch(target)) return `a push to ${headsOf(target)}`
    }
    return null
  }
  if (sub === 'checkout' || sub === 'switch') {
    for (const arg of args) {
      const t = arg.text
      if (t === '--') break
      if (arg.dynamic) return `git ${sub} to a branch only known when the shell runs`
      const value = t.startsWith('--') ? (t.includes('=') ? t.slice(t.indexOf('=') + 1) : '') : t.startsWith('-') ? t.slice(2) : t
      if (value && isBranch(value)) return `git ${sub} ${headsOf(value)}`
    }
    return null
  }
  if (sub === 'branch') {
    const reading = ['--merged', '--no-merged', '--contains', '--no-contains', '--points-at', '--list', '-l', '--sort', '--format']
    for (let i = 0; i < args.length; i++) {
      const t = args[i].text
      if (reading.includes(t)) {
        i++
        continue
      }
      if (reading.some((r) => t.startsWith(`${r}=`))) continue
      let value = t
      if (t === '-u' || t === '--set-upstream-to') value = args[++i]?.text ?? ''
      else if (t.startsWith('--set-upstream-to=')) value = t.slice(18)
      else if (t.startsWith('-')) continue
      else if (args[i].dynamic) return 'git branch on a branch only known when the shell runs'
      if (isBranch(value) || isBranch(value.replace(/^[^/]+\//, ''))) return `git branch on ${value}`
    }
    return null
  }
  if (sub === 'worktree' && args[0]?.text === 'add') {
    if (args.slice(1).some((a) => a.dynamic || isBranch(a.text))) return 'a worktree on a protected branch'
    return null
  }
  if (sub === 'update-ref' || sub === 'symbolic-ref') {
    if (args.some((a) => a.dynamic || (!a.text.startsWith('-') && isBranch(a.text)))) return `git ${sub} on a protected branch`
    return null
  }
  if (sub === 'config') {
    const reads = args.some((a) => /^(--get|--get-all|--get-regexp|--list|-l|--show-origin|--name-only)$/.test(a.text) || /^(get|list)$/.test(a.text))
    if (!reads && args.some((a) => RISKY_GIT_CONFIG.test(a.text))) return 'a git setting that can hide another command'
    return null
  }
  if (sub === 'credential' || sub.startsWith('credential-')) return 'git credentials'
  return null
}

function ghReason(words, branches) {
  const rest = ghParts(words)
  const [a, b] = texts(rest.slice(0, 2))
  const all = texts(rest)
  const has = (...names) => all.some((t) => names.includes(t.split('=')[0]))
  if (a === 'api') {
    let method = null
    let fields = false
    const valued = ['-H', '--header', '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview']
    for (let i = 1; i < all.length; i++) {
      const t = all[i]
      if (t === '-X' || t === '--method') method = all[++i] ?? ''
      else if (/^-X./.test(t)) method = t.slice(2)
      else if (t.startsWith('--method=')) method = t.slice(9)
      else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(t)) {
        fields = true
        i++
      } else if (/^(-f|-F).|^--(field|raw-field|input)=/.test(t)) fields = true
      else if (valued.includes(t)) i++
    }
    const endpoint = all.slice(1).find((t, k, list) => !t.startsWith('-') && !['-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', ...valued].includes(list[k - 1] ?? ''))
    if (endpoint === 'graphql') {
      if (all.some((t) => /\bmutation\b/.test(t)) || has('--input')) return 'a GitHub change through gh api graphql'
      return null
    }
    const verb = (method ?? (fields ? 'POST' : 'GET')).toUpperCase()
    if (verb !== 'GET' && verb !== 'HEAD') return `a GitHub ${verb} through gh api`
    return null
  }
  if (a === 'auth' && (b === 'token' || ['login', 'logout', 'refresh', 'setup-git', 'switch'].includes(b) || (b === 'status' && has('-t', '--show-token'))))
    return `gh auth ${b}`
  if ((a === 'secret' || a === 'variable') && ['set', 'delete', 'remove'].includes(b)) return `gh ${a} ${b}`
  if (a === 'repo' && ['delete', 'edit', 'rename', 'archive', 'unarchive', 'sync', 'deploy-key'].includes(b)) return `gh repo ${b}`
  if (a === 'release' && ['create', 'delete', 'edit', 'upload', 'delete-asset'].includes(b)) return `gh release ${b}`
  if (a === 'workflow' && ['enable', 'disable'].includes(b)) return `gh workflow ${b}`
  if ((a === 'extension' || a === 'ext') && ['install', 'upgrade', 'exec'].includes(b)) return `gh extension ${b}`
  if (a === 'alias' && ['set', 'import'].includes(b)) return 'gh alias'
  if (a === 'pr' && b === 'merge' && has('--admin')) return 'gh pr merge --admin'
  if (a === 'pr' && (b === 'create' || b === 'edit')) {
    for (let i = 2; i < all.length; i++) {
      const t = all[i]
      const value = t === '--base' || t === '-B' ? all[i + 1] : t.startsWith('--base=') ? t.slice(7) : null
      if (value && branches.includes(value)) return `a pull request into ${value}`
    }
  }
  return null
}

// Names of files that hold keys. A project adds its own with keyFiles.
const KEY_FILES = ['.dev.vars', '.dev.vars.*', '.env', '.env.*', '*.pem', '.git-credentials', '.netrc']
const TEMPLATE = /\.(example|sample|template|dist|defaults?)$/i
const KEY_SAMPLES = ['x', 'local', 'production', 'prod', 'staging', 'development', 'dev', 'test', 'preview', 'key', 'private']
export const keyFiles = (config = loopConfig()) => [...new Set([...KEY_FILES, ...(config.keyFiles ?? [])])]

function expandBraces(text, limit = 64) {
  const m = /\{([^{}]*,[^{}]*)\}/.exec(text)
  if (!m) return [text]
  return m[1]
    .split(',')
    .flatMap((alt) => expandBraces(text.slice(0, m.index) + alt + text.slice(m.index + m[0].length), limit))
    .slice(0, limit)
}

function globRegex(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2)
      if (end < 0) re += '\\['
      else {
        re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`
        i = end
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, CASELESS ? 'i' : '')
}

const isExactKey = (name, patterns) => !TEMPLATE.test(name) && patterns.some((p) => globRegex(p).test(name))

/**
 * True when a word names a file that holds keys: by its name, or by a
 * wildcard, a variable or a brace list that could stand for one. A word made
 * only of wildcards (*) is too broad to count as naming one.
 */
export function isKeyName(word, patterns, { quoted = true, dir = null } = {}) {
  const name = base(word)
  if (!name) return false
  const wild = /[*?[]/.test(name) || /\{[^}]*,[^}]*\}/.test(name)
  if (!wild) return isExactKey(name, patterns)
  if (!name.replace(/\[[^\]]*\]/g, '').replace(/[*?{},]/g, '')) return false
  const samples = patterns.flatMap((p) => (/[*?]/.test(p) ? KEY_SAMPLES.map((s) => p.replace(/[*?]/g, s)) : [p]))
  let present = []
  if (dir)
    try {
      present = readdirSync(dir).filter((f) => isExactKey(f, patterns))
    } catch {}
  return expandBraces(name).some((alt) => {
    const re = globRegex(alt)
    return [...samples, ...present].some((s) => re.test(s) && (quoted || alt[0] === '.' || s[0] !== '.'))
  })
}

const GREP = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'])
const KEY_SAFE = new Set(['ls', 'test', '[', '[[', 'stat'])

// Words of a search or listing that only leave a file out (--exclude=.dev.vars,
// -g '!.env', ':!.dev.vars', find -not -name ...) or are the search pattern.
function leftOut(w, name) {
  const skip = new Set()
  for (let i = 1; i < w.length; i++) {
    const t = w[i].text
    if (/^--(exclude|exclude-dir|ignore|ignore-dir)=/.test(t)) skip.add(w[i])
    else if (['--exclude', '--exclude-dir', '--ignore', '--ignore-dir'].includes(t)) skip.add(w[++i])
    else if (['-g', '--glob', '--iglob'].includes(t) && w[i + 1]?.text.startsWith('!')) skip.add(w[++i])
    else if (/^(--glob=|--iglob=|-g)!/.test(t)) skip.add(w[i])
    else if (/^:(!|\^|\(exclude\))/.test(t)) skip.add(w[i])
    else if ((t === '-not' || t === '!') && /^-(i?name|i?path|wholename)$/.test(w[i + 1]?.text ?? '')) {
      skip.add(w[i + 2])
      i += 2
    } else if (/^-(i?name|i?path)$/.test(t) && w[i + 2]?.text === '-prune') skip.add(w[++i])
  }
  const git = name === 'git' && gitParts(w).sub === 'grep'
  if (GREP.has(name) || git) {
    const start = git ? w.findIndex((x) => x.text === 'grep') + 1 : 1
    const valued = new Set(['-A', '-B', '-C', '-m', '-d', '-D', '-t', '-T', '-j', '-M', '-E', '--context', '--max-count', '--type', '--type-not', '--threads', '--max-depth', '--encoding', '--sort', '--sortr', '--type-add', '--max-columns', '--max-filesize'])
    if (name === 'rg') valued.add('-r').add('--replace').add('-g').add('--glob').add('--iglob')
    let pattern = false
    for (let i = start; i < w.length; i++) {
      const t = w[i].text
      if (t === '--') {
        if (!pattern && w[i + 1]) skip.add(w[i + 1])
        break
      }
      if (t === '-e' || t === '--regexp' || (/^-[A-Za-z]+e$/.test(t) && !t.startsWith('--'))) {
        skip.add(w[++i])
        pattern = true
      } else if (/^--regexp=|^-e./.test(t)) {
        skip.add(w[i])
        pattern = true
      } else if (t === '-f' || t === '--file') pattern = true
      else if (valued.has(t)) i++
      else if (!t.startsWith('-') && !pattern) {
        skip.add(w[i])
        pattern = true
      }
    }
  }
  return skip
}

// The parts of a word that could be a file name: the whole word, the value of
// --opt=value, each part of a:b, and a curl-style @file.
const nameParts = (loose) =>
  [loose, loose.slice(loose.lastIndexOf('=') + 1), ...loose.split(':')].map((p) => p.replace(/^[@<]/, '')).filter(Boolean)

function keyWord(cmd, patterns, ctx) {
  const u = unwrap(cmd.words)
  const w = u ? runnerless(u.words) : []
  const name = w[0] ? base(w[0].text) : ''
  const safe = KEY_SAFE.has(name) || (name === 'git' && gitParts(w).sub === 'check-ignore')
  const skip = w.length ? leftOut(w, name) : new Set()
  const words = safe ? [] : cmd.words.filter((x) => !skip.has(x))
  const targets = cmd.redirects.map((r) => r.target)
  for (const word of [...words, ...targets])
    for (const part of nameParts(word.loose)) {
      const dir = ctx.cwd ? resolve(ctx.cwd, part.includes('/') ? part.slice(0, part.lastIndexOf('/')) || '/' : '.') : null
      if (isKeyName(part, patterns, { quoted: word.quoted, dir })) return word.text
    }
  return null
}

// Files that hold keys under a folder, a few levels down, skipping
// dependencies and git's own folder.
function keyFilesUnder(root, patterns, found = [], depth = 0) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (found.length > 50) break
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      if (depth < 4 && !['node_modules', '.git', '.loop', 'graphify-out'].includes(entry.name)) keyFilesUnder(path, patterns, found, depth + 1)
    } else if (isExactKey(entry.name, patterns)) found.push(path)
  }
  return found
}

// A recursive search that reads every file under a folder reads the keys file
// too, unless it leaves it out. rg skips hidden and ignored files unless told
// not to, so it only counts with --hidden and --no-ignore (or -uu).
function searchesKeys(run, patterns, ctx) {
  if (!ctx.cwd) return null
  const w = runnerless(run.words)
  const name = w[0] ? base(w[0].text) : ''
  if (!['grep', 'egrep', 'fgrep', 'rg'].includes(name)) return null
  let recursive = name === 'rg'
  let hidden = false
  let ignored = false
  const roots = []
  const excludes = []
  const includes = []
  let pattern = false
  for (let i = 1; i < w.length; i++) {
    const t = w[i].text
    const value = () => (t.includes('=') ? t.slice(t.indexOf('=') + 1) : w[++i]?.text ?? '')
    if (t === '--') {
      roots.push(...w.slice(i + (pattern ? 1 : 2)))
      break
    }
    if (t.startsWith('--')) {
      const long = t.split('=')[0]
      if (long === '--recursive' || long === '--dereference-recursive') recursive = true
      else if (long === '--hidden') hidden = true
      else if (long.startsWith('--no-ignore')) ignored = true
      else if (long === '--exclude' || long === '--exclude-dir') excludes.push(value())
      else if (long === '--include') includes.push(value())
      else if (long === '--glob' || long === '--iglob') {
        const g = value()
        if (g.startsWith('!')) excludes.push(g.slice(1))
        else includes.push(g)
      } else if (long === '--type' && name === 'rg') includes.push(`*.${value()}`)
      else if (long === '--regexp' || long === '--file') {
        pattern = true
        if (!t.includes('=')) i++
      } else if (['--context', '--max-count', '--after-context', '--before-context', '--max-depth', '--threads', '--replace', '--encoding', '--sort', '--type-not', '--max-columns'].includes(long) && !t.includes('=')) i++
    } else if (t.startsWith('-') && t.length > 1) {
      const letters = t.slice(1)
      for (let j = 0; j < letters.length; j++) {
        const c = letters[j]
        if (name !== 'rg' && (c === 'r' || c === 'R')) recursive = true
        else if (name === 'rg' && c === 'u') {
          if (ignored) hidden = true
          ignored = true
        } else if (name === 'rg' && c === '.') hidden = true
        else if ('ABCmdDjMe'.includes(c) || (name === 'rg' ? 'gtTrf' : 'f').includes(c)) {
          const rest = letters.slice(j + 1) || w[++i]?.text || ''
          if (c === 'e' || c === 'f') pattern = true
          if (c === 'g') (rest.startsWith('!') ? excludes : includes).push(rest.replace(/^!/, ''))
          if (c === 't') includes.push(`*.${rest}`)
          break
        }
      }
    } else if (!pattern) pattern = true
    else roots.push(w[i])
  }
  if (!recursive || (name === 'rg' && !(hidden && ignored))) return null
  const folders = roots.length ? roots.map((r) => (r.dynamic ? '.' : r.text.replace(/^~(?=\/|$)/, ctx.home ?? '~'))) : ['.']
  for (const folder of folders)
    for (const file of keyFilesUnder(resolve(ctx.cwd, folder), patterns)) {
      const fileName = base(file)
      const kept = includes.length && !includes.some((g) => expandBraces(g).some((alt) => globRegex(alt).test(fileName)))
      const dropped = excludes.some((g) => expandBraces(g).some((alt) => globRegex(base(alt)).test(fileName) || file.split('/').includes(alt)))
      if (!kept && !dropped) return relative(ctx.cwd, file) || fileName
    }
  return null
}

/**
 * Why no loop agent may run a command, or null. It reads every command the
 * line runs (see analyse): a protected branch, a force push or deletion, git
 * settings that hide commands, gh calls that change GitHub or read its token,
 * the keys file, anything in forbiddenCommands or forbiddenPatterns, and any
 * command the guard can't read because it is built while the shell runs.
 * ctx.cwd lets a recursive search be checked against the files it would read.
 */
export function forbiddenReason(command, config = loopConfig(), ctx = {}) {
  const r = analyse(command)
  const branches = config.protectedBranches ?? []
  if (r.dynamic) return 'it runs a command built while the shell runs (eval, sh -c or inline code fed by $( ) or a variable), which the guard cannot read'
  if (r.stdin) return 'it pipes commands into a shell or a language runner, which the guard cannot read'
  if (r.deep) return 'it nests commands too deep for the guard to read'
  const patterns = keyFiles(config)
  for (const cmd of r.cmds) {
    const word = keyWord(cmd, patterns, ctx)
    if (word) return `it names a file that holds keys (${word})`
  }
  for (const text of r.texts)
    if (text.words.some((word) => isKeyName(word.text, patterns))) return 'its code names a file that holds keys'
  const regexes = (config.forbiddenPatterns ?? []).map((p) => new RegExp(`^(?:${p})`))
  for (const run of r.runs) {
    const argv = plain(run.words)
    if (!argv.length) continue
    const name = base(argv[0])
    const program = bareWords(run.words)
    const reason =
      (name === 'git' && gitReason(program, branches, run.viaXargs)) ||
      (name === 'gh' && ghReason(program, branches)) ||
      searchesKeys(run, patterns, ctx)
    if (reason) return reason.includes('/') || reason.startsWith('.') ? `it searches every file under a folder, keys file included (${reason})` : reason
    if (config.forbiddenCommands.some((p) => matches(argv, p))) return `${argv.slice(0, 3).join(' ')} is on the forbidden list`
    const lines = [argv.join(' '), texts(run.words).join(' ')]
    if (regexes.some((re) => lines.some((line) => re.test(line)))) return `${argv.slice(0, 3).join(' ')} matches a forbidden pattern`
  }
  return null
}

/** True when a command touches a protected branch, production, or anything no loop agent may run. */
export function invokesForbidden(command, config = loopConfig(), ctx = {}) {
  return Boolean(forbiddenReason(command, config, ctx))
}

// Where loop agents may write. A run works in its own worktree; the loop's
// own scripts, agent types, skills, settings, CI and the keys stay as the
// owner set them, whatever the role. The lock and stop files in .loop/ are
// the scripts' alone.
const CONTROL_FILES = new Set([
  'run.lock',
  'heavy.lock',
  'plan.lock',
  'merge.lock',
  'stop',
  'stops',
  'active',
  'agents',
  'usage.json',
  'pool.json',
  'graph-refresh.lock',
  'guard-debug',
  'guard.log',
])

/** A run's worktree, from its slug, else the checkout this file sits in. */
export function runWorktree(slug) {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug ?? '')) {
    const path = join(WORKTREES_DIR, `loop-${slug}`)
    if (existsSync(path)) return path
  }
  return ROOT
}

// A path with every link in the part that exists followed, so a link inside
// the worktree can't lead a write out of it.
function realish(path) {
  let dir = path
  const rest = []
  while (!existsSync(dir)) {
    const up = dirname(dir)
    if (up === dir) return path
    rest.unshift(basename(dir))
    dir = up
  }
  try {
    return join(realpathSync.native(dir), ...rest)
  } catch {
    return path
  }
}

// The path relative to root when it sits inside it, else null.
function within(path, root) {
  if (!root) return null
  for (const r of new Set([root, realish(root)])) {
    const rel = relative(fold(r), fold(path))
    if (rel === '' || !(rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel))) return rel
  }
  return null
}

const underPath = (rel, prefix) => {
  const p = fold(prefix).replace(/\/+$/, '')
  return rel === p || rel.startsWith(`${p}/`)
}

/** True when a path inside a checkout belongs to the loop or holds keys. */
export function protectedPath(rel, config = loopConfig()) {
  const parts = fold(rel).split(/[\\/]+/).filter(Boolean)
  if (parts.some((p) => p === '.claude' || p === '.github' || p === '.git')) return true
  if (parts[0] === 'scripts' && parts[1] === 'loop') return true
  if (parts.at(-1) === 'loop.config.json') return true
  if (parts.length && isExactKey(parts.at(-1), keyFiles(config))) return true
  return (config.protectedPaths ?? []).some((p) => underPath(parts.join('/'), p))
}

const PROTECTED_MESSAGE = (what) =>
  `A loop agent never changes ${what}: the loop's own scripts, agent types, skills, settings, CI and the keys stay as the owner set them. Say in your result what you needed changed, and the lead will decide.`

/**
 * Why a loop agent may not write a file with Write, Edit, MultiEdit or
 * NotebookEdit, or null. ctx: { cwd, worktree, mainRoot, loopDir, home }.
 * A role in writeScopes writes only under the paths listed for it there
 * (".loop/" stands for the worktree's .loop/ and the shared one); any other
 * role writes anywhere in the worktree but the loop's own files.
 */
export function writeRefusal(path, role, ctx, config = loopConfig()) {
  const name = String(role).replace(/^loop-/, '')
  if (typeof path !== 'string' || !path) return `A ${name} names the file it writes.`
  const scopes = config.writeScopes?.[role] ?? null
  const scopeMessage = `A ${name} writes only to ${scopes?.length ? scopes.join(' and ') : 'nothing: it changes no file'}.`
  const abs = resolve(ctx.cwd ?? ctx.worktree, path.replace(/^~(?=\/|$)/, ctx.home ?? '~'))
  for (const p of new Set([abs, realish(abs)])) {
    const shared = within(p, ctx.loopDir)
    if (shared !== null) {
      if (CONTROL_FILES.has(shared.split(/[\\/]/)[0])) return `The loop's own scripts keep ${p}; no agent writes it.`
      if (scopes && !scopes.includes('.loop/')) return scopeMessage
      continue
    }
    const rel = within(p, ctx.worktree)
    if (rel === null)
      return `A ${name} writes only inside the run's worktree (${ctx.worktree}) and its .loop/ folder, not ${p}.`
    if (protectedPath(rel, config)) return PROTECTED_MESSAGE(rel)
    if (scopes && !scopes.some((s) => (s === '.loop/' ? rel.split(/[\\/]/)[0] === '.loop' : underPath(rel, s)))) return scopeMessage
  }
  return null
}

// The files a command writes, as far as its words say: redirections, and
// the files of tee, cp, mv, rm, ln, sed -i and the like.
function writeTargets(run) {
  const w = runnerless(run.words)
  if (!w.length) return []
  const name = base(w[0].text)
  const args = w.slice(1)
  const free = args.filter((a) => !a.text.startsWith('-'))
  const after = (...flags) => args.flatMap((a, i) => (flags.includes(a.text) ? [args[i + 1]] : flags.some((f) => f.startsWith('--') && a.text.startsWith(`${f}=`)) ? [plainWord(a.text.slice(a.text.indexOf('=') + 1))] : [])).filter(Boolean)
  const removed = (words) => words.map((word) => ({ ...word, removes: true }))
  if (name === 'tee') return free
  if (['mv', 'rm', 'rmdir', 'unlink', 'shred'].includes(name)) return removed(free)
  if (['cp', 'install', 'rsync', 'ln', 'scp'].includes(name)) return [...free.slice(-1), ...after('-t', '--target-directory')]
  if (['truncate', 'touch', 'chmod', 'chown', 'chgrp', 'chflags', 'xattr', 'setfacl'].includes(name)) return free
  if (name === 'sed' || name === 'gsed') {
    if (!args.some((a) => (/^-[A-Za-z]*i/.test(a.text) && !a.text.startsWith('--')) || a.text.startsWith('--in-place'))) return []
    const files = free.filter((a) => a.text !== '')
    return args.some((a) => /^(-e|-f|--expression|--file)/.test(a.text)) ? files : files.slice(1)
  }
  if ((name === 'perl' || name === 'ruby') && args.some((a) => /^-[A-Za-z]*i/.test(a.text))) return free
  if (name === 'dd') return args.filter((a) => a.text.startsWith('of=')).map((a) => plainWord(a.text.slice(3)))
  if (name === 'curl') return after('-o', '--output')
  if (name === 'wget') return after('-O', '--output-document')
  if (name === 'git') {
    const { sub, args: rest } = gitParts(w)
    const paths = rest.filter((a) => !a.text.startsWith('-'))
    if (sub === 'rm' || sub === 'mv') return removed(paths)
    if (sub === 'checkout' || sub === 'restore') return paths
  }
  return []
}

/**
 * Why a loop agent may not run a shell command because of what it writes, or
 * null: a write into the loop's own files or the keys in the worktree, the
 * scripts' lock and stop files, the maintainer's checkout, or a settings file
 * in the home folder. Writes elsewhere (/tmp) pass.
 */
export function shellWriteRefusal(command, ctx, config = loopConfig()) {
  const r = analyse(command)
  const targets = []
  for (const cmd of r.cmds) for (const rd of cmd.redirects) if (['>', '>>', '<>'].includes(rd.op)) targets.push(rd.target)
  for (const run of r.runs) targets.push(...writeTargets(run))
  for (const text of r.texts) if (text.writes) targets.push(...text.words)
  for (const word of targets) {
    if (word.dynamic) continue
    const t = word.text.replace(/^~(?=\/|$)/, ctx.home ?? '~')
    if (!t || t.startsWith('/dev/')) continue
    const abs = resolve(ctx.cwd, t)
    for (const p of new Set([abs, realish(abs)])) {
      if (word.removes && (within(ctx.worktree, p) !== null || within(ctx.home, p) !== null))
        return `A loop agent never removes or replaces a folder that holds the worktree or the home folder (${t}).`
      const shared = within(p, ctx.loopDir)
      if (shared !== null) {
        if (CONTROL_FILES.has(shared.split(/[\\/]/)[0])) return `The loop's own scripts keep ${p}; no agent writes it.`
        continue
      }
      const rel = within(p, ctx.worktree)
      if (rel !== null) {
        if (protectedPath(rel, config)) return PROTECTED_MESSAGE(rel)
        continue
      }
      if (ctx.mainRoot && within(p, ctx.mainRoot) !== null)
        return `A loop agent writes only inside the run's worktree, never in the maintainer's checkout (${p}).`
      const home = within(p, ctx.home)
      if (home && home.startsWith('.')) return `A loop agent never changes settings in the home folder (${t}).`
    }
  }
  return null
}

// install.mjs records what it copied in this file of the target repo: the
// source repo's commit and a sha256 per file, so a copy that was edited by
// hand, or is out of date, shows up.
export const MANIFEST = '.claude/build-loop.manifest.json'

/**
 * The sha256 of one installed loop file. Setup adds the design-reference
 * tools it finds (mcp__...) to an agent type's tools line, so those are left
 * out of an agent file's hash.
 */
export function loopFileHash(root, rel) {
  let text = readFileSync(join(root, rel))
  if (/^\.claude\/agents\/.*\.md$/.test(rel))
    text = Buffer.from(
      text.toString('utf8').replace(/^(tools:.*)$/m, (line) =>
        line
          .split(',')
          .filter((t) => !t.trim().startsWith('mcp__'))
          .join(','),
      ),
    )
  return createHash('sha256').update(text).digest('hex')
}

/**
 * How a repo's copy of the loop differs from what install.mjs recorded:
 * { commit, changed, missing }, or null when it has no manifest.
 */
export function manifestDrift(root = ROOT) {
  const path = join(root, MANIFEST)
  if (!existsSync(path)) return null
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  const changed = []
  const missing = []
  for (const [rel, hash] of Object.entries(manifest.files ?? {})) {
    if (!existsSync(join(root, rel))) missing.push(rel)
    else if (loopFileHash(root, rel) !== hash) changed.push(rel)
  }
  return { commit: manifest.source?.commit ?? null, changed, missing }
}

/** True when a process's command line starts a server, a browser or a full build. */
export function isHeavy(command, config = loopConfig()) {
  return config.heavyCommands.some(
    (pattern) => command.includes(pattern) || command.includes(bare(pattern)),
  )
}

// Signal 0 asks whether a process exists without touching it. EPERM means it
// exists but this process may not signal it, which the macOS sandbox answers
// for every process it didn't start, so only ESRCH (no such process) is dead.
export function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}
