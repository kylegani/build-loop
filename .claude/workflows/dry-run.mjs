// Dry run of the build loop with stub agents: no tokens, a few milliseconds.
// Each scenario runs the real build-loop.js with agents that return canned
// results, and checks one behaviour: the agent cap, waves and dependencies,
// previews, research (one researcher a task), follow-ups and their models,
// partial builds, the stop switch, the budget read from the state save,
// the run lock, audit mode, script checks before gates, CI on the pushed
// commit before any gate, the fix round (pass worked out in code, planned fix
// tasks, fixed only when a commit touched the file, exact rechecks), the
// spec's decisions before building, runner output and payload checksums,
// quoting, the approver's merge and hand-back rules (a certain hand-back by
// script), teardown on every exit, the owner flow, the task graph passed as
// args, the four gates and what a later pass reads, a gate that returns
// nothing, what every prompt carries, and fixers merged into a few groups.
// Run it after every change to build-loop.js (scripts/loop/self-check.mjs does):
//   node .claude/workflows/dry-run.mjs
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { APPROVED, SETTINGS, START, built, finding, hashed, runLoop } from './dry-run-stubs.mjs'

const task = (id, more = {}) => ({
  id,
  title: id,
  brief: id,
  files: [`src/${id}`],
  dependsOn: [],
  areas: ['ui'],
  acceptance: ['a'],
  ui: true,
  readiness: 'bounded',
  ...more,
})
const failures = []
const check = (name, ok) => {
  console.info(`${ok ? 'pass' : 'FAIL'}  ${name}`)
  if (!ok) failures.push(name)
}
const VERIFY = ['build', 'verify']
const ALL = ['build', 'verify', 'document', 'approve']
const withSettings = (more) => ({ start: { ...START, config: { ...SETTINGS, ...more } } })
// A certain hand-back is written by the loop and posted by script, with no approver agent.
const handback = (r) => (!r.calls.some((c) => /^approve/.test(c)) && r.prompts['control:handback-save']) || ''

{
  const r = await runLoop({
    goal: 'g',
    stages: ['build', 'verify', 'document'],
    tasks: ['a', 'b', 'c', 'd'].map((id) => task(id)).concat(task('e', { dependsOn: ['a', 'b', 'c', 'd'] })),
  })
  check('without a limit on usage, never more agents at once than agents.maxPerRun', r.peak > 2 && r.peak <= SETTINGS.agents.maxPerRun)
  check('e builds after a to d', r.calls.indexOf('build:e') > r.calls.indexOf('build:d'))
  check('teardown runs', r.calls.includes('control:finish'))
  check('the access gate runs', r.calls.includes('gate:access'))
  check(
    'every wave is checked and committed by an integrator',
    r.calls.filter((c) => c.startsWith('integrate:wave-')).length >= 2 && /commit/.test(r.prompts['integrate:wave-1']),
  )
  check('the base branch comes from the settings', /origin\/develop/.test(r.prompts['integrate:wave-1']))
  check('the owner is named from the settings', /Sam/.test(r.prompts['build:a']))
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] })
  const firstGate = r.calls.findIndex((c) => c.startsWith('gate:'))
  check(
    'scripts run, then CI, then the gate agents',
    r.calls.indexOf('control:checks') < r.calls.indexOf('control:verify-pr') && r.calls.indexOf('control:verify-ci-1') < firstGate,
  )
  check('the api gate is skipped when no task touches the API', !r.calls.includes('gate:api'))
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, withSettings({ ci: { provider: 'none' } }))
  check(
    'with CI off, nothing is pushed and the tests gate runs the tests itself',
    !r.calls.some((c) => /-pr$|-ci-\d+$|matrix/.test(c)) && /CI is off/.test(r.prompts['gate:tests']),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, withSettings({ screens: null }))
  check('a project with no screens runs no UI gate', !r.calls.includes('gate:ui'))
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a', { areas: ['api'], ui: false })] })
  check(
    "the API checks join the access gate when a task touches the API, and the ui gate doesn't run without a screen",
    !r.calls.includes('gate:api') && /removed or renamed field/.test(r.prompts['gate:access'] || '') && !r.calls.includes('gate:ui'),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a', { projects: ['billing'] })] }, { missing: ['billing'] })
  check("a touched test suite CI doesn't run reaches the tests gate", /billing/.test(r.prompts['gate:tests']))
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { ci: 'pending' })
  check(
    'CI is waited on in pieces, and the gates never start without its result',
    r.calls.filter((c) => /^control:verify-ci-\d+$/.test(c)).length === 9 &&
      r.logs.some((m) => /Verify stopped before the gates: CI had no result/.test(m)) &&
      !r.calls.some((c) => c.startsWith('gate:')),
  )
}
{
  // ship.mjs refused every push while the state file was uncommitted, the run
  // carried on with CI as "error", and the tests gate reported that CI never ran
  // (Minerva, first slice, all four passes).
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { prFails: 'The worktree has uncommitted changes; the integrator commits before a push' },
  )
  check(
    'a push that fails stops Verify with its reason, and no gate starts',
    !r.calls.some((c) => c.startsWith('gate:') || c.startsWith('fix:')) &&
      r.logs.some((m) => /Verify stopped before the gates: .*uncommitted changes/.test(m)) &&
      /uncommitted changes/.test(r.out.verifyStopped || ''),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { failGate: 'gate:ui', prFails: 'git push failed: rejected', prFailsOn: 'fix-r1-pr' },
  )
  check(
    'a push that fails after the fix round skips the rechecks and leaves the gate failing',
    !r.calls.some((c) => c.startsWith('recheck:')) &&
      r.logs.some((m) => /Rechecks skipped after fix round 1: The branch was not pushed: git push failed/.test(m)) &&
      r.out.gates.some((g) => g.gate === 'ui' && !g.pass),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { ciSha: (n) => (n === 1 ? 'c0' : 'c1') })
  const firstGate = r.calls.findIndex((c) => c.startsWith('gate:'))
  check(
    'a CI result for an older commit is waited past until CI reports on the pushed one',
    r.calls.indexOf('control:verify-ci-2') > -1 && r.calls.indexOf('control:verify-ci-2') < firstGate && r.out.ci.sha === 'c1',
  )
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { checksFail: 'once' })
  check(
    'a failing script check goes straight to a fixer, with no gate agent for it',
    r.calls.includes('fix:r1-1') && !r.calls.some((c) => c.startsWith('recheck:')) && /error TS2322/.test(r.prompts['fix:r1-1']),
  )
  check('after the fix the checks and CI run again', r.calls.includes('control:checks-r1') && r.calls.includes('control:fix-r1-pr'))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('shell', { designRisk: true }), task('list')] })
  check('a risky task is built and previewed before anything else', r.calls.indexOf('preview:shell') < r.calls.indexOf('build:list'))
}
{
  const r = await runLoop({
    goal: 'g',
    stages: ['build'],
    tasks: [
      task('helper'),
      task('index'),
      task('other'),
      task('pattern', { designRisk: true, dependsOn: ['helper', 'index'] }),
      task('copy', { dependsOn: ['pattern'] }),
    ],
  })
  check(
    "a risky task's prerequisites build first, then it is previewed, then the rest",
    r.calls.includes('build:helper') &&
      r.calls.indexOf('preview:pattern') > r.calls.indexOf('build:index') &&
      r.calls.indexOf('preview:pattern') < r.calls.indexOf('build:copy') &&
      r.calls.indexOf('preview:pattern') < r.calls.indexOf('build:other'),
  )
}
{
  const r = await runLoop({
    goal: 'g',
    stages: ['research', 'build'],
    tasks: [task('a', { research: [{ kind: 'design', question: 'q' }, { kind: 'convention', question: 'q2' }] })],
  })
  check(
    "a task's research questions are answered before it builds",
    r.calls.indexOf('research:a') > -1 && r.calls.indexOf('research:a') < r.calls.indexOf('build:a'),
  )
  check(
    'framework conventions come from the official docs for the installed version',
    /official documentation/.test(r.prompts['research:a']) && /version this repo has installed/.test(r.prompts['research:a']),
  )
  check(
    'design research without reference tools falls back to web search',
    /web search for real, shipped products/.test(r.prompts['research:a']),
  )
  check(
    'a builder reads its research decisions',
    /--research docs\/build-loop\/research\/x\/a\.md /.test(r.prompts['build:a']),
  )
}
{
  // 14 research questions in Minerva's first feature meant 14 researchers, each
  // re-reading the same task (review, DELETE OR MERGE).
  const research = [
    { kind: 'convention', question: 'How does the router do redirects?' },
    { kind: 'vendor', question: 'What does the mail API return on a bounce?' },
    { kind: 'practice', question: 'How long should a code last?' },
  ]
  const r = await runLoop({ goal: 'g', stages: ['research', 'build'], tasks: [task('a', { research })] })
  const p = r.prompts['research:a'] || ''
  check(
    'a task gets one researcher for at most two questions, and the dropped one is logged',
    r.calls.filter((c) => c.startsWith('research:')).length === 1 &&
      /router do redirects/.test(p) &&
      /bounce/.test(p) &&
      !/How long should a code last/.test(p) &&
      r.logs.some((m) => /a: 3 research questions; only the first two are answered/.test(m)) &&
      /--research docs\/build-loop\/research\/x\/a\.md /.test(r.prompts['build:a'] || ''),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['research'], tasks: [task('a', { research: [{ kind: 'design', question: 'q' }] })] },
    withSettings({ design: { referenceTools: ['mcp__refs__search_screens'] } }),
  )
  check('design research uses the reference tools the machine has', /mcp__refs__search_screens/.test(r.prompts['research:a']))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [] })
  check('a build with nothing to build stops before any agent works', r.error && !r.calls.some((c) => c.startsWith('build:')))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a'), task('b')] },
    { build: { a: () => built('a', { followUps: [{ file: 'elsewhere.ts', change: 'rename x' }] }) } },
  )
  check('a follow-up in an unowned file becomes a task', r.calls.includes('build:follow-1'))
}
{
  const fu = [
    { file: 'lib/x.ts', change: 'rename' },
    { file: 'lib/x.ts', change: 'retype' },
    { file: 'lib/y.ts', change: 'add' },
    { file: 'CONTRIBUTING.md', change: 'record the rule' },
    { file: 'lib/z.ts', change: 'Optional: tidy' },
  ]
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { build: { a: () => built('a', { followUps: fu }) } })
  check(
    'follow-ups group by folder, docs go to Document, optional ones are notes',
    r.calls.filter((c) => c.startsWith('build:follow')).length === 1 &&
      r.out.docFollowUps.length === 1 &&
      r.out.optionalFollowUps.length === 1,
  )
}
{
  const fu = [{ file: 'tests/x.spec.ts', change: 'Tests gate: run the e2e spec with --repeat-each=3' }]
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { build: { a: () => built('a', { followUps: fu }) } })
  check(
    "a follow-up that asks for a gate's measurement goes to that gate, not a builder",
    !r.calls.some((c) => c.startsWith('build:follow')) && /repeat-each/.test(r.prompts['gate:tests']),
  )
}
{
  let tries = 0
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a')] },
    { build: { a: () => (++tries === 1 ? built('a', { status: 'partial', notes: 'half' }) : built('a')) } },
  )
  check('a partial task is tried again', r.calls.filter((c) => c === 'build:a').length === 2)
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a')] },
    { build: { a: () => built('a', { status: 'partial', notes: 'again' }) } },
  )
  check(
    'a task that keeps stopping is tried twice, then blocked',
    r.calls.filter((c) => c === 'build:a').length === 2 && r.logs.some((m) => m.startsWith('Blocked tasks: a')),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a'), task('b'), task('c', { dependsOn: ['a'] })] },
    { build: { a: () => built('a', { status: 'blocked', notes: 'waits on a decision' }) } },
  )
  check(
    'blocked work leaves the gates to check what was built',
    r.calls.some((c) => c.startsWith('gate:')) &&
      !r.calls.includes('build:c') &&
      r.logs.some((m) => m.startsWith('Verify runs without the blocked work: a, c')),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a'), task('b', { dependsOn: ['a'] })] }, { stopAfterFirstWave: true })
  check(
    'a stop ends the build and skips verify and approval',
    !r.calls.includes('build:b') &&
      !r.calls.some((c) => c.startsWith('gate:') || c.startsWith('approve')) &&
      r.calls.includes('control:finish'),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a'), task('b'), task('c', { dependsOn: ['a'] })] },
    { spent: 99e6, ...withSettings({ budgetTokens: 40e6 }) },
  )
  check(
    'real spend over budget pauses the build after a wave and leaves verify for later',
    r.calls.includes('build:a') && r.calls.includes('build:b') && !r.calls.includes('build:c') && !r.calls.some((c) => c.startsWith('gate:')),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: ['a', 'b', 'c'].map((id) => task(id)) },
    { start: { ...START, config: { ...SETTINGS, budgetTokens: 40e6 }, estimate: { tokens: 999e6, overBudget: true } } },
  )
  check(
    'a gloomy forecast alone never cuts the build short',
    r.calls.filter((c) => /^build:[abc]$/.test(c)).length === 3 && r.calls.some((c) => c.startsWith('gate:')),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a')] },
    { build: { a: () => built('a', { followUps: [{ file: 'docs/design.md', change: '13px or 14px?', decision: true }] }) } },
  )
  check(
    'a follow-up that needs a decision goes to the lead, not a builder',
    !r.calls.some((c) => c.startsWith('build:follow')) && r.out.decisions.length === 1,
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a'), task('b')] }, { start: { ...START, done: ['a'] } })
  check('a task done in an earlier run is skipped', !r.calls.includes('build:a') && r.calls.includes('build:b'))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('b', { dependsOn: ['a'] })] }, { start: { ...START, done: ['a'] } })
  check('a dependency an earlier run finished counts as met', !r.error && r.calls.includes('build:b'))
}
{
  const r = await runLoop({ goal: 'g', tasks: [task('a')] }, { start: { ok: false, reason: 'held' } })
  check('a held run lock stops the run before any work', r.error && !r.calls.some((c) => c.startsWith('build:')))
}
{
  const r = await runLoop({ goal: 'g', stages: ['audit'] })
  check(
    'audit mode reviews three lenses and plans',
    ['audit:scale', 'audit:access', 'audit:integrity', 'audit:plan'].every((l) => r.calls.includes(l)),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { failGate: 'gate:ui' })
  check(
    "a failed gate's findings go to a fixer, then only a recheck of what it listed",
    r.calls.includes('fix:r1-1') &&
      r.calls.includes('recheck:ui') &&
      r.calls.filter((c) => c === 'gate:ui').length === 1 &&
      !r.calls.includes('recheck:tests'),
  )
  check("a recheck's new problems elsewhere become follow-ups", (r.out.gateFollowUps || []).length === 1)
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { stuckGate: 'gate:ui' })
  check(
    'one fix round, then the lead',
    r.out.fixRounds === 1 && r.calls.filter((c) => c === 'recheck:ui').length === 1 && r.logs.some((m) => /Over to the lead/.test(m)),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { failGate: 'gate:ui', spent: 99e6, ...withSettings({ budgetTokens: 40e6 }) },
  )
  check(
    'spend over budget stops fix rounds and hands back to the lead',
    !r.calls.some((c) => c.startsWith('fix:')) && r.out.overBudget === true,
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] })
  check(
    'with every check passing and no risk, the approver merges',
    /Mode: merge/.test(r.prompts.approve) && r.out.approval.outcome === 'merged',
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, withSettings({ approve: { mode: 'hand-back' } }))
  check(
    'in hand-back mode the approver never merges, even when everything passes',
    /Mode: hand-back/.test(r.prompts.approve) && /never merges/.test(r.prompts.approve),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, withSettings({ ci: { provider: 'none' }, approve: { mode: 'merge' } }))
  check('without GitHub the approver hands back and writes its verdict to the run folder', /Mode: hand-back/.test(r.prompts.approve) && /handback\.md/.test(r.prompts.approve))
}
{
  // With a hand-back certain, the Opus approver still re-read the diff: 4.8M
  // tokens over Minerva's four passes (review, finding 13).
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { risk: ['money: src/billing/x.ts'], ...withSettings({ useAgentTypes: true }) },
  )
  const comment = r.prompts['control:handback-comment'] || ''
  check(
    'a change that touches a risk path is handed back by script, with no approver agent',
    /money: src\/billing/.test(handback(r)) &&
      /run\.mjs save --slug change --name handback\.md --json-file \.loop\/handback\.json --commit --sha256 [0-9a-f]{64}/.test(handback(r)) &&
      /ship\.mjs comment --slug change --body-file docs\/build-loop\/runs\/change\/handback\.md/.test(comment) &&
      r.types['control:handback-comment'] === 'loop-approver' &&
      r.models['control:handback-comment'] === 'haiku' &&
      r.out.approval.outcome === 'handed-back' &&
      r.out.approval.concerns.some((c) => /money/.test(c)),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { stuckGate: 'gate:access' })
  check('a gate still failing after the fix round is handed back by script', /Gate access fails/.test(handback(r)))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { build: { a: () => built('a', { followUps: [{ file: 'docs/design.md', change: '13px or 14px?', decision: true }] }) } },
  )
  check('an open decision is handed back by script', /Decision open/.test(handback(r)))
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { ci: 'fail' })
  check('failing CI is handed back by script', /CI is fail/.test(handback(r)))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { risk: ['money: src/billing/x.ts'], ...withSettings({ ci: { provider: 'none' } }) },
  )
  check(
    'without GitHub a certain hand-back is saved to the run folder and nothing is posted',
    /money/.test(handback(r)) && !r.calls.includes('control:handback-comment'),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, withSettings({ approve: { mode: 'hand-back' } }))
  check('in hand-back mode with nothing else open, the approver still reads the change', r.calls.includes('approve'))
}
{
  const failure = { severity: 'blocker', where: 'src/x.ts', problem: '500 after merge', evidence: 'log', fix: 'f' }
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    {
      approve: (l) =>
        l === 'approve'
          ? { ...APPROVED, outcome: 'failed-after-merge', failures: [failure] }
          : { ...APPROVED, outcome: 'reverted', concerns: ['still 500'] },
    },
  )
  check(
    'a failure after the merge gets one fix round, then a retest',
    r.calls.includes('fix:rdeployed-1') &&
      r.calls.includes('approve:retest') &&
      r.calls.indexOf('fix:rdeployed-1') < r.calls.indexOf('approve:retest'),
  )
  check(
    'a retest that fails ends reverted, with its concerns',
    r.out.approval.outcome === 'reverted' && /revert/.test(r.prompts['approve:retest']),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { approve: (l) => (l === 'approve' ? { ...APPROVED, outcome: 'failed-after-merge' } : { ...APPROVED, outcome: 'reverted' }) },
  )
  check('a failure after the merge with nothing to fix is reverted at once', r.calls.includes('approve:revert') && !r.calls.includes('approve:retest'))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a'), task('b', { dependsOn: ['a'] }), task('c')] },
    { build: { a: () => built('a', { status: 'blocked', notes: '' }) } },
  )
  check('work left unbuilt is handed back by script', /Not built: a, b/.test(handback(r)))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a')] },
    {
      build: {
        a: () => {
          throw new Error('boom')
        },
      },
    },
  )
  check('teardown runs even when an agent throws', r.calls.includes('control:finish'))
}
{
  let tries = 0
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { build: { a: () => (++tries === 1 ? null : built('a')) } })
  check('an agent that returns nothing gets one retry', r.calls.includes('build:a-retry') && r.out.notDone.length === 0)
}
{
  const pending = { id: 'follow-1', title: 'f', brief: 'f', files: ['x.ts'], dependsOn: [], areas: [], acceptance: [], ui: false, readiness: 'r' }
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { start: { ...START, done: ['a'], pendingTasks: [pending] } })
  check('follow-ups an earlier run recorded are built on resume', r.calls.includes('build:follow-1'))
}
{
  const r = await runLoop({ goal: 'g', stages: ['spec', 'research', 'build', 'verify'], tasks: undefined }, {})
  check('a spec that returns nothing stops the run', Boolean(r.error))
}
{
  const r = await runLoop({
    goal: 'g',
    stages: ['research', 'build', 'verify'],
    tasks: [
      task('screen', { research: [{ kind: 'design', question: 'q' }, { kind: 'convention', question: 'q' }] }),
      task('service', { ui: false, areas: ['data'], files: ['src/notes/service.ts'], research: [{ kind: 'convention', question: 'q' }] }),
      task('charges', { ui: false, areas: ['data'], files: ['src/billing/charge.ts'] }),
    ],
  })
  check('the runner runs on Haiku', r.models['control:start'] === 'haiku')
  check(
    'a builder with a screen runs on Opus, one without on Sonnet',
    r.models['build:screen'] === 'opus' && r.models['build:service'] === 'sonnet',
  )
  check('a builder on a risk path runs on Opus', r.models['build:charges'] === 'opus')
  check(
    'research with a design question runs on Opus, convention research alone on Sonnet',
    r.models['research:screen'] === 'opus' && r.models['research:service'] === 'sonnet',
  )
  check(
    'the UI and access gates run on Opus, the words gate on Sonnet',
    r.models['gate:ui'] === 'opus' && r.models['gate:access'] === 'opus' && r.models['gate:words'] === 'sonnet',
  )
  check(
    'integrators run on Sonnet',
    r.models['integrate:wave-1'] === 'sonnet',
  )
}
{
  // 34 of 46 builders ran on Opus, including one-edit follow-up builders,
  // because areas and risk paths mark nearly everything (review, finding 13).
  const small = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { areas: ['ui', 'auth'] })] },
    { build: { a: () => built('a', { followUps: [{ file: 'src/a/x.tsx', change: 'rename' }, { file: 'src/a/y.tsx', change: 'retype' }] }) } },
  )
  const wide = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { areas: ['ui', 'auth'] })] },
    { build: { a: () => built('a', { followUps: ['x', 'y', 'z'].map((n) => ({ file: `src/a/${n}.tsx`, change: 'rename' })) }) } },
  )
  const risky = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { files: ['src/billing'], ui: false, areas: ['data'] })] },
    { build: { a: () => built('a', { followUps: [{ file: 'src/billing/x.ts', change: 'rename' }] }) } },
  )
  check(
    'a follow-up that edits one or two files off the risk paths builds on Sonnet, even in ui or auth',
    small.models['build:follow-1'] === 'sonnet' && small.models['build:a'] === 'opus',
  )
  check(
    'a follow-up that edits three files, or one on a risk path, keeps the strong model',
    wide.models['build:follow-1'] === 'opus' && risky.models['build:follow-1'] === 'opus',
  )
}
{
  let tries = 0
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { ui: false, areas: ['data'] })] },
    { build: { a: () => (++tries === 1 ? built('a', { status: 'partial', notes: 'half' }) : built('a')) } },
  )
  check(
    'a Sonnet builder that stops part way is retried on Opus',
    r.calls.filter((c) => c === 'build:a').length === 2 && r.models['build:a'] === 'opus',
  )
}
{
  const r = await runLoop({ goal: 'g', model: 'sonnet', stages: ['build', 'verify'], tasks: [task('a')] })
  check('args.model forces one model for every agent', Object.values(r.models).every((m) => m === 'sonnet'))
}

// --- The owner flow ---------------------------------------------------------------
{
  const r = await runLoop({
    goal: 'g',
    flow: 'owner',
    stages: ['build', 'verify', 'document'],
    tasks: [task('a'), task('b', { dependsOn: ['a'] }), task('c', { ui: false, areas: ['data'] })],
  })
  check(
    'the owner flow gives each task its own owner, in dependency order within its group',
    r.calls.includes('own:a') && r.calls.includes('own:b') && r.calls.indexOf('own:a') < r.calls.indexOf('own:b'),
  )
  check('a task with no connections gets its own owner', r.calls.includes('own:c'))
  check(
    'the owner flow starts no per-task builders and no wave integrators',
    !r.calls.some((l) => l.startsWith('build:') || l.startsWith('integrate:wave')),
  )
  check('the owner flow keeps to agents.maxPerRun', r.peak <= SETTINGS.agents.maxPerRun)
  check(
    'the loop runs a fresh review after the last owner of a connected group',
    r.calls.indexOf('review:a+b') > r.calls.indexOf('own:b') && r.calls.includes('review:c'),
  )
  check('an owner is not told to start a reviewer itself', !/subagent_type/.test(r.prompts['own:a']))
  check(
    'an owner writes the tests first, runs the check script and commits',
    /tests .*first/.test(r.prompts['own:a']) && /checks\.mjs --base origin\/develop/.test(r.prompts['own:a']) && /Commit it/.test(r.prompts['own:a']),
  )
  check('owners run on Opus', r.models['own:a'] === 'opus')
}
{
  const r = await runLoop({ goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('a', { ui: false })] }, { reviewFinds: true })
  check("one fixer takes the fresh review's findings", r.calls.includes('fix:review-a') && r.calls.indexOf('fix:review-a') > r.calls.indexOf('review:a'))
}
{
  let firstTry = true
  const r = await runLoop(
    { goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('a', { ui: false })] },
    {
      owner: (id, l) => {
        if (l === 'own:a' && firstTry) {
          firstTry = false
          return null
        }
        return { tasks: [built(id)], checks: 'ok' }
      },
    },
  )
  check('an owner that returns nothing gets one more owner', r.calls.includes('own:a-retry') && r.out.notDone.length === 0)
}
{
  const r = await runLoop(
    { goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('a', { ui: false }), task('b', { ui: false, dependsOn: ['a'] })] },
    { owner: (id, l) => ({ tasks: [built(id, { status: l.includes('pass2') || id === 'b' ? 'done' : 'partial', notes: 'half' })], checks: 'ok' }) },
  )
  check(
    'a task an owner left partial gets a second pass, and what depends on it waits for it',
    r.calls.includes('own:a-pass2') && !r.calls.includes('own:b') && r.calls.includes('own:b-pass2'),
  )
}
{
  const r = await runLoop({ goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('shell', { designRisk: true })] })
  check('a risky task in the owner flow is previewed once it is built', r.calls.indexOf('preview:shell') > r.calls.indexOf('own:shell'))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, withSettings({ flow: 'owner' }))
  check('the flow setting picks the flow when a run passes none', r.calls.includes('own:a') && !r.calls.includes('build:a'))
}
{
  const r = await runLoop({ goal: 'g', flow: 'owner', stages: VERIFY, tasks: [task('a', { ui: false })] }, { failGate: 'gate:access' })
  check('the owner flow fixes with one fixer', r.calls.includes('fix:r1-1') && !r.calls.includes('fix:r1-2'))
}

// --- Resume, verification scope, fixers ---------------------------------------------
{
  // load-tasks had Sonnet copy tasks.json back word for word: about 35k tokens
  // written and 77 seconds (review, finding 11). The lead passes the graph instead.
  const r = await runLoop({ goal: 'g', stages: ['build'] })
  check(
    'a build with no spec stage and no tasks stops before any agent, asking for tasks.json as args.tasks',
    Boolean(r.error) && /tasks\.json/.test(r.error.message) && /args\.tasks/.test(r.error.message) &&
      !r.calls.some((c) => c === 'load-tasks' || c.startsWith('build:')) && r.calls.includes('control:finish'),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ['build', ...VERIFY], tasks: [task('a'), task('b')] }, { start: { ...START, done: ['a', 'b'] } })
  check(
    'a rerun whose tasks were all done goes on to verify instead of stopping with nothing to build',
    !r.error && !r.calls.includes('load-tasks') && !r.calls.includes('build:a') && r.calls.some((c) => c.startsWith('gate:')),
  )
}
{
  const spec = () => ({
    specPath: 's',
    decisions: [],
    tasks: [task('a', { readiness: 'x'.repeat(50), research: [{ kind: 'convention', question: 'q' }] })],
  })
  const r = await runLoop({ goal: 'g', stages: ['spec', 'research'] }, { spec })
  const graph = (r.out && r.out.taskGraph) || []
  check(
    'a run that stops before the build returns the task graph with its research decisions, for the next part',
    graph.length === 1 && graph[0].id === 'a' && (graph[0].researchDocs || []).filter(Boolean).length === 1,
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a'), task('b', { brief: 'the long brief of b', dependsOn: ['a'] })] },
    { build: { a: () => built('a', { followUps: [{ file: 'lib/other.ts', change: 'rename x' }] }) } },
  )
  const p = r.prompts['control:state-1'] || ''
  const json = JSON.parse(p.slice(p.indexOf('The JSON:\n') + 'The JSON:\n'.length) || '{}')
  check(
    'the state save after a wave carries task statuses and new follow-up tasks, not the planned briefs',
    json.tasks && json.tasks.b && json.tasks.b.status === 'pending' &&
      !p.includes('the long brief of b') &&
      (json.pendingTasks || []).map((t) => t.id).join() === 'follow-1',
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a'), task('b'), task('c', { dependsOn: ['a'] })] },
    { spent: 99e6, ...withSettings({ budgetTokens: 40e6 }) },
  )
  check(
    'the build reads its spend from the state save, with no separate usage call after each wave',
    !r.calls.includes('control:usage') && r.calls.includes('control:state-1') && !r.calls.includes('build:c'),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ['spec'] })
  check('the spec stage is told to save the task graph', /tasks\.json/.test(r.prompts.spec || ''))
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { start: { ...START, unfinishedTaskIds: ['z'] } })
  check(
    'verify waits while the state lists an unfinished task the run never loaded',
    !r.calls.some((l) => l.startsWith('gate:')) && r.logs.some((m) => /never loaded \(z\)/.test(m)),
  )
}
{
  const r = await runLoop({ goal: 'g', base: 'abc123', stages: ['verify', 'approve'], tasks: [task('a')] })
  check(
    'args.base moves every diff, the checks and the risk check off the base branch',
    /--base abc123/.test(r.prompts['control:checks']) &&
      /git diff abc123\.\.\.HEAD/.test(r.prompts['gate:access']) &&
      /risk --slug change --base abc123/.test(r.prompts['control:risk']),
  )
}
{
  const findings = ['src/a/x.ts:1', 'src/b/y.ts:2', 'src/c/z.ts:3', 'lib/d/w.ts:4', 'lib/e/v.ts:5'].map((where) => ({ ...finding, where }))
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { start: { ...START, config: { ...SETTINGS, maxFixers: 3 } }, failGate: 'gate:tests', gateFindings: findings },
  )
  check(
    'findings in five folders go to at most three fixers',
    r.calls.filter((c) => /^fix:r1-\d+$/.test(c)).length === 3 && r.logs.some((m) => /5 findings in 5 files, 3 fixers/.test(m)),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    withSettings({ softCaps: { ...SETTINGS.softCaps, 'gate:ui': 45 } }),
  )
  check(
    "a label's own soft cap wins over its role's",
    /Stop at about 45 tool calls/.test(r.prompts['gate:ui']) && /Stop at about 70 tool calls/.test(r.prompts['gate:tests']),
  )
}
{
  // Telling agents to ask the graph didn't change the habit: 27 graph queries
  // against 1,419 searches in Minerva's first feature (review, finding 9). The
  // graph stays only as "what uses your files" in the prepared reading.
  const spec = () => ({ specPath: 's', decisions: [], tasks: [task('a', { readiness: 'x'.repeat(50) })] })
  const waves = await runLoop({ goal: 'g', stages: ['spec', 'build', 'verify'] }, { spec, start: { ...START, graph: true } })
  const owner = await runLoop(
    { goal: 'g', flow: 'owner', stages: VERIFY, tasks: [task('a')] },
    { start: { ...START, graph: true } },
  )
  const prompts = [...Object.entries(waves.prompts), ...Object.entries(owner.prompts)].filter(([l]) => !l.startsWith('control:'))
  check(
    'no agent prompt tells agents to query the code graph, even with the graph on',
    prompts.length > 5 && prompts.every(([, p]) => !/graphify/.test(p)) && /context\.mjs/.test(waves.prompts['build:a']),
  )
}
{
  // The categories run (22 Nov 2026) set builderChecks as objects, and the
  // builder prompt called .replace on each one, so no builder ever started.
  const checks = [
    { name: 'lint', command: 'lint {files}', files: '\\.(ts|tsx)$' },
    { name: 'tests', command: 'test {files}', files: '^app/' },
    'fmt {files}',
  ]
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { files: ['drizzle/', 'app/x.ts', 'e2e/y.ts'] })] },
    withSettings({ builderChecks: checks }),
  )
  const p = r.prompts['build:a'] || ''
  check(
    'builder checks given as objects run on the files that match their pattern',
    r.calls.includes('build:a') &&
      p.includes('`lint app/x.ts e2e/y.ts`') &&
      p.includes('`test app/x.ts`') &&
      p.includes('`fmt drizzle/ app/x.ts e2e/y.ts`') &&
      !p.includes('[object Object]'),
  )
  const owner = await runLoop(
    { goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('a', { files: ['app/x.ts'] })] },
    withSettings({ builderChecks: checks }),
  )
  check('the owner flow takes builder checks given as objects', /`test app\/x\.ts`/.test(owner.prompts['own:a'] || ''))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a'), task('b', { dependsOn: ['a'] })] },
    {
      build: {
        a: () => {
          throw new Error('agent refused')
        },
      },
    },
  )
  check(
    'a builder that throws blocks its task with the error as the reason',
    r.logs.some((m) => /a: The builder could not start: agent refused/.test(m)) &&
      r.out.notDone.some((n) => /^a \(blocked: The builder could not start: agent refused\)$/.test(n)),
  )
}
{
  const r = await runLoop({
    goal: 'g',
    stages: ['build'],
    tasks: [task('a'), task('b', { dependsOn: ['a'] })],
  }, { build: { a: () => built('a', { followUps: [{ file: 'lib/other.ts', change: "I couldn't place 4, so they go under Other spending" }] }) } })
  const p = r.prompts['control:state-1'] || ''
  const command = p.split('\n').find((l) => l.startsWith('node scripts/loop/run.mjs state')) || ''
  check(
    'the run state goes through a file in .loop/, so the shell command holds no quotes or backslashes',
    /^node scripts\/loop\/run\.mjs state --slug \S+ --json-file \.loop\/state-1\.json --sha256 [0-9a-f]{64}$/.test(command) &&
      /Write tool/.test(p) &&
      /\{.*couldn't place.*\}/.test(p),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build', 'document'], tasks: [task('a'), task('b', { dependsOn: ['a'] })] },
    { stateThrows: true, ...withSettings({ useAgentTypes: true }) },
  )
  check(
    'a runner that throws on saving the state is logged and the run carries on',
    !r.error && r.calls.includes('build:b') && r.calls.includes('document') && r.logs.some((m) => /runner for "state-1" failed/.test(m)),
  )
  // A state save once ran as a general agent to get the Write tool, which also
  // took it out of loop-runner's guard hook (review, 22 Nov 2026).
  check(
    'a state save keeps the loop-runner agent type, so the guard hook still applies',
    r.types && r.types['control:state-1'] === 'loop-runner',
  )
  check(
    'a state save that fails is logged with its reason',
    r.logs.some((m) => /The run state was not saved \(state-1\)/.test(m)),
  )
}
{
  // The categories run's report was refused when the Document agent wrote it, so the old one stayed.
  const r = await runLoop(
    { goal: 'g', stages: ['build', 'verify', 'document'], tasks: [task('a')] },
    { reportText: "# Report\nI couldn't place 2 rows." },
  )
  const p = r.prompts['control:save-report'] || ''
  const ciAfter = r.calls.findIndex((c, i) => i > r.calls.indexOf('control:save-report') && /^control:document-ci-/.test(c))
  check(
    "the loop saves and commits the Document agent's report through a .loop/ file, before CI runs again",
    /run\.mjs save --slug \S+ --name report\.md --json-file \.loop\/report\.json --commit/.test(p) &&
      p.includes(JSON.stringify({ text: "# Report\nI couldn't place 2 rows." })) &&
      /don't write that file yourself/.test(r.prompts.document) &&
      r.calls.indexOf('control:save-report') > r.calls.indexOf('document') &&
      ciAfter > -1,
  )
}

// --- The fix round -------------------------------------------------------------------
const minor = (problem, where = 'app/copy.tsx:3') => ({ severity: 'minor', where, problem, evidence: 'e', fix: 'f' })
const major = (problem, where = 'src/x.ts:4', severity = 'major') => ({ severity, where, problem, evidence: `seen in ${where}`, fix: 'f' })
{
  // Minerva's last pass: copy failed with 8 minors and no fixer got any of them.
  const minors = Array.from({ length: 8 }, (_, i) => minor(`wordy line ${i + 1}`))
  const r = await runLoop(
    { goal: 'g', stages: ['build', 'verify', 'document'], tasks: [task('a')] },
    { gates: { 'gate:words': { pass: false, findings: minors } } },
  )
  check(
    'a gate with only minor findings passes, and its minors are listed in the result and the report',
    !r.calls.some((c) => c.startsWith('fix:') || c.startsWith('recheck:')) &&
      r.out.gates.find((g) => g.gate === 'words').pass === true &&
      r.out.minor.length === 8 &&
      /wordy line 8/.test(r.prompts.document),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { gates: { 'gate:access': { pass: true, findings: [major('no rate limit')] } } },
  )
  check(
    'a gate that says it passed but lists a major finding fails',
    r.calls.includes('fix:plan-r1') && r.calls.includes('recheck:access'),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { gates: { 'gate:words': { pass: false, findings: [], summary: 'not sure' } } },
  )
  check(
    'a gate that says it failed with no finding passes, gets no empty recheck, and its summary is kept',
    !r.calls.some((c) => c.startsWith('fix:') || c.startsWith('recheck:')) && r.out.minor.some((m) => /not sure/.test(m)),
  )
}
{
  let plan = ''
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    {
      gates: {
        'gate:ui': { pass: false, findings: [major('code field cut off'), minor('tight spacing')] },
        'gate:words': { pass: false, findings: [major('code field cut off'), major('wrong owner', 'src/y.ts:9', 'blocker')] },
      },
      // The settings allow a second round, so keep the first round's plan.
      plan: (prompt) => {
        plan = plan || prompt
        return {
          tasks: [
            { ...task('one', { files: [] }), fixes: ['F1'] },
            { ...task('two', { files: ['lib/other.ts'], dependsOn: ['one'] }), fixes: ['F2'] },
          ],
        }
      },
    },
  )
  const one = r.prompts['fix:r1-1'] || ''
  const two = r.prompts['fix:r1-2'] || ''
  check(
    'one planning call turns every blocker and major, once each, into fix tasks, and leaves the minors out',
    r.calls.filter((c) => c === 'fix:plan-r1').length === 1 &&
      plan.split('code field cut off').length === 2 &&
      /wrong owner/.test(plan) &&
      !/tight spacing/.test(plan),
  )
  check(
    'fix tasks are built by fixers from their prepared reading, own the files their findings cite, and keep their order',
    r.calls.indexOf('fix:r1-1') < r.calls.indexOf('fix:r1-2') &&
      /You own these files and folders, and only these: src\/x\.ts/.test(one) &&
      /only these: lib\/other\.ts, src\/y\.ts/.test(two) &&
      /seen in src\/y\.ts:9/.test(two) &&
      /node scripts\/loop\/context\.mjs --task fix-r1-2/.test(two) &&
      r.models['fix:r1-1'] === 'opus',
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { failGate: 'gate:ui', fix: (l) => (l === 'fix:r1-1' ? null : built(l)) },
  )
  check('a fixer that returns nothing is run once more', r.calls.includes('fix:r1-1-retry'))
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a', { designRisk: true })] },
    { gates: { 'preview:a': { pass: false, findings: [major('cramped')] } }, fixer: (l) => (l === 'fix:preview-a' ? null : undefined) },
  )
  check('a preview fixer that returns nothing is run once more', r.calls.includes('fix:preview-a-retry'))
}
{
  // recheck:ui said "None of the four copy findings is fixed. The worktree is clean".
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { failGate: 'gate:ui', touched: [] })
  check(
    'a finding counts as fixed only when a commit after the gate touched its file',
    /git log --format= --name-only c1\.\.HEAD/.test(r.prompts['control:touched-r1'] || '') &&
      !r.calls.includes('recheck:ui') &&
      r.out.gates.find((g) => g.gate === 'ui').pass === false,
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { failGate: 'gate:ui', ...withSettings({ ci: { provider: 'none' } }) },
  )
  check(
    "with CI off, the loop asks git for the gates' commit before they start, and the fix round checks the cited files against it",
    r.calls.indexOf('control:head-gates') > -1 &&
      r.calls.indexOf('control:head-gates') < r.calls.findIndex((c) => c.startsWith('gate:')) &&
      /0123456789abcdef0123456789abcdef01234567\.\.HEAD/.test(r.prompts['control:touched-r1'] || '') &&
      r.calls.includes('recheck:ui'),
  )
}
{
  // recheck:readiness-scale said "The prompt did not include the list of findings to recheck".
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    {
      gates: {
        'gate:tests': { pass: true, findings: [], uncovered: ['a: the code expires after 10 minutes'] },
        'gate:ui': { pass: false, findings: [major('shown twice'), minor('tiny')] },
      },
    },
  )
  const ui = r.prompts['recheck:ui'] || ''
  check(
    'each recheck gets exactly the findings sent for fixing, and untested statements reach the planner and the recheck',
    /expires after 10 minutes/.test(r.prompts['fix:plan-r1'] || '') &&
      /expires after 10 minutes/.test(r.prompts['recheck:tests'] || '') &&
      /shown twice/.test(ui) &&
      !/tiny/.test(ui),
  )
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { stuckGate: 'gate:ui', touched: [], ...withSettings({ maxFixRounds: 2 }) },
  )
  check(
    'no second fix round when the first fixed nothing',
    !r.calls.includes('fix:plan-r2') && r.out.fixRounds === 1 && r.logs.some((m) => /No second fix round/.test(m)),
  )
}
{
  const two = [major('x wrong'), major('y wrong', 'src/y.ts:1')]
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    {
      gates: { 'gate:ui': { pass: false, findings: two } },
      touched: ['src/x.ts', 'src/y.ts'],
      recheck: (l, n) => ({ gate: 'ui', pass: n > 1, summary: 's', findings: n > 1 ? [] : [two[1]] }),
      ...withSettings({ maxFixRounds: 2 }),
    },
  )
  check(
    'a second fix round runs when the first fixed something',
    r.calls.includes('fix:plan-r2') && r.out.fixRounds === 2 && r.out.gates.find((g) => g.gate === 'ui').pass === true,
  )
}
{
  const fu = [
    { file: 'e2e/setup.ts', change: 'The e2e build does not start: wrangler refuses the config' },
    { file: 'app/routes/home.tsx', change: 'The screenshot shows the code field cut off at 390px' },
  ]
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { build: { a: () => built('a', { followUps: fu }) } })
  check(
    'a follow-up that mentions e2e or a screenshot becomes a task, not a gate note',
    r.calls.includes('build:follow-1') && r.calls.includes('build:follow-2') && !/Builders also asked for/.test(r.prompts['gate:tests']),
  )
}
{
  const carried = { file: 'tests/login.spec.ts', change: 'The e2e test run fails in CI on the second code', from: 'gate tests', finding: true }
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { start: { ...START, done: ['a'], openFollowUps: [carried] } })
  check('a finding carried from an earlier run becomes a task even when it mentions a test run', r.calls.includes('build:follow-1'))
}

{
  // A gate agent that returned nothing was filtered out of result.gates, so a
  // run could hand over with a gate that never judged anything missing.
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { silentGate: 'gate:tests' })
  const tests = (r.out.gates || []).find((g) => g.gate === 'tests')
  check(
    'a gate agent that returns nothing counts as a failed gate with that reason, and sends no fixer',
    Boolean(tests) &&
      tests.pass === false &&
      /returned nothing/.test(tests.summary) &&
      !r.calls.some((c) => c.startsWith('fix:') || c.startsWith('recheck:')) &&
      /Gate tests fails: .*returned nothing/.test(handback(r)),
  )
  check(
    'a gate that judged nothing saves no gated commit, so the next pass reviews the whole change',
    /"access":\{"sha"/.test(r.prompts['control:state-verify'] || '') && !/"tests":\{"sha"/.test(r.prompts['control:state-verify'] || ''),
  )
}

// --- Four gates ----------------------------------------------------------------------
{
  // Seven gates repeated each other: security and readiness-access read the same
  // files and reported the same fault, and copy and docs both flagged the run's
  // own report (review, finding 5).
  const gatesOf = (r) => r.calls.filter((c) => c.startsWith('gate:')).sort()
  const plain = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] })
  const data = await runLoop({
    goal: 'g',
    stages: VERIFY,
    tasks: [task('a'), task('b', { ui: false, areas: ['data'], files: ['src/db/queries.ts'] }), task('c', { ui: false, areas: ['api'] })],
  })
  check(
    'the waves flow runs four gates: access, words, ui and tests',
    JSON.stringify(gatesOf(plain)) === JSON.stringify(['gate:access', 'gate:tests', 'gate:ui', 'gate:words']) &&
      JSON.stringify(gatesOf(data)) === JSON.stringify(['gate:access', 'gate:tests', 'gate:ui', 'gate:words']),
  )
  const access = data.prompts['gate:access'] || ''
  check(
    'the access gate does security and access, and the scale and API checks when tasks touch queries or the API',
    /security-check skill/.test(access) &&
      /another account or tenant/.test(access) &&
      /data-at-scale lens/.test(access) &&
      /indexes/.test(access) &&
      /\(b, c\)/.test(access) &&
      /removed or renamed field/.test(access) &&
      /\[scale\]/.test(access) &&
      !/data-at-scale lens|removed or renamed field/.test(plain.prompts['gate:access'] || ''),
  )
  const words = plain.prompts['gate:words'] || ''
  check('the words gate checks copy and docs', /vague or inflated wording/.test(words) && /convention this run set/.test(words))
  check(
    'access and ui run on the strong model, words and tests on the cheaper one',
    plain.models['gate:access'] === 'opus' &&
      plain.models['gate:ui'] === 'opus' &&
      plain.models['gate:words'] === 'sonnet' &&
      plain.models['gate:tests'] === 'sonnet',
  )
  check(
    "every gate leaves docs/build-loop/ out, because the Document stage rewrites the run's report",
    ['gate:access', 'gate:words', 'gate:ui', 'gate:tests'].every((l) => /':\(exclude\)docs\/build-loop'/.test(plain.prompts[l] || '')),
  )
  const owner = await runLoop({ goal: 'g', flow: 'owner', stages: VERIFY, tasks: [task('a')] })
  check(
    'the owner flow runs the same four gates',
    JSON.stringify(gatesOf(owner)) === JSON.stringify(['gate:access', 'gate:tests', 'gate:ui', 'gate:words']),
  )
  const old = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')], gates: ['security', 'copy', 'docs', 'readiness'] })
  check('old gate names in args.gates run the gate that took them over', JSON.stringify(gatesOf(old)) === JSON.stringify(['gate:access', 'gate:words']))
}
{
  // Gates in passes two to four read 49.0M of the 63.5M recorded for gates,
  // re-reading the whole feature each time (review, finding 5).
  const earlier = {
    access: { sha: 'abc1234', pass: false, findings: ['[major] src/x.ts:4: no rate limit on the code form'] },
    copy: { sha: 'abc1234', pass: true, findings: ['[minor] app/copy.tsx:3: wordy'] },
  }
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { start: { ...START, gates: earlier } })
  const access = r.prompts['gate:access'] || ''
  const words = r.prompts['gate:words'] || ''
  const saved = r.prompts['control:state-verify'] || ''
  check(
    'on a later pass each gate gets its own earlier findings and only the diff since the last gated commit',
    /git diff abc1234\.\.\.HEAD/.test(access) &&
      /no rate limit on the code form/.test(access) &&
      /git diff abc1234\.\.\.HEAD/.test(words) &&
      /wordy/.test(words) &&
      !/no rate limit/.test(words) &&
      !/abc1234/.test(r.prompts['gate:ui'] || '') &&
      /merge-base --is-ancestor abc1234 HEAD/.test(access) &&
      !/wider than the diff/.test(access),
  )
  check(
    'the gated commit and each gate verdict are saved for the next pass',
    /"gates":\{/.test(saved) && /"access":\{"sha":"c1"/.test(saved),
  )
}

// --- What every prompt carries -------------------------------------------------------
{
  // The newest lessons went in the shared prompt and in the prepared reading,
  // so a builder read them twice (review, finding 4).
  const lesson = '- 2026-12-01: every finding needs a fix task'
  const spec = () => ({ specPath: 's', decisions: [], tasks: [task('a', { readiness: 'x'.repeat(50) })] })
  const r = await runLoop(
    { goal: 'g', stages: ['spec', 'build', 'verify'] },
    { spec, start: { ...START, lessons: [lesson], config: { ...SETTINGS, useAgentTypes: true } } },
  )
  const withLesson = Object.entries(r.prompts).filter(([, p]) => p.includes(lesson)).map(([l]) => l)
  check(
    'lessons are sent once: in the prepared reading, and to the spec, which has none',
    JSON.stringify(withLesson) === JSON.stringify(['spec']) &&
      /context\.mjs --task a /.test(r.prompts['build:a']) &&
      !/--no-lessons/.test(r.prompts['build:a']),
  )
}
{
  // The agent files carry the standing rules; the shared prompt repeated them.
  const on = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, withSettings({ useAgentTypes: true }))
  const off = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] })
  const repeated = /\.loop\/stop|Never stash|Touch only the files your task owns/
  check(
    'with agent types on, the shared prompt leaves out the rules the agent files carry; with them off it keeps them',
    !repeated.test(on.prompts['gate:tests']) &&
      !repeated.test(on.prompts['build:a']) &&
      /git diff origin\/develop\.\.\.HEAD/.test(on.prompts['gate:tests']) &&
      repeated.test(off.prompts['gate:tests']) &&
      repeated.test(off.prompts['build:a']),
  )
}

// --- Decisions before building -------------------------------------------------------
{
  // Minerva's first slice logged the spec's questions and built on; the owner
  // answered them in three batches across four passes (review, intervention 6).
  const question = 'The sign-in frame shows 13px text and the rules say 14px. I recommend 14px.'
  const spec = () => ({
    specPath: 's',
    decisions: [],
    forOwner: [question],
    tasks: [task('a', { readiness: 'x'.repeat(50), research: [{ kind: 'convention', question: 'q' }] })],
  })
  const r = await runLoop({ goal: 'g' }, { spec })
  check(
    "the spec's open decisions stop the run after research, before anything builds",
    r.calls.includes('research:a') &&
      !r.calls.some((c) => /^(build|own|gate|fix|approve|document|retro)/.test(c)) &&
      r.out.decisions.some((d) => d.includes(question)) &&
      r.out.waitingOnOwner === true &&
      r.logs.some((m) => /Stopped after research: 1 decision for Sam/.test(m)) &&
      r.calls.includes('control:finish'),
  )
}
{
  const answer = 'Sign-in text is 14px (Sam, 16 Dec)'
  const spec = (prompt) => ({
    specPath: 's',
    decisions: [],
    forOwner: prompt.includes(answer) ? [] : ['13px or 14px?'],
    tasks: [task('a', { readiness: 'x'.repeat(50) })],
  })
  const r = await runLoop({ goal: 'g', decisions: [answer], stages: ['spec', 'build'] }, { spec })
  check(
    'decisions answered in args.decisions reach the spec and the builders, and the run builds',
    r.calls.includes('build:a') && r.prompts['build:a'].includes(answer) && !r.out.waitingOnOwner,
  )
}

// --- Runner output -------------------------------------------------------------------
{
  // Runners append "[exited with code 0]" after the JSON. Parsing from the first
  // "{" to the end turned a passing CI result into "isn't JSON" (Minerva, first slice).
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { trailing: '\n[exited with code 0]\n' })
  check(
    "a runner's text after the JSON is ignored",
    !r.error && r.out.ci && r.out.ci.state === 'pass' && /Mode: merge/.test(r.prompts.approve || ''),
  )
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { garbleOnce: 'control:risk' })
  check(
    'a runner whose answer is not JSON is run once more',
    r.calls.filter((c) => c === 'control:risk').length === 2 && /Mode: merge/.test(r.prompts.approve || ''),
  )
}
{
  const brief = 'Café prices in ¥ and 🎉, "quoted" and \\ a backslash'
  const r = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a'), task('b', { dependsOn: ['a'] })] },
    { build: { a: () => built('a', { followUps: [{ file: 'lib/other.ts', change: brief }] }) } },
  )
  const p = r.prompts['control:state-1'] || ''
  const json = p.slice(p.indexOf('The JSON:\n') + 'The JSON:\n'.length)
  const hex = createHash('sha256').update(json, 'utf8').digest('hex')
  const command = p.split('\n').find((l) => l.startsWith('node scripts/loop/run.mjs state')) || ''
  check(
    "a payload's sha256 goes in the prompt and on the command line",
    json.includes('Café') && command.endsWith(` --sha256 ${hex}`) && p.split(hex).length === 3,
  )
}

{
  // A runner shortened the settings to JSON that still parsed, so a run went on
  // with no models, readiness or risk paths, and its prompts said "undefined".
  const { readiness, models, riskPaths, ...cut } = SETTINGS
  const short = { ...hashed(START), config: cut }
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const again = await runLoop(args, { start: (n) => (n < 3 ? short : START) })
  check(
    'settings cut on the way are asked for again, up to three times in all, and no prompt says undefined',
    !again.error &&
      again.calls.filter((c) => c === 'control:start').length === 3 &&
      /billing|auth/.test(JSON.stringify(SETTINGS.riskPaths)) &&
      Object.values(again.prompts).every((p) => !/\bundefined\b/.test(p)),
  )
  const stops = async (start) => {
    const r = await runLoop(args, { start: () => start })
    return r.error && /did not arrive whole/.test(r.error.message) && !r.calls.some((c) => !/^control:(start|finish)$/.test(c)) ? r : null
  }
  check('settings cut three times stop the run before any agent, with the reason', Boolean(await stops(short)))
  check('settings with no hash stop the run too', Boolean(await stops({ ...START, answerSha256: null })))
  // Everything else the loop reads from the answer is held to the same.
  const full = hashed({
    ...START,
    done: ['z'],
    openFollowUps: [{ file: 'lib/x.ts', change: 'c', from: 'z' }],
    pendingTasks: [task('follow-1', { followUp: true })],
    pendingTaskIds: ['follow-1'],
    unfinishedTaskIds: ['y'],
    graph: true,
    gates: { access: { sha: 'abc1234', pass: false, findings: ['f'] } },
    lessons: ['- one', '- two'],
    openProposals: [{ id: 'p1', kind: 'setting', target: 't', problem: 'p' }],
    warnings: ['w'],
  })
  const uncaught = []
  for (const key of Object.keys(full).filter((k) => !['ok', 'answerSha256'].includes(k))) {
    const { [key]: value, ...without } = full
    for (const part of [without, ...(Array.isArray(value) ? [{ ...full, [key]: value.slice(1) }] : [])]) if (!(await stops(part))) uncaught.push(key)
  }
  if (uncaught.length) console.info(`      a cut was missed in: ${[...new Set(uncaught)].join(', ')}`)
  check('a cut anywhere in the answer, not only in the settings, stops the run', !uncaught.length)
}

{
  // The runner gave ship.mjs ci Bash's default 2 minutes. The script waits up to
  // 9, so CI read as an error and every gate was skipped.
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a'), task('b')] })
  const says = (label) => /timeout parameter set to 600000/.test(r.prompts[label] || '') && /not in the background/.test(r.prompts[label] || '')
  check(
    'a runner gives a script that can wait or run long the whole 10 minutes',
    ['control:slots-1', 'control:update', 'control:checks', 'control:verify-pr', 'control:verify-ci-1'].every(says),
  )
  check('and a quick script is asked for as before', ['control:start', 'control:state-1', 'control:risk'].every((l) => r.prompts[l] && !says(l)))
  check(
    'an agent told to run the check script is given the same time',
    /checks\.mjs --base origin\/develop`[^.]*timeout at 600000/.test(r.prompts['integrate:wave-1']),
  )
}

// --- Checks that can't run inside the sandbox -----------------------------------------
{
  // The build failed with EPERM inside the sandbox in five runs. Each sent a
  // fixer after code that was fine and handed back "Checks still fail: build".
  const outside = [{ name: 'lint', command: 'l' }, { name: 'build', command: 'b', outsideSandbox: true }]
  const settings = withSettings({ checks: outside })
  const off = /dangerouslyDisableSandbox/
  const command = (p) => (p || '').split('\n').find((l) => l.startsWith('node scripts/loop/checks.mjs')) || ''
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const r = await runLoop(args, settings)
  check(
    'a check marked outsideSandbox runs in a second call, and only that call is told to turn the sandbox off',
    command(r.prompts['control:checks']) === 'node scripts/loop/checks.mjs --base origin/develop' &&
      command(r.prompts['control:checks-outside']) === 'node scripts/loop/checks.mjs --base origin/develop --outside-sandbox' &&
      off.test(r.prompts['control:checks-outside']) &&
      Object.entries(r.prompts).filter(([l, p]) => l.startsWith('control:') && off.test(p)).length === 1,
  )
  const owner = await runLoop({ ...args, flow: 'owner' }, { ...settings, failGate: 'gate:access' })
  const told = (p) => /checks\.mjs --base origin\/develop --outside-sandbox`/.test(p || '') && /exactly the second command/.test(p || '') && off.test(p || '')
  check(
    'agents told to run the check script get the same two calls',
    told(r.prompts['integrate:wave-1']) &&
      ['own:a', 'fix:r1-1', 'integrate:fix-r1', 'document'].every((l) => told(owner.prompts[l])),
  )
  // An owner told "exactly the second command, and no other" never ran the
  // browser tests, which can't start inside the sandbox either, and the lead's
  // context may not relax a rule (Minerva, hello, 29 Dec 2026).
  const list = ['npm run e2e', 'node scripts/loop/shoot.mjs']
  const says = (p) => list.every((c) => (p || '').includes(`\`${c}\``)) && /can't work inside the sandbox/.test(p || '')
  const named = await runLoop({ ...args, flow: 'owner' }, { start: { ...START, config: { ...SETTINGS, checks: outside, outsideSandboxCommands: list } }, failGate: 'gate:access' })
  check(
    'commands the settings say need the sandbox off are named to every working agent, and to no runner',
    ['own:a', 'fix:r1-1', 'gate:tests', 'document'].every((l) => says(named.prompts[l])) &&
      !Object.entries(named.prompts).some(([l, p]) => l.startsWith('control:') && says(p)) &&
      !/and no other/.test(named.prompts['own:a']) &&
      !Object.values(owner.prompts).some((p) => /can't work inside the sandbox/.test(p)),
  )
  const refused = { ok: false, failures: [], couldNotRun: [{ check: 'build', output: 'EPERM: operation not permitted' }], passed: [], skipped: [] }
  const sandboxed = await runLoop(args, { ...settings, outside: refused })
  check(
    'a check the sandbox refused is reported as one that could not run here, and starts no fixer',
    !sandboxed.calls.some((c) => c.startsWith('fix:')) &&
      sandboxed.out.checks.ok === false &&
      /Could not run here: build/.test(handback(sandboxed)) &&
      !/Checks still fail/.test(handback(sandboxed)) &&
      /could not run here: build/i.test(sandboxed.prompts.document),
  )
  const failing = await runLoop(args, { ...settings, outside: { ok: false, failures: [{ check: 'build', output: 'src/x.ts broke' }] } })
  check('a real failure in the second call still goes to a fixer', failing.calls.includes('fix:r1-1') && /src\/x\.ts broke/.test(failing.prompts['fix:r1-1']))
  const none = await runLoop(args)
  check(
    'a project with no such check gets one call, and no agent hears of the sandbox',
    !none.calls.some((c) => /outside/.test(c)) && !Object.values(none.prompts).some((p) => off.test(p)),
  )
}

// --- Commit trailers -----------------------------------------------------------------
{
  // With no trailer set the prompts said nothing, so agents added the
  // Co-Authored-By line their general instructions ask for.
  const conflict = { ok: false, stage: 'conflict', reason: 'src/x.ts conflicts' }
  const behaviour = { reviewFinds: true, failGate: 'gate:access', gates: { 'preview:a': { pass: false, findings: [finding] } }, update: (l) => (l === 'control:update' ? conflict : { ok: true }) }
  const args = (more) => ({ goal: 'g', stages: ALL, tasks: [task('a', { designRisk: true })], ...more })
  const asks = (r) => Object.entries(r.prompts).filter(([l, p]) => !l.startsWith('control:') && /\b[Cc]ommit (it|the docs|the worktree|everything|as)\b/.test(p.slice(p.indexOf('Take no screenshots'))))
  const plain = [await runLoop(args(), behaviour), await runLoop(args({ flow: 'owner' }), behaviour)]
  const labels = plain.flatMap((r) => asks(r).map(([l]) => l))
  check(
    'with no trailer set, every prompt that asks for a commit says it ends with none',
    ['own:a', 'fix:review-a', 'fix:preview-a', 'fix:update', 'integrate:wave-1', 'integrate:fix-r1', 'document'].every((l) => labels.includes(l)) &&
      plain.flatMap(asks).every(([, p]) => /no Co-Authored-By or other trailer line/.test(p)),
  )
  const set = await runLoop(args({ flow: 'owner' }), { ...behaviour, ...withSettings({ commitTrailer: 'Signed-off-by: Sam' }) })
  check(
    'with a trailer set, they give that line and nothing about leaving one out',
    asks(set).every(([, p]) => /ending with the line "Signed-off-by: Sam"/.test(p) && !/no Co-Authored-By/.test(p)),
  )
}

// --- The final checks are never skipped quietly ----------------------------------------
{
  // The researcher's file was committed by nobody, the base branch then refused
  // the dirty worktree, and 121 changed files reached the owner with no gate run.
  const research = [{ kind: 'convention', question: 'q' }]
  const update = (l, state) =>
    state.calls.includes('control:commit-records') ? { ok: true, updated: false } : { ok: false, stage: 'dirty', reason: 'The worktree has uncommitted changes' }
  const r = await runLoop({ goal: 'g', stages: ['research', ...VERIFY], tasks: [task('a', { research })] }, { update })
  check(
    'research is committed after its phase, so taking in the base branch never meets a dirty worktree',
    /run\.mjs commit --slug change$/.test(r.prompts['control:commit-records'] || '') &&
      r.calls.indexOf('control:commit-records') < r.calls.indexOf('build:a') &&
      r.calls.some((c) => c.startsWith('gate:')),
  )
  const none = await runLoop({ goal: 'g', stages: ['research', 'build'], tasks: [task('a')] })
  check('and nothing is committed when no task had a question', !none.calls.includes('control:commit-records'))
  // In the owner flow no integrator commits everything, so the spec's own files did the same.
  const spec = () => ({ specPath: 's', decisions: [], tasks: [task('a', { readiness: 'x'.repeat(50) })] })
  const owner = await runLoop({ goal: 'g', flow: 'owner', stages: ['spec', ...VERIFY] }, { spec, update })
  check(
    'the spec and its task graph are committed before the owners start, with research or without',
    owner.calls.includes('control:commit-records') &&
      owner.calls.indexOf('control:commit-records') < owner.calls.indexOf('own:a') &&
      owner.calls.some((c) => c.startsWith('gate:')),
  )
}
{
  // run.mjs refused a state payload the runner had changed. The loop logged a
  // line and went on, so the next run would have built finished work again.
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const risk = { risk: ['money: src/billing/x.ts'] }
  const once = await runLoop(args, { ...risk, stateRefused: (l, n) => l === 'control:state-1' && n === 1 })
  check(
    'a payload changed on the way is written again',
    once.calls.filter((c) => c === 'control:state-1').length === 2 && Boolean(handback(once)) && !/was not saved/.test(handback(once)),
  )
  const never = await runLoop(args, { ...risk, stateRefused: (l) => l === 'control:state-1' })
  check(
    'and when it still fails, the hand-back and the report say the state was not saved',
    /The run state was not saved \(state-1\)/.test(handback(never)) && /The run state was not saved \(state-1\)/.test(never.prompts.document),
  )
}

// --- Follow-ups in the owner flow -----------------------------------------------------
const owned = (id, more) => ({ tasks: [built(id, more)], checks: 'ok' })
const asksFor = (file, change) => ({ followUps: [{ file, change }] })
const ownerArgs = (more) => ({ goal: 'g', flow: 'owner', stages: ALL, tasks: [task('a', { ui: false })], ...more })
{
  // Seven planned tasks were done, and five follow-ups nobody reached kept the
  // checks, every gate and the approver from running.
  const chain = { a: 'lib/one.ts', 'follow-1': 'lib/two.ts', 'follow-2': 'lib/three.ts' }
  const r = await runLoop(ownerArgs(), { owner: (id) => owned(id, chain[id] ? asksFor(chain[id], `change ${chain[id]}`) : {}) })
  check(
    'follow-ups get a third pass, and one still left then stops no gate',
    r.calls.includes('own:follow-2-pass3') &&
      !r.calls.some((c) => c.startsWith('own:follow-3')) &&
      ['control:checks', 'gate:tests', 'gate:access'].every((c) => r.calls.includes(c)),
  )
  check(
    'the follow-up left over is an open item in the hand-back, and nothing merges over it',
    /## Follow-ups not built\n- follow-3 \(not reached\).*change lib\/three\.ts/.test(handback(r).replaceAll('\\n', '\n')) &&
      !r.calls.includes('approve'),
  )
}
{
  const partial = (id) => owned(id, id === 'a' ? { status: 'partial', notes: 'half', woundDown: true } : {})
  const r = await runLoop(ownerArgs({ tasks: [task('a', { ui: false }), task('b', { ui: false })] }), { owner: partial })
  const text = handback(r)
  check(
    'a planned task left over gets no third pass and still stops the gates',
    !r.calls.some((c) => /pass3/.test(c)) && !r.calls.some((c) => c.startsWith('gate:')),
  )
  check(
    "and the hand-back's first line says no gate ran and why",
    /"text":"No review gate ran on this change: planned work is left to build \(a\)/.test(text),
  )
}
{
  // A follow-up owned the file it named and never its test, so owners left the
  // test out, and one fixer could do nothing about a failing one.
  const files = ['src/a.server.ts', 'src/a.test.ts', 'src/ab.test.ts', 'src/b.ts']
  const behaviour = { owner: (id) => owned(id, id === 'x' ? asksFor('src/a.server.ts', 'return the count') : {}) }
  const r = await runLoop(ownerArgs({ tasks: [task('a', { ui: false, files }), task('x', { ui: false, dependsOn: ['a'] })] }), behaviour)
  const p = r.prompts['own:follow-1-pass2'] || ''
  check(
    'a follow-up also owns the test beside its file',
    /only these: src\/a\.server\.ts, src\/a\.test\.ts\n/.test(p) && /You also own the tests beside them/.test(p),
  )
  const both = ['src/a.server.ts', 'src/b.ts'].map((file) => ({ file, change: 'rename' }))
  const waves = await runLoop(
    { goal: 'g', stages: ['build'], tasks: [task('a', { areas: ['ui', 'auth'], files: [...files, 'src/b.test.ts'] })] },
    { build: { a: () => built('a', { followUps: both }) } },
  )
  check(
    'and stays a small change on the cheaper model when only tests were added to it',
    /src\/a\.test\.ts, src\/b\.test\.ts\n/.test(waves.prompts['build:follow-1'] || '') && waves.models['build:follow-1'] === 'sonnet',
  )
}
{
  // Three of five follow-ups that stopped the gates were on the branch already,
  // and one asked for work in a later part, which its owner could only refuse.
  const answers = {
    a: { followUps: [{ file: 'lib/x.ts', change: 'add the test' }, { file: 'app/y.ts', change: 'Part 3: page the list' }] },
    'follow-1': { status: 'already-done', notes: 'commit 71b387e has it' },
    'follow-2': { status: 'later', notes: 'part 3 pages the list' },
  }
  const r = await runLoop(ownerArgs(), { owner: (id) => owned(id, answers[id]), risk: ['money: x'] })
  const saved = r.prompts['control:state-owners-2'] || ''
  check(
    "a follow-up's owner is told it may find the change made already, or meant for a later part",
    /status "already-done"/.test(r.prompts['own:follow-1-pass2'] || '') && !/already-done/.test(r.prompts['own:a']),
  )
  check(
    'both answers close the follow-up, with no review and nothing left to build',
    r.out.notDone.length === 0 &&
      /"follow-1":\{"status":"done"\}/.test(saved) &&
      /"follow-2":\{"status":"done"\}/.test(saved) &&
      /"pendingTasks":\[\]/.test(saved) &&
      !r.calls.some((c) => c.startsWith('review:follow')),
  )
  check(
    'one for a later part is a note in the hand-back and the report, and no gate looks for it',
    /## For a later part/.test(handback(r)) &&
      /part 3 pages the list/.test(handback(r)) &&
      /part 3 pages the list/.test(r.prompts.document) &&
      !/Part 3: page the list/.test(r.prompts['gate:tests']) &&
      /add the test/.test(r.prompts['gate:tests']),
  )
  const planned = await runLoop(ownerArgs(), { owner: (id) => owned(id, { status: 'later', notes: 'not now' }) })
  check('a planned task has no such way out', planned.out.notDone.some((n) => /^a \(blocked: not now/.test(n)))
}
{
  const first = (r) => (handback(r).match(/"text":"(.*?)\\n/) || [])[1] || ''
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const stopped = await runLoop(args, { update: () => ({ ok: false, stage: 'dirty', reason: 'notes.txt is not committed' }) })
  check("when verify stops before the gates, the hand-back's first line gives the reason", /^No review gate ran on this change: .*notes\.txt is not committed/.test(first(stopped)))
  const none = await runLoop({ ...args, stages: ['build', 'verify', 'approve'], gates: ['nothing'] })
  check('a run in which no gate applied is handed back, never merged', /^No review gate ran on this change/.test(first(none)) && !none.calls.includes('approve'))
  const ran = await runLoop(args, { risk: ['money: x'] })
  check('and with the gates run it starts as before', /^# Handed back to Sam/.test(first(ran)))
}

// --- A hand-back built from the latest results ----------------------------------------
const passedRun = (more) => ({ command: 'npm run e2e', passed: true, result: '276 passed, 0 failed', ...more })
/** What the document step answers when it settles the open item whose line matches. */
const settles = (pattern, how) => (prompt) => ({ settled: [{ id: (prompt.split('\n').find((l) => /^- O\d+ /.test(l) && pattern.test(l)) || '').split(' ')[1], how }] })
const section = (text, title) => ((text.replaceAll('\\n', '\n').split(`## ${title}`)[1] || '').split('\n## ')[0])
{
  // A gate whose finding was "run the suite" stayed failed after a fixer ran it
  // and it passed, because no commit had touched the file it cited.
  const cites = major('nobody ran it', 'e2e/x.spec.ts')
  const base = { gates: { 'gate:tests': { pass: false, findings: [cites] } }, touched: [], risk: ['money: x'] }
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const proved = await runLoop(args, { ...base, fix: (l) => built(l, { notes: 'I ran the suite.', ran: [passedRun({ proves: ['F1'] })] }) })
  check(
    'a finding whose fix is to run something is rechecked on the proof that it ran and passed, and can be cleared',
    /276 passed, 0 failed/.test(proved.prompts['recheck:tests'] || '') && proved.out.gates.find((g) => g.gate === 'tests').pass === true,
  )
  const failedRun = await runLoop(args, { ...base, fix: (l) => built(l, { ran: [passedRun({ proves: ['F1'], passed: false, result: '3 failed' })] }) })
  const unnamed = await runLoop(args, { ...base, fix: (l) => built(l, { ran: [passedRun({ proves: ['F9'] })] }) })
  check(
    'a run that failed, or that proves another finding, clears nothing',
    [failedRun, unnamed].every((r) => !r.calls.includes('recheck:tests') && r.out.gates.find((g) => g.gate === 'tests').pass === false),
  )
  // The report told the owner the suite had never been seen to pass.
  check(
    'the document step and the hand-back are given what the fixers did and what they ran',
    /I ran the suite\./.test(proved.prompts.document) &&
      /npm run e2e: passed \(276 passed, 0 failed\)/.test(proved.prompts.document) &&
      /I ran the suite\./.test(section(handback(proved), 'What the fixers did')) &&
      /npm run e2e: passed \(276 passed, 0 failed\)/.test(section(handback(proved), 'What was tested')),
  )
}
{
  const docs = { ...minor('the README names the old route', 'README.md'), severity: 'minor' }
  const words = { 'gate:words': { pass: true, findings: [docs] } }
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const r = await runLoop(args, { gates: words, risk: ['money: x'], document: settles(/old route/, 'README.md names the new route now') })
  check(
    'a finding the document step fixed is listed as settled, not as open',
    !/old route/.test(section(handback(r), 'Minor findings still open')) && /old route.*names the new route now/.test(section(handback(r), 'Settled since')),
  )
  const failing = await runLoop(args, {
    gates: { 'gate:words': { pass: false, findings: [major('names the old route', 'README.md')] } },
    touched: [],
    fix: (l) => built(l, { followUps: [{ file: 'lib/z.ts', change: 'tidy the helper' }] }),
    document: settles(/old route/, 'README.md names the new route now'),
  })
  check(
    'a gate whose findings the document step settled says so, stays failed, and hands back',
    /Gate words failed\. The document step has settled what it found/.test(handback(failing)) &&
      !/## Open findings/.test(handback(failing)) &&
      /tidy the helper/.test(section(handback(failing), 'Left by reviews and fixers')) &&
      /tidy the helper/.test(failing.prompts['control:state-document'] || '') &&
      !/old route/.test((failing.prompts['control:state-document'] || '').split('The JSON:')[1]) &&
      !failing.calls.includes('approve'),
  )
  const invented = await runLoop(args, { gates: words, risk: ['money: x'], document: () => ({ settled: [{ id: 'O99', how: 'x' }, { id: 'O1', how: '' }] }) })
  check('an id that was never given, or no word on how, settles nothing', /old route/.test(section(handback(invented), 'Minor findings still open')))
}
{
  const ask = { followUps: [{ file: 'docs/pages.md', change: "Add this to part 3's work so it is not lost", decision: true }] }
  const r = await runLoop(
    { goal: 'g', stages: ALL, tasks: [task('a')] },
    { build: { a: () => built('a', ask) }, document: settles(/part 3's work/, 'docs/pages.md has the section') },
  )
  const text = handback(r).replaceAll('\\n', '\n')
  check(
    'a decision whose change the document step made is no longer open, and the owner is told who settled it',
    !/Decision open/.test(text) && /The document step settled this, for Sam to confirm: docs\/pages\.md/.test(text) && !r.calls.includes('approve'),
  )
}
{
  // The build had passed when the document step ran it. The hand-back still said it failed.
  const args = { goal: 'g', stages: ALL, tasks: [task('a')] }
  const document = settles(/typecheck/, 'it passes: npm run typecheck exited 0')
  const passes = await runLoop(args, { document, risk: ['money: x'], checksFail: (l) => l !== 'control:checks-document' })
  const saved = passes.prompts['control:state-document'] || ''
  check(
    'a check the document step saw pass is run again by script, and the hand-back and the state follow that run',
    passes.calls.includes('control:checks-document') &&
      !/Checks still fail/.test(handback(passes)) &&
      /Checks: pass/.test(handback(passes)) &&
      /"followUps":\[/.test(saved) &&
      !/typecheck fails/.test(saved),
  )
  const still = await runLoop(args, { document, checksFail: 'always' })
  check(
    'when it fails again there, it stays open whatever the document step said',
    /Checks still fail: typecheck/.test(handback(still)) && !/typecheck/.test(section(handback(still), 'Settled since')),
  )
}
{
  const stopped = { update: () => ({ ok: false, stage: 'dirty', reason: 'dirty' }) }
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { ...stopped, document: () => ({ ran: [passedRun({ command: 'npm run lint', result: 'exit 0' })] }) })
  check(
    'checks the document step ran are in the hand-back when verify stopped before its own',
    /npm run lint: passed \(exit 0\)/.test(section(handback(r), 'What was tested')) && !/Nothing ran/.test(handback(r)),
  )
}
{
  // A reviewer's follow-ups and what a fixer could not fix were at most logged,
  // so a question for the lead was in neither the state nor the report.
  const r = await runLoop(ownerArgs({ tasks: [task('a', { designRisk: true })] }), {
    risk: ['money: x'],
    review: () => ({ gate: 'review', pass: false, summary: 's', findings: [finding], followUps: ['the list has no empty state'] }),
    gates: { 'preview:a': { pass: true, findings: [], followUps: ['leaving with unsaved words gives no warning'] } },
    fixer: (l) => (l === 'fix:review-a' ? { fixed: [], notFixed: ['the limit is a decision for the lead'], changedFiles: [] } : undefined),
  })
  const three = [/no empty state/, /unsaved words/, /a decision for the lead/]
  check(
    'follow-ups from reviews and previews, and what a fixer left, reach the result, the report and the hand-back',
    three.every((t) => t.test(JSON.stringify(r.out.left)) && t.test(r.prompts.document) && t.test(section(handback(r), 'Left by reviews and fixers'))),
  )
}
{
  // Minor findings from previews went to the owner unfixed, a 16px tap target among them.
  const small = minor('a 16px tap target', 'src/a/button.tsx:4')
  const preview = { 'preview:a': { pass: true, findings: [small] } }
  const args = () => ownerArgs({ tasks: [task('a', { designRisk: true })] })
  const failing = { ...preview, 'gate:access': { pass: false, findings: [major('open to everyone')] } }
  const r = await runLoop(args(), { gates: failing, touched: ['src/x.ts', 'src/a/button.tsx'], risk: ['money: x'] })
  check(
    "a preview's minor finding joins the one fix round, and is closed when a commit touched its file",
    r.calls.filter((c) => /^fix:r\d+-\d+$/.test(c)).length === 1 &&
      /16px tap target/.test(r.prompts['fix:r1-1']) &&
      !/tap target/.test(r.prompts['recheck:access']) &&
      !r.out.minor.some((m) => /tap target/.test(m)),
  )
  const untouched = await runLoop(args(), { gates: failing, risk: ['money: x'] })
  check('and stays open when none did', /tap target/.test(section(handback(untouched), 'Minor findings still open')))
  const alone = await runLoop(args(), { gates: preview, risk: ['money: x'] })
  check(
    'it never starts a round of its own',
    !alone.calls.some((c) => c.startsWith('fix:')) && /tap target/.test(section(handback(alone), 'Minor findings still open')),
  )
  const again = await runLoop(args(), {
    ...withSettings({ maxFixRounds: 2 }),
    gates: { ...preview, 'gate:access': { pass: false, findings: [major('open to everyone')] } },
    touched: ['src/a/button.tsx'],
  })
  check('nor a second one', !again.calls.includes('fix:plan-r2'))
}

// --- Quoting -------------------------------------------------------------------------
{
  // Task ids, sections, file names and research paths come from agents and went
  // into another agent's shell command bare (review, finding 8).
  const id = "a b'c;d"
  const file = "src/my file's;x.ts"
  const r = await runLoop(
    {
      goal: 'g',
      stages: ['research', 'build'],
      tasks: [task(id, { files: [file], sections: ["docs/x.md#It's; here"], research: [{ kind: 'convention', question: 'q' }] })],
    },
    withSettings({ builderChecks: ['lint {files}'] }),
  )
  const p = r.prompts[`build:${id}`] || ''
  const command = (p.match(/`(node scripts\/loop\/context\.mjs [^`]*)`/) || [])[1] || ''
  const lint = (p.match(/`(lint [^`]*)`/) || [])[1] || ''
  const argv = (line) =>
    spawnSync('sh', ['-c', `printf '%s\\n' ${line.split(' ').slice(1).join(' ')}`], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1)
  const args = argv(command)
  const at = (flag) => args[args.indexOf(flag) + 1]
  check(
    'agent-made ids, sections, files and research paths reach a shell command as one argument each, with no backslash',
    at('--task') === id &&
      at('--files') === file &&
      at('--sections') === "docs/x.md#It's; here" &&
      at('--research') === `docs/build-loop/research/x/${id}.md` &&
      JSON.stringify(argv(lint)) === JSON.stringify([file]) &&
      !command.includes('\\'),
  )
}
{
  const r = await runLoop({ goal: 'g', slug: 'x; git push', stages: ['build'], tasks: [task('a')] })
  check('a slug that is not plain stops the run before any agent', Boolean(r.error) && r.calls.length === 0)
}

// --- Retro proposals -------------------------------------------------------------------
{
  // Five retros returned 37 proposals as sentences in the result, and none
  // became a check (review, finding 9). They are typed now, and saved.
  const typed = {
    kind: 'dry-run-case',
    target: '.claude/workflows/dry-run.mjs',
    problem: 'A gate failed on minor findings alone.',
    evidence: 'recheck:copy "None of the three findings is fixed."',
    check: 'A gate with only minors passes and sends no recheck.',
    repeats: 'p1',
  }
  const r = await runLoop(
    { goal: 'g', runId: 'wf_1', stages: ['build', 'retro'], tasks: [task('a')] },
    {
      start: {
        ...START,
        openProposals: [{ id: 'p1', kind: 'setting', target: 'loop.config.json', problem: 'Copy findings had no fix task.' }],
        warnings: ['Proposal p1, p4 repeats across 2 runs: "Copy findings had no fix task."'],
      },
      retro: () => ({ lessons: ['l'], proposals: [typed] }),
    },
  )
  const save = r.prompts['control:save-proposals'] || ''
  const command = save.split('\n').find((l) => l.startsWith('node scripts/loop/run.mjs save')) || ''
  const items = r.schemas.retro?.properties?.proposals?.items || {}
  check(
    "the retro returns each proposal typed: a kind of check, the file, the problem, the evidence and the check",
    JSON.stringify(items.properties?.kind?.enum) === JSON.stringify(['dry-run-case', 'script-check', 'guard-rule', 'setting', 'prompt']) &&
      ['kind', 'target', 'problem', 'evidence', 'check'].every((f) => (items.required || []).includes(f)),
  )
  check(
    'the proposals are appended to proposals.json through run.mjs save, with the run id',
    /^node scripts\/loop\/run\.mjs save --slug change --run wf_1 --proposals --json-file \.loop\/proposals\.json --commit --sha256 [0-9a-f]{64}$/.test(command) &&
      save.includes(JSON.stringify({ proposals: [typed] })) &&
      r.calls.indexOf('control:save-proposals') > r.calls.indexOf('retro') &&
      JSON.stringify(r.out.retro.saved) === JSON.stringify(['p1']),
  )
  check(
    'the preflight logs a warning for a proposal whose problem came back, and the result keeps it',
    r.logs.some((m) => /^Warning: Proposal p1, p4 repeats across 2 runs/.test(m)) && r.out.warnings.length === 1,
  )
  check('the retro sees the open proposals, to mark a repeat by id', /p1 \(setting, loop\.config\.json\): Copy findings had no fix task\./.test(r.prompts.retro || ''))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build', 'retro'], tasks: [task('a')] }, { retro: () => ({ lessons: ['l'], proposals: [] }) })
  check('a retro with no proposals saves nothing', !r.calls.includes('control:save-proposals'))
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build', 'retro'], tasks: [task('a')] },
    {
      retro: () => {
        throw new Error('subagent completed without calling StructuredOutput')
      },
    },
  )
  check('a retro that fails leaves the run its result', Boolean(r.out) && r.out.retro === null && r.logs.some((m) => /retro failed/.test(m)))
}

// --- How many agents run at once, and pausing near a usage limit ---
const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => task(id, { ui: false, areas: ['data'] }))
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { slots: () => 1 })
  check('one agent at a time when that is the share, and every task still built', r.peak === 1 && six.every((t) => r.calls.includes(`build:${t.id}`)))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six, maxParallel: 2 })
  check('args.maxParallel caps a run however much room there is', r.peak === 2 && r.wants.every((n) => n <= 2))
  check('and is passed to the script that shares agents out', /--max 2/.test(r.prompts['control:start']))
}
{
  let building = 0
  let most = 0
  const early = []
  const build = Object.fromEntries(
    six.map((t) => [
      t.id,
      async () => {
        building += 1
        most = Math.max(most, building)
        early.push(building)
        await new Promise((go) => setTimeout(go, 15))
        building -= 1
        return built(t.id)
      },
    ]),
  )
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { build, slots: (n) => (n === 1 ? 1 : 4) })
  check('more agents start when the share grows in the middle of a wave', early[0] === 1 && most > 1 && r.out.notDone.length === 0)
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { slots: (n) => (n === 1 ? 3 : 1) })
  check('a smaller share cuts no running agent off and loses no task', six.every((t) => r.calls.filter((c) => c === `build:${t.id}`).length === 1) && r.out.notDone.length === 0)
}
{
  const r = await runLoop(
    { goal: 'g', stages: ['build', 'verify', 'document', 'approve', 'retro'], tasks: six },
    { slots: (n) => (n === 1 ? 2 : { slots: 0, level: 'stop', reason: '95% used.', resumeAt: '2026-01-01T12:00:00.000Z' }) },
  )
  const begun = r.calls.filter((c) => /^build:/.test(c)).length
  check('usage nearly out: nothing new is built, what ran is committed and saved', begun === 2 && r.calls.includes('integrate:wave-1') && r.calls.includes('control:state-1'))
  check('the run says it paused and until when', r.out.paused?.resumeAt === '2026-01-01T12:00:00.000Z' && r.out.paused.reason === '95% used.')
  check('tasks it never reached stay to be built, not blocked', r.out.notDone.length === 4 && r.out.notDone.every((t) => /not reached/.test(t)))
  check('a paused run starts no gate, approver or retro, and is torn down', !r.calls.some((c) => /^(gate|approve|retro|document)/.test(c)) && r.calls.includes('control:finish'))
  check('and hands back its tasks for the next start', r.out.taskGraph?.length === 6)
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { slots: () => ({ slots: 0, level: 'stop', reason: 'r' }) })
  check('a pause before the first agent ends the run without hanging', !r.error && r.out.paused && !r.calls.some((c) => /^(build|integrate)/.test(c)))
}
{
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { slots: () => ({ ok: false, reason: 'no file' }) })
  check('an answer that fails keeps the starting number', r.peak <= SETTINGS.maxParallel && r.out.notDone.length === 0 && !r.out.paused)
}
{
  const partial = { a: (state) => built('a', { status: state.calls.filter((c) => c === 'build:a').length ? 'partial' : 'done', notes: 'half' }) }
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: six }, { build: partial, slots: (n) => (n === 1 ? 2 : { slots: 0, reason: 'r' }) })
  check('an agent wound down part way leaves its task to be finished, not blocked', r.out.notDone.some((t) => /^a \(not reached\)/.test(t)))
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { slots: () => ({ slots: 0, level: 'stop', reason: 'r' }) },
  )
  check('gates a pause kept from starting never count as passed', r.out.gates.length > 0 && r.out.gates.every((g) => !g.pass && g.noResult))
}
{
  const r = await runLoop({ goal: 'g', flow: 'owner', stages: ['build'], tasks: [task('a'), task('b', { dependsOn: ['a'] })] }, { slots: () => ({ slots: 0, reason: 'r' }) })
  check('the owner flow asks between tasks and pauses there', r.calls.includes('own:a') && !r.calls.includes('own:b') && Boolean(r.out.paused))
}

{
  const cut = { pass: false, findings: [], summary: 'most of the diff unread', woundDown: true }
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { gates: { 'gate:access': cut, 'gate:access-again': cut } })
  const gate = r.out.gates.find((g) => g.gate === 'access')
  check('a gate wound down twice never counts as passed, and nothing merges', !gate.pass && gate.noResult && !r.calls.includes('approve') && Boolean(handback(r)))
  const once = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { gates: { 'gate:access': cut } })
  check('a gate wound down once is run again whole', once.calls.includes('gate:access-again') && once.out.gates.every((g) => g.pass) && once.calls.includes('approve'))
}
{
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { failGate: 'gate:access', recheck: (l) => ({ gate: l, pass: true, summary: 's', findings: [], woundDown: true }) },
  )
  check('a recheck cut short never counts its findings as fixed', r.out.gates.some((g) => g.gate === 'access' && !g.pass))
}
{
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { slots: () => ({ slots: 0, level: 'stop', reason: 'r' }) })
  check('a pause at the gates hands the tasks back too, and approves nothing', r.out.paused && r.out.taskGraph?.length === 1 && !r.calls.some((c) => /^approve|handback/.test(c)))
}
{
  let tries = 0
  const a = () => built('a', ++tries < 4 ? { status: 'partial', notes: 'n', woundDown: true } : {})
  const r = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { build: { a } })
  check('being wound down is no strike against a task', tries === 4 && r.out.notDone.length === 0)
  let ends = 0
  const never = () => ((ends += 1), built('a', { status: 'partial', notes: 'n', woundDown: true }))
  const stuck = await runLoop({ goal: 'g', stages: ['build'], tasks: [task('a')] }, { build: { a: never } })
  check('but it cannot go round for ever', ends === 5 && stuck.out.notDone.length === 1)
}
{
  const r = await runLoop({ goal: 'g' }, { spec: () => ({ specPath: 's', decisions: [], tasks: [], woundDown: true }), slots: () => ({ slots: 0, reason: 'r' }) })
  check('a spec cut short is never built from; the run pauses', !r.error && r.out.paused && !r.calls.some((c) => c.startsWith('build:')))
}
{
  const r = await runLoop({ goal: 'g', stages: ['audit'] }, { failGate: 'audit:scale', slots: (n) => (n === 1 ? 1 : { slots: 0, reason: 'r' }) })
  check('a paused audit keeps what it found', r.out.paused && r.out.auditFindings?.length === 1 && !r.calls.includes('audit:plan'))
}
{
  const conflict = { ok: false, stage: 'conflict', reason: 'x conflicts' }
  const r = await runLoop(
    { goal: 'g', stages: VERIFY, tasks: [task('a')] },
    { update: (l) => (l === 'control:update' ? conflict : { ok: true }), fixer: (l) => (l === 'fix:update' ? { fixed: [], notFixed: ['which wins?'], changedFiles: [] } : undefined) },
  )
  check('a choice between two changes goes to the owner', r.out.decisions.some((d) => /which wins\?/.test(d)))
}

// --- Beside other runs ---
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { busy: 3 })
  check('checks wait while another run has the machine, and that is no failure', r.calls.includes('control:checks-wait-3') && r.out.checks.ok && r.out.fixRounds === 0)
}
{
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] })
  check('the branch takes in the base branch before its checks', r.calls.indexOf('control:update') !== -1 && r.calls.indexOf('control:update') < r.calls.indexOf('control:checks'))
}
{
  const conflict = { ok: false, stage: 'conflict', reason: 'src/x.ts conflicts' }
  const r = await runLoop({ goal: 'g', stages: VERIFY, tasks: [task('a')] }, { update: (l) => (l === 'control:update' ? conflict : { ok: true, updated: false }) })
  check('a conflict with another change goes to a fixer, then verify goes on', r.calls.includes('fix:update') && /src\/x\.ts conflicts/.test(r.prompts['fix:update']) && r.calls.includes('gate:tests'))
  const still = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { update: () => conflict })
  check('a conflict no fixer settles stops verify and is handed back', !still.calls.some((c) => c.startsWith('gate:')) && /src\/x\.ts conflicts/.test(handback(still)))
}
{
  const moved = (l) => ({ ok: true, updated: l === 'control:update-merge' })
  const r = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { update: moved })
  check('a base branch that moved during the gates is taken in and checked again before the merge', r.calls.indexOf('control:checks-merge') > r.calls.indexOf('gate:tests') && r.calls.includes('control:merge-pr') && r.calls.indexOf('approve') > r.calls.indexOf('control:checks-merge'))
  const bad = await runLoop({ goal: 'g', stages: ALL, tasks: [task('a')] }, { update: moved, prFails: 'refused', prFailsOn: 'merge-pr' })
  check('and handed back when it cannot be', !bad.calls.includes('approve') && /with the newest develop/.test(handback(bad)))
}

if (failures.length) {
  console.error(`${failures.length} dry-run check(s) failed.`)
  process.exit(1)
}
console.info('All dry-run checks passed.')
