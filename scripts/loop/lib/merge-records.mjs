// Joins the loop's own record files when a run takes in the base branch. Every
// run adds to the end of costs.json, proposals.json and lessons.md, so two
// runs that work side by side always conflict there, and never about anything
// a person should decide. Each function takes the three versions of the file
// as text (the common ancestor, this branch's, the base branch's).
import { appended, markLessonsDone } from './proposals.mjs'

const parse = (text) => (text?.trim() ? JSON.parse(text) : {})
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const pretty = (value) => `${JSON.stringify(value, null, 2)}\n`

/** Every run once, by its id, in the order they ended. */
export function mergeCosts(_base, ours, theirs) {
  const runs = new Map()
  for (const r of [...(parse(theirs).runs ?? []), ...(parse(ours).runs ?? [])]) runs.set(r.run, r)
  return pretty({ ...parse(theirs), runs: [...runs.values()].sort((a, b) => String(a.at).localeCompare(String(b.at))) })
}

/**
 * The base branch's proposals, with what this branch closed closed too, then
 * the ones this branch added under new ids (both sides counted on from the
 * same number).
 */
export function mergeProposals(base, ours, theirs) {
  const before = new Map((parse(base).proposals ?? []).map((p) => [p.id, p]))
  const mine = parse(ours).proposals ?? []
  const kept = (parse(theirs).proposals ?? []).map((p) => {
    const old = before.get(p.id)
    const changed = old && mine.find((m) => m.id === p.id)
    return changed && !same(changed, old) && same(p, old) ? changed : p
  })
  const added = mine.filter((p) => !before.has(p.id))
  const ids = new Map()
  let list = kept
  for (const p of added) {
    const step = appended(list, [{ ...p, ...(ids.has(p.repeats) ? { repeats: ids.get(p.repeats) } : {}) }], p)
    ids.set(p.id, step.added[0].id)
    // appended() writes a new, open proposal; keep what else this one says.
    list = [...list, { ...p, ...step.added[0], status: p.status }]
  }
  return pretty({ ...parse(theirs), proposals: list })
}

/** The base branch's lessons, with this branch's done marks and its new lines at the end. */
export function mergeLessons(base, ours, theirs) {
  const had = new Set((base ?? '').split('\n'))
  const added = (ours ?? '').split('\n').filter((l) => l.trim() && !had.has(l))
  let text = theirs ?? ''
  const fresh = []
  for (const line of added) {
    if (text.split('\n').includes(line)) continue
    const plain = line.startsWith('- [done] ') ? `- ${line.slice(9)}` : null
    if (plain && text.split('\n').includes(plain)) text = markLessonsDone(text, [plain.slice(2)]).text
    else fresh.push(line)
  }
  return fresh.length ? `${text.trimEnd()}\n${fresh.join('\n')}\n` : text
}

export const RECORDS = {
  'docs/build-loop/costs.json': mergeCosts,
  'docs/build-loop/proposals.json': mergeProposals,
  'docs/build-loop/lessons.md': mergeLessons,
}
