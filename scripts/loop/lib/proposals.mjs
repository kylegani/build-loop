// The retro's proposed changes to the loop, kept in docs/build-loop/proposals.json
// for the loop's maintainer (the loop-maintain skill in the build loop's own
// repo). Each one is typed, so it can become a check: what kind of check, the
// file it goes in, the problem, the agent label and words that show it, and
// the check that fails while the problem is there. Lessons stay prose in
// lessons.md; a proposal can name the lesson it turns into a check, and
// closing the proposal marks that lesson done, which takes it out of the
// lessons agents read.
//
// Five retros returned 37 proposals as plain sentences in the workflow's
// result, and none became a check (Minerva, first slice). "Every finding needs
// a fix task" was a lesson in all four passes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const KINDS = ['dry-run-case', 'script-check', 'guard-rule', 'setting', 'prompt']
const FIELDS = ['target', 'problem', 'evidence', 'check']

export const readProposals = (file) =>
  existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')).proposals ?? []) : []

export function writeProposals(file, proposals) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        note: 'Proposed changes to the build loop, from each run\'s retro. The loop-maintain skill in the build loop\'s repo turns open ones into checks; node scripts/loop/run.mjs proposals --close <ids> --by <pull request> closes them.',
        proposals,
      },
      null,
      2,
    )}\n`,
  )
}

/** What is wrong with each proposal, as "proposal N: ..." lines; empty when all are typed. */
export function problemsWith(proposals) {
  if (!Array.isArray(proposals)) return ['proposals must be a list']
  const out = []
  proposals.forEach((p, i) => {
    const n = `proposal ${i + 1}`
    if (!p || typeof p !== 'object') return out.push(`${n} is not an object`)
    if (!KINDS.includes(p.kind)) out.push(`${n} has kind ${JSON.stringify(p.kind)}, not one of ${KINDS.join(', ')}`)
    for (const f of FIELDS) if (typeof p[f] !== 'string' || !p[f].trim()) out.push(`${n} has no ${f}`)
  })
  return out
}

/** The proposals with ids, the run and the date added, after those already in the list. */
export function appended(list, proposals, { run, slug, date }) {
  let n = list.reduce((max, p) => Math.max(max, Number(String(p.id).replace(/^p/, '')) || 0), 0)
  const added = proposals.map((p) => ({
    id: `p${++n}`,
    run,
    slug,
    date,
    status: 'open',
    kind: p.kind,
    target: p.target,
    problem: p.problem,
    evidence: p.evidence,
    check: p.check,
    ...(p.lesson ? { lesson: p.lesson } : {}),
    ...(p.repeats ? { repeats: p.repeats } : {}),
  }))
  return { list: [...list, ...added], added }
}

const STOP = new Set(
  'about after again also because been before being both does each every from have here into just like more most much once only other over same should some such than that their them then there these they this those through under until very were what when where which while will with would your'.split(' '),
)
const words = (text) => new Set((String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 3 && !STOP.has(w)))

/** True when two problems share at least half their words (of four letters or more). */
export function sameProblem(a, b) {
  if (a.repeats === b.id || b.repeats === a.id) return true
  const x = words(a.problem)
  const y = words(b.problem)
  if (!x.size || !y.size) return false
  const shared = [...x].filter((w) => y.has(w)).length
  return shared / (x.size + y.size - shared) >= 0.5
}

/**
 * Problems that came back: groups of proposals for the same problem from two
 * or more runs, with at least one still open. A closed proposal counts, so a
 * problem that returns after its check was added shows up too. A run is its
 * run id and the date its proposals were saved, because every pass of one
 * slug has the same run id unless the lead passes another.
 */
export function repeated(list) {
  const parent = list.map((_, i) => i)
  const root = (i) => (parent[i] === i ? i : (parent[i] = root(parent[i])))
  for (let i = 0; i < list.length; i++)
    for (let j = i + 1; j < list.length; j++) if (sameProblem(list[i], list[j])) parent[root(j)] = root(i)
  const groups = new Map()
  list.forEach((p, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), p]))
  return [...groups.values()]
    .map((group) => ({ group, runs: new Set(group.map((p) => `${p.run}@${p.date}`)).size }))
    .filter(({ group, runs }) => runs > 1 && group.some((p) => p.status === 'open'))
    .map(({ group, runs }) => ({ ids: group.map((p) => p.id), runs, problem: group.at(-1).problem }))
}

/** The warning the preflight logs for each problem that came back. */
export const repeatWarnings = (list) =>
  repeated(list).map(
    ({ ids, runs, problem }) =>
      `Proposal ${ids.join(', ')} repeats across ${runs} runs: "${problem}" Make it a check in the build loop's own repo (the loop-maintain skill), not another lesson.`,
  )

/** The newest open proposals, short, for the retro to mark a repeat by id. */
export const openProposals = (list, max = 20) =>
  list
    .filter((p) => p.status === 'open')
    .slice(-max)
    .map((p) => ({ id: p.id, kind: p.kind, target: p.target, problem: String(p.problem).slice(0, 200) }))

/** lessons.md with each named lesson's line marked "- [done] ", and how many it marked. */
export function markLessonsDone(text, lessons) {
  let marked = 0
  const wanted = lessons.map((l) => String(l).trim().slice(0, 80)).filter(Boolean)
  const lines = text.split('\n').map((line) => {
    if (!line.startsWith('- ') || line.startsWith('- [done]')) return line
    if (!wanted.some((w) => line.includes(w))) return line
    marked += 1
    return `- [done] ${line.slice(2)}`
  })
  return { text: lines.join('\n'), marked }
}
