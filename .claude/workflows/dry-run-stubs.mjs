// The dry run's stub agents and the sandbox that runs build-loop.js with them,
// shared by the dry run (.claude/workflows/dry-run.mjs) and the replay
// (scripts/loop/replay.mjs). The workflow runs as it does in Claude Code, with
// agent(), parallel(), phase() and log() handed in; every agent answers from a
// canned result, so a run costs no tokens and takes milliseconds.
//
// behaviour.recorded(label, prompt) is asked first: an answer it gives
// ({ value } or { error }) wins over the canned one. The replay answers from a
// journal that way, and falls back to the stubs for labels the journal lacks.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const LOOP = fileURLToPath(new URL('./build-loop.js', import.meta.url))

export const defaults = Object.fromEntries(
  Object.entries(
    JSON.parse(readFileSync(fileURLToPath(new URL('../../scripts/loop/lib/loop.defaults.json', import.meta.url)), 'utf8')),
  ).filter(([k]) => k !== 'note' && !k.endsWith('Why')),
)
// A project with GitHub CI, screens, a merging approver and two risk areas.
export const SETTINGS = {
  ...defaults,
  useAgentTypes: false,
  owner: 'Sam',
  baseBranch: 'develop',
  reading: { ui: [], data: [], api: [], auth: [] },
  ci: { provider: 'github', workflowFile: '.github/workflows/ci.yml', projectPattern: '--project=(\\S+)' },
  screens: { baseUrl: 'http://localhost:3000', roles: { admin: '.auth/admin.json', anonymous: null } },
  approve: { mode: 'merge', smoke: 'npm run smoke' },
  riskPaths: { money: ['billing'], access: ['auth'] },
}
export const START = {
  ok: true,
  config: SETTINGS,
  done: [],
  lessons: [],
  estimate: { tokens: 1, overBudget: false },
}
/** A preflight answer with the hash run.mjs start prints beside the settings, unless it brings its own. */
export const hashed = (start) =>
  start?.config && !('configSha256' in start)
    ? { ...start, configSha256: createHash('sha256').update(JSON.stringify(start.config)).digest('hex') }
    : start
export const APPROVED = {
  outcome: 'merged',
  prUrl: 'u',
  mergeSha: 's',
  failures: [],
  tested: ['smoke'],
  notTested: [],
  concerns: [],
}
export const built = (id, more = {}) => ({ id, status: 'done', changedFiles: [], notes: 'ok', conventions: [], followUps: [], ...more })
export const finding = { severity: 'major', where: 'src/x.ts:4', problem: 'p', evidence: 'e', fix: 'f' }

export function stubs(behaviour = {}) {
  const state = { running: 0, peak: 0, calls: [], logs: [], prompts: {}, models: {} }
  let checksRun = 0
  let slotsAsked = 0
  let ciRun = 0
  const rechecks = {}
  const garbled = new Set()
  const agent = async (prompt, opts) => {
    state.running += 1
    state.peak = Math.max(state.peak, state.running)
    state.calls.push(opts.label)
    state.prompts[opts.label] = prompt
    state.models[opts.label] = opts.model ?? null
    state.types = { ...state.types, [opts.label]: opts.agentType ?? null }
    state.schemas = { ...state.schemas, [opts.label]: opts.schema ?? null }
    await new Promise((r) => setTimeout(r, 2 + (prompt.length % 5)))
    state.running -= 1
    const l = opts.label
    const hit = behaviour.recorded?.(l, prompt)
    if (hit) {
      if (hit.error) throw new Error(hit.error)
      return hit.value
    }
    // behaviour.trailing: runners that add text after the JSON, as real ones
    // add "[exited with code 0]". behaviour.garbleOnce: a label whose first
    // answer isn't JSON at all.
    const stdout = (value) => {
      if (behaviour.garbleOnce === l && !garbled.has(l)) {
        garbled.add(l)
        return { stdout: 'The command printed nothing I could read.' }
      }
      return { stdout: `${JSON.stringify(value, null, 2)}${behaviour.trailing ?? ''}` }
    }
    // behaviour.start may be a function of how many times it was asked.
    if (l === 'control:start') {
      const nth = state.calls.filter((c) => c === l).length
      return stdout(hashed(typeof behaviour.start === 'function' ? behaviour.start(nth) : (behaviour.start ?? START)))
    }
    if (l.startsWith('control:state')) {
      if (behaviour.stateThrows) throw new Error('subagent completed without calling StructuredOutput')
      // behaviour.stateRefused: whether run.mjs refuses this save's payload, by label and how often it was asked.
      if (behaviour.stateRefused?.(l, state.calls.filter((c) => c === l).length))
        return stdout({ ok: false, reason: `.loop/x.json doesn't match --sha256 abc, so it was changed on the way. Nothing was saved; write the payload again.` })
      return stdout({ ok: true, stopped: Boolean(behaviour.stopAfterFirstWave), context: behaviour.spent ?? 0 })
    }
    // behaviour.slots answers the nth question about how many agents may run;
    // by default there is room for all of them.
    if (l.startsWith('control:slots-')) {
      slotsAsked += 1
      state.wants = [...(state.wants ?? []), Number(prompt.match(/--want (\d+)/)?.[1])]
      const answer = behaviour.slots?.(slotsAsked, state)
      return stdout({ ok: true, stopped: false, level: 'grow', reason: 'r', slots: 99, ...(typeof answer === 'number' ? { slots: answer } : answer) })
    }
    // behaviour.update: what taking in the base branch answers, by label.
    if (/^control:update/.test(l)) return stdout(behaviour.update?.(l, state) ?? { ok: true, updated: false })
    if (l === 'control:commit-research') return stdout({ ok: true, committed: true })
    if (l === 'control:finish') return stdout({ ok: true, killed: [] })
    if (l === 'control:usage') return stdout({ context: behaviour.spent ?? 0 })
    // behaviour.outside: what the checks run outside the sandbox answer.
    if (/^control:checks.*-outside$/.test(l)) return stdout(behaviour.outside ?? { ok: true, failures: [], passed: ['build'], skipped: [] })
    if (l.startsWith('control:checks')) {
      if (behaviour.busy && checksRun < behaviour.busy) {
        checksRun += 1
        return stdout({ ok: false, busy: true, failures: [], note: 'the machine is busy' })
      }
      checksRun += 1
      const failing = behaviour.checksFail === 'always' || (typeof behaviour.checksFail === 'function' && behaviour.checksFail(l)) || (behaviour.checksFail === 'once' && checksRun === 1)
      return stdout(
        failing
          ? { ok: false, failures: [{ check: 'typecheck', output: 'error TS2322 in src/x.ts' }], passed: [], skipped: [] }
          : { ok: true, failures: [], passed: ['typecheck'], skipped: [] },
      )
    }
    if (/^control:.*-pr$/.test(l))
      return stdout(
        behaviour.prFails && (!behaviour.prFailsOn || `control:${behaviour.prFailsOn}` === l)
          ? { ok: false, reason: behaviour.prFails }
          : { ok: true, url: 'https://github.com/x/pull/1', number: 1, sha: 'c1' },
      )
    if (/^control:.*-ci-\d+$/.test(l)) {
      ciRun += 1
      return stdout({ ok: true, state: behaviour.ci ?? 'pass', failing: [], sha: behaviour.ciSha ? behaviour.ciSha(ciRun) : 'c1' })
    }
    if (l === 'control:matrix') return stdout({ ok: true, missing: behaviour.missing ?? [] })
    if (l === 'control:risk') return stdout({ ok: true, reasons: behaviour.risk ?? [] })
    // The commit the gates judged without CI, and the files commits since then
    // touched (git prints names, not JSON).
    if (/^control:head-(r\d+|gates)$/.test(l)) return { stdout: '0123456789abcdef0123456789abcdef01234567\n' }
    if (/^control:touched-r\d+$/.test(l)) return { stdout: `${(behaviour.touched ?? ['src/x.ts']).join('\n')}\n[exited with code 0]` }
    if (l.startsWith('recheck:')) {
      rechecks[l] = (rechecks[l] ?? 0) + 1
      if (behaviour.recheck) return behaviour.recheck(l, rechecks[l])
      return {
        gate: l.slice(8),
        pass: !behaviour.stuckGate,
        summary: 'fixed',
        findings: behaviour.stuckGate ? [finding] : [],
        followUps: ['elsewhere'],
      }
    }
    if (l.startsWith('own:')) {
      const id = l.slice(4).replace(/(-pass\d+)?(-retry)?$/, '')
      if (behaviour.owner) return behaviour.owner(id, l)
      return { tasks: [built(id)], checks: 'checks pass' }
    }
    if (l.startsWith('review:') && behaviour.review) return behaviour.review(l)
    if (l.startsWith('review:')) return { gate: 'review', pass: !behaviour.reviewFinds, summary: 's', findings: behaviour.reviewFinds ? [finding] : [] }
    if (l === 'spec' && behaviour.spec) return behaviour.spec(prompt)
    if (l.startsWith('build:')) {
      const id = l.slice(6).replace(/-retry$/, '')
      const custom = behaviour.build?.[id]
      if (typeof custom === 'function') return custom(state)
      return built(id)
    }
    if (l.startsWith('research:'))
      return { doc: `docs/build-loop/research/x/${l.slice(9)}.md`, decision: 'd', sources: ['https://example.com/docs (v1)'] }
    if (behaviour.silentGate === l) return null
    if (behaviour.gates?.[l]) return { gate: l, summary: 's', ...behaviour.gates[l] }
    if (l.startsWith('gate:') || l.startsWith('preview:') || l.startsWith('audit:')) {
      const fails = behaviour.failGate === l || behaviour.stuckGate === l
      return { gate: l, pass: !fails, summary: 's', findings: fails ? (behaviour.gateFindings ?? [finding]) : [] }
    }
    if (l.startsWith('integrate')) return { gate: 'checks', pass: true, summary: 'ok', findings: [] }
    if (behaviour.fixer && l.startsWith('fix:') && behaviour.fixer(l) !== undefined) return behaviour.fixer(l)
    if (/^fix:plan-r\d+$/.test(l)) return behaviour.plan ? behaviour.plan(prompt) : { tasks: [] }
    // A fix task is built like any task and returns the build schema.
    if (/^fix:r\d+-\d+(-retry)?$/.test(l)) return behaviour.fix ? behaviour.fix(l) : built(l)
    if (l.startsWith('fix')) return { fixed: [], notFixed: [], changedFiles: [] }
    // behaviour.document reads the prompt, because the open items' ids are in it.
    if (l === 'document') return { recorded: [], reportPath: 'r', report: behaviour.reportText ?? 'r', ...behaviour.document?.(prompt) }
    if (l === 'control:save-report' || l === 'control:handback-save') return stdout({ ok: true, committed: true })
    if (l === 'control:handback-comment') return stdout({ ok: true, url: 'https://github.com/x/pull/1' })
    if (l.startsWith('approve')) return behaviour.approve ? behaviour.approve(l) : APPROVED
    if (l === 'retro') return behaviour.retro ? behaviour.retro(prompt) : { lessons: [], proposals: [] }
    if (l === 'control:save-proposals') return stdout({ ok: true, path: 'docs/build-loop/proposals.json', ids: ['p1'], committed: true })
    return null
  }
  return { state, agent }
}

// The workflow's source as a function of the globals Claude Code gives it.
export function loadWorkflow(path = LOOP) {
  const src = readFileSync(path, 'utf8').replace(/^export const meta/m, 'const meta')
  return new Function('args', 'agent', 'parallel', 'phase', 'log', 'budget', 'workflow', `return (async()=>{${src}})()`)
}

// Runs the workflow (build-loop.js unless options.workflow names another copy)
// with the stub agents, and returns its result or error with what the stubs saw.
export async function runLoop(args, behaviour, options = {}) {
  const { state, agent } = stubs(behaviour)
  const parallel = (thunks) => Promise.all(thunks.map((t) => t().catch(() => null)))
  const fn = loadWorkflow(options.workflow)
  let out = null
  let error = null
  try {
    out = await fn(args, agent, parallel, () => {}, (m) => state.logs.push(m), {}, null)
  } catch (e) {
    error = e
  }
  return { out, error, ...state }
}
