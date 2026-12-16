#!/usr/bin/env node
// Prepared reading for one build loop task. Cuts what a builder needs into one
// file, so it reads that instead of exploring: the stack and the versions it
// must write for, the doc sections its areas need (`reading` in the
// settings), any extra sections the spec named, the decision of its research
// write-ups (never the sources), the readiness standard, the newest lessons,
// the files it owns with their sizes, and, when the code graph is on, what
// uses each of those files and what each imports. A builder's tokens are mostly
// context re-read on each turn, so a short start is the biggest saving there is.
//
//   node scripts/loop/context.mjs --task invoice-list --areas ui,data \
//     --sections "docs/design.md#Tables,CONTRIBUTING.md#Forms" \
//     --research docs/build-loop/research/invoices/invoice-list-1.md \
//     --files src/billing/invoice-list.tsx
//
// A section is "path#Heading": the heading whose text starts with "Heading",
// running to the next heading of the same or a higher level. A path with no
// "#" is the whole file. A path given in full (absolute, or starting with ~)
// is read as given; any other path is read from the worktree's root.
//
// Prints { ok: true, path, words }. A named doc, section or research write-up
// that doesn't exist fails the command with { ok: false, reason, missing }
// and exit code 1, so a builder never starts without the rules it was meant
// to read. --no-lessons leaves out the newest lessons, for a caller that
// sends them itself.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { HEAVY_LOCK, LESSONS_FILE, LOOP_DIR, ROOT, alive, loopConfig } from './lib/loop-config.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const task = (arg('task') ?? 'task').replace(/[^\w.-]/g, '')
const list = (value) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
// Design docs often sit outside the repo (~/projects/x/design/AGENTS.md).
// Joining the worktree's root onto those made every UI builder's reading say
// "(No file ...)" instead of the rules.
const full = (path) => {
  if (path === '~' || path.startsWith('~/')) return join(homedir(), path.slice(1))
  return isAbsolute(path) ? path : join(ROOT, path)
}
const read = (path) => readFileSync(full(path), 'utf8')
const config = loopConfig()
const missing = []

/** Markdown headings outside code fences, with their level and line. */
function headings(lines) {
  const found = []
  let fenced = false
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const m = !fenced && line.match(/^(#{1,4})\s+(.*)$/)
    if (m) found.push({ level: m[1].length, text: m[2].trim(), index })
  })
  return found
}

function cut(text, heading) {
  const lines = text.split('\n')
  const all = headings(lines)
  const at = all.findIndex((h) => h.text.toLowerCase().startsWith(heading.toLowerCase()))
  if (at === -1) return null
  const start = all[at]
  const end = all.slice(at + 1).find((h) => h.level <= start.level)
  return lines
    .slice(start.index, end ? end.index : undefined)
    .join('\n')
    .trim()
}

function section(ref) {
  const [path, heading] = ref.split('#')
  if (!existsSync(full(path)) || !statSync(full(path)).isFile()) {
    missing.push(`${path} doesn't exist (named as "${ref}")`)
    return ''
  }
  const text = read(path).replace(/^---\n[\s\S]*?\n---\n/, '')
  if (!heading) return `### ${path}\n\n${text.trim()}`
  const part = cut(text, heading)
  if (!part) missing.push(`no heading in ${path} starts with "${heading}"`)
  return part ? `### ${path}\n\n${part}` : ''
}

const refs = [
  ...new Set([
    ...list(arg('areas')).flatMap((area) => config.reading[area] ?? []),
    ...list(arg('sections')),
  ]),
]

const research = list(arg('research')).flatMap((path) => {
  if (existsSync(full(path))) return [`### ${path}`, '', read(path).split(/\n## Sources/)[0].trim(), '']
  missing.push(`the research write-up ${path} doesn't exist`)
  return []
})

const sectionsText = refs.map(section)
if (missing.length) {
  console.info(
    JSON.stringify(
      {
        ok: false,
        reason: `The prepared reading for task "${task}" names what isn't there: ${missing.join('; ')}. Fix the path or heading in the settings' reading, the task's sections or its research docs; nothing was written.`,
        missing,
      },
      null,
      2,
    ),
  )
  process.exit(1)
}

const lessons = !process.argv.includes('--no-lessons') && existsSync(LESSONS_FILE)
  ? readFileSync(LESSONS_FILE, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .slice(-20)
  : []

// The code graph (graphify, code only, built locally with tree-sitter). It
// tells a builder what its files touch and what touches them, which is most of
// what builders spent their turns searching for. A rebuild takes about 40
// seconds on a large repo, so it runs only when the graph is older than the
// branch's last commit, never beside a heavy process, and never twice at once.
const GRAPH = join(ROOT, 'graphify-out', 'graph.json')
const GRAPH_BUSY = join(LOOP_DIR, 'graph-refresh.lock')

function graphify(args, timeout = 60_000) {
  try {
    return execFileSync('graphify', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
    })
  } catch {
    return null
  }
}

function heavyRunning() {
  try {
    return alive(JSON.parse(readFileSync(HEAVY_LOCK, 'utf8')).pid)
  } catch {
    return false
  }
}

function refreshGraph() {
  let committed = 0
  try {
    committed = Number(execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: ROOT, encoding: 'utf8' }).trim()) * 1000
  } catch {
    return
  }
  const built = existsSync(GRAPH) ? statSync(GRAPH).mtimeMs : 0
  if (built >= committed || heavyRunning()) return
  if (existsSync(GRAPH_BUSY) && Date.now() - statSync(GRAPH_BUSY).mtimeMs < 10 * 60_000) return
  mkdirSync(LOOP_DIR, { recursive: true })
  writeFileSync(GRAPH_BUSY, String(process.pid))
  try {
    graphify(['extract', '.', '--code-only', '--no-cluster', '--max-workers', '4'], 300_000)
  } finally {
    rmSync(GRAPH_BUSY, { force: true })
  }
}

const linked = (output, pick) => [...new Set((output ?? '').split('\n').map(pick).filter(Boolean))]

function connections(path) {
  const users = linked(graphify(['affected', path, '--depth', '1']), (line) => {
    const m = line.match(/^- .+ \[[\w_]+\] (\S+?):L\d+$/)
    return m && m[1] !== path ? m[1] : null
  })
  const imports = linked(graphify(['explain', path, '--all']), (line) => {
    const m = line.match(/^\s+--> (.+?) \[(imports_from|imports)\]/)
    return m ? m[1] : null
  })
  if (!users.length && !imports.length) return []
  const cap = (items) =>
    items.length > 15 ? `${items.slice(0, 15).join(', ')} and ${items.length - 15} more` : items.join(', ')
  return [
    `### ${path}`,
    '',
    ...(users.length ? [`- Used by (${users.length}): ${cap(users)}`] : []),
    ...(imports.length ? [`- Imports: ${cap(imports)}`] : []),
    '',
  ]
}

const owned = list(arg('files')).filter((path) => existsSync(full(path)) && statSync(full(path)).isFile())
const graphOn = config.graph !== false && owned.length > 0 && graphify(['--version'], 10_000) !== null
if (graphOn) refreshGraph()
const graphed = graphOn && existsSync(GRAPH) ? owned.flatMap(connections) : []

const sizes = list(arg('files')).flatMap((path) => {
  if (!existsSync(full(path))) return [`- ${path} (new)`]
  if (statSync(full(path)).isDirectory()) return [`- ${path}/ (${readdirSync(full(path)).length} entries)`]
  return [`- ${path} (${read(path).split('\n').length} lines)`]
})

const stack = config.stack ?? {}
const dependencies = (stack.dependencies ?? []).map(
  (d) => `- ${d.name} ${d.version ?? ''}${d.docs ? ` (${d.docs})` : ''}`.trimEnd(),
)

const parts = [
  `# Prepared reading for task "${task}"`,
  '',
  'Written by scripts/loop/context.mjs. Read this instead of the full docs; open other files only when the task needs them, by line range.',
  '',
  '## Files you own',
  '',
  ...sizes,
  '',
  ...(graphed.length
    ? [
        '## How your files connect',
        '',
        'From the code graph of this branch. Check what uses a file before changing what it exports. Ask the graph before searching wide: `graphify affected <file or Symbol> --depth 1` (what depends on it), `graphify explain <Symbol>` (its connections), `graphify path "A" "B"`. It is code only and lags your own uncommitted edits.',
        '',
        ...graphed,
      ]
    : []),
  ...(stack.summary || dependencies.length
    ? [
        '## The stack',
        '',
        ...(stack.summary ? [stack.summary, ''] : []),
        'Write for these versions and follow their own conventions. When unsure how a version does something, check its official docs rather than memory.',
        '',
        ...dependencies,
        '',
      ]
    : []),
  ...(config.projectDocs.length
    ? [
        '## The project rules',
        '',
        `These files are the law: ${config.projectDocs.join(', ')}. Open them by heading when your task touches what they cover.`,
        '',
      ]
    : []),
  '## The docs your task needs',
  '',
  ...(refs.length ? sectionsText.map((text) => text + '\n') : ['(None named for these areas.)', '']),
  ...(research.length
    ? [
        '## Research decisions',
        '',
        'Follow these. The sources behind them are in the same files, under Sources, if you need to check one.',
        '',
        ...research,
      ]
    : []),
  '## Readiness standard',
  '',
  existsSync(full(config.readiness)) ? read(config.readiness).trim() : `(No ${config.readiness} yet.)`,
  '',
  ...(lessons.length ? ['## Lessons from earlier runs', '', ...lessons, ''] : []),
]
const text = parts.join('\n')
const dir = join(LOOP_DIR, 'context')
mkdirSync(dir, { recursive: true })
const path = join(dir, `${task}.md`)
writeFileSync(path, text)
console.info(JSON.stringify({ ok: true, path, words: text.split(/\s+/).length }))
