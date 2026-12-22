// A throwaway repository with several runs' worktrees, for the tests of runs
// that work side by side. The name keeps node --test from running it.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { mergeUsage } from './runs.mjs'
import { makeRepo } from './test-repo.mjs'

const MIN = 60_000
/** The status line's rate_limits with these percentages used. */
export const limits = (five, week, { fiveIn = 150, weekIn = 5000, now = Date.now() } = {}) => ({
  ...(five == null ? {} : { five_hour: { used_percentage: five, resets_at: (now + fiveIn * MIN) / 1000 } }),
  ...(week == null ? {} : { seven_day: { used_percentage: week, resets_at: (now + weekIn * MIN) / 1000 } }),
})

const repos = []
export const removeAll = () => repos.forEach((r) => r.remove())
export function setup(agents = {}) {
  const r = makeRepo({ config: { agents } })
  repos.push(r)
  // A run's worktree, made the first time a test uses it.
  const tree = (slug) => {
    const path = join(r.root, `.claude/worktrees/loop-${slug}`)
    if (!existsSync(path)) r.git('worktree', 'add', '-q', '-b', `loop/${slug}`, path)
    return path
  }
  const script = (slug, name, args, session = `session-${slug}`, input) => {
    const res = r.sh('node', [join(tree(slug), 'scripts/loop', name), ...args], {
      cwd: tree(slug),
      env: { ...r.env, CLAUDE_CODE_SESSION_ID: session },
      ...(input ? { input } : {}),
    })
    let json = null
    try {
      json = JSON.parse(res.stdout)
    } catch {
      // the test reads stdout itself
    }
    return { ...res, json }
  }
  const start = (slug, more = [], session) => script(slug, 'run.mjs', ['start', '--slug', slug, '--run', slug, ...more], session)
  const guard = (slug, id, { role = 'loop-builder', tool = 'Bash', tool_input = { command: 'ls' }, cwd = tree(slug), session = `session-${slug}`, ...more } = {}) =>
    r.sh('node', [join(r.root, 'scripts/loop/guard.mjs'), ...(role ? [role] : [])], {
      input: JSON.stringify({ session_id: session, agent_id: id, cwd, tool_name: tool, tool_input, ...more }),
    })
  const use = (five, week = 10) => r.write('.loop/usage.json', JSON.stringify(mergeUsage(null, limits(five, week, { now: Date.now() }), Date.now())))
  const file = (path) => join(r.root, '.loop', path)
  return { r, tree, script, start, guard, use, file }
}
