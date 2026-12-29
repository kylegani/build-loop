export const meta = {
  name: 'build-loop',
  description:
    'Spec, research, design and build a change (in waves, or one owner per group of connected tasks), check it with scripts, CI and review gates, then merge it or hand it back to the owner with concerns',
  whenToUse:
    'Any feature, redesign or cleanup that touches more than a couple of files, and the periodic readiness audit. Make the run its worktree first (node scripts/loop/run.mjs worktree --slug <slug>), enter it, and run this by scriptPath. The build-loop skill explains the stages and the args.',
  phases: [
    { title: 'Preflight', detail: 'register the run, settings, earlier state, lessons, cost estimate, usage' },
    { title: 'Spec', detail: 'goal to decisions and a task graph with readiness answers' },
    {
      title: 'Research',
      detail: 'design, framework conventions, industry practice and vendor behaviour, each from its own kind of source',
    },
    { title: 'Preview', detail: 'new screens built alone and reviewed on screenshots first' },
    {
      title: 'Build',
      detail: 'waves of tasks whose files do not overlap, or one owner per task in each group of connected tasks',
    },
    { title: 'Integrate', detail: 'the check script and a commit after each wave' },
    { title: 'Checks', detail: "the project's own checks, run by script" },
    { title: 'CI', detail: 'push the branch, open the pull request, wait for CI on the pushed commit' },
    { title: 'Verify', detail: 'four gates: tests, ui, access (security, tenancy, scale, API) and words (copy and docs)' },
    { title: 'Fix', detail: 'findings planned into fix tasks, built by fixers, rechecked, then the lead' },
    { title: 'Audit', detail: 'the whole repo against the readiness standard, turned into tasks' },
    { title: 'Document', detail: 'record conventions and write the run report' },
    { title: 'Approve', detail: 'merge and check the deployed site, or hand back to the owner' },
    { title: 'Teardown', detail: 'stop what agents left, release locks, cost report' },
    { title: 'Retro', detail: 'lessons as proposed checks' },
  ],
}

// ---------------------------------------------------------------------------
// The build loop. Settings come from scripts/loop/lib/loop.defaults.json and
// the project's .claude/workflows/loop.config.json through the preflight;
// args override them.
//
// Arguments:
//   goal            what to build, in the user's words (required)
//   slug            the run's name: its branch, worktree and folder under
//                   docs/build-loop/runs/ (default 'change')
//   title           the pull request's title
//   runId           this run's id (default the slug)
//   tasks           a ready task graph, which skips the Spec stage
//   context         extra instructions every agent reads; they never relax a rule
//   stages          default spec, research, build, verify, document, approve,
//                   retro; 'audit' runs the readiness audit
//   gates           default tests, access, words, ui (older names such as
//                   security or copy run the gate that took them over)
//   maxFixRounds    default from the settings (1); a round after the first runs
//                   only when the one before it fixed a finding
//   model, effort, useAgentTypes, turnCap   override the settings
//   maxParallel     the most agents this run uses at once. Without it the number
//                   follows the account's usage and what other runs need
//                   (agents in the settings)
//   allowOverBudget build and fix even when the spend is over budget
//   decisions       decisions the owner made: the spec, builders and the docs
//                   gate follow them. A run whose spec leaves a decision for the
//                   owner stops after research until this answers it.
//   base            the commit the checks, gates and risk check diff against
//                   (default origin/<baseBranch>); set it to the commit before
//                   work already merged to verify that work after the fact
//   flow            overrides the flow setting: 'waves' (the default: a builder per task, an integrator per
//                   wave, a few fixers) or 'owner' (one owner per
//                   task builds, tests and commits it, in dependency order
//                   within each group of connected tasks; a fresh review after
//                   each group; one fixer). Compare
//                   the two on tokens per merged change, CI passing first time,
//                   hand-backs and wall-clock time, and keep the winner.
// Acceptance statements are tagged [unit], [e2e], [ui], [deployed] or
// [script] for the check that proves them.
// ---------------------------------------------------------------------------
const VERSION = '2.3'
const A = args || {}
if (!A.goal) throw new Error('build-loop needs args.goal')
const SLUG = A.slug || 'change'
const RUN_ID = A.runId || SLUG
// The slug, run id and base go into commands bare, so they must be plain.
for (const [name, value] of [['slug', SLUG], ['runId', RUN_ID], ['base', A.base]])
  if (value !== undefined && !/^[\w./@^~-]+$/.test(String(value)))
    throw new Error(`args.${name} may hold only letters, digits and . / @ ^ ~ - _ (got ${JSON.stringify(value)})`)
const STAGES = A.stages || ['spec', 'research', 'build', 'verify', 'document', 'approve', 'retro']
const has = (s) => STAGES.includes(s)
const RUN_DIR = `docs/build-loop/runs/${SLUG}`
const SPEC_PATH = `${RUN_DIR}/spec.md`
const TASKS_PATH = `${RUN_DIR}/tasks.json`
const CI_POLLS = 9
const BUSY_WAITS = 20
log(`build-loop ${VERSION}: ${SLUG}`)

const RUNNER = {
  type: 'object',
  properties: { stdout: { type: 'string', description: 'The command output, unchanged' } },
  required: ['stdout'],
}

// --- Control: everything that touches files outside an agent's own work goes
// through a script (scripts/loop/run.mjs, checks.mjs, ship.mjs).
let CONFIG = {
  maxParallel: 2,
  effort: 'medium',
  useAgentTypes: false,
  turnCap: 45,
  fixerTurnCap: 60,
  maxFixRounds: 1,
  model: null,
  models: { runner: 'haiku' },
  strongModel: null,
  strongWhen: {},
  budgetTokens: Infinity,
}
// A payload is written to a file first, with the Write tool, because the
// session's shell check refuses any command whose argument holds a backslash,
// and JSON writes one for every quote and newline in a task brief.
// A runner that ends without its result throws in agent(); that used to end
// the whole run (categories, 22 Nov 2026, after all four tasks were built). It
// now counts as a runner failure. A payload call keeps the loop-runner type:
// a general agent has every tool and none of loop-runner's guard hook, and its
// prompt holds whole task briefs. loop-runner.md grants Write; a session opened
// before it did loads the old type, so the runner says so and the save fails
// with that reason instead of running as a general agent.
// A payload carries the sha256 of its JSON in the prompt and as --sha256 on
// the command line, so the script can refuse a payload the runner changed: one
// runner shortened a payload by hand (Minerva, first slice).
// options.long is for a script that can wait or run for more than Bash's 2
// minutes: slots and checks wait up to 8 for a reset or the machine, ci up to 9
// for CI, and a push or a merge runs the project's git hooks.
// options.outside is for the one command the project's settings say can't run
// inside the sandbox; no other runner is ever told to turn it off.
// options.raw returns the runner's text as { ok, stdout } for a command that
// prints no JSON (git); options.agentType runs the relay as another agent type,
// for a command only that role may run.
const control = async (cmd, label, phaseName, tries = 2, payload = null, options = {}) => {
  const hash = payload ? sha256(payload.json) : null
  const line = payload ? `${cmd} --sha256 ${hash}` : cmd
  const how = options.long
    ? ` It can take up to 10 minutes, so call Bash with its timeout parameter set to 600000 (milliseconds), in the foreground and not in the background.${
        options.outside
          ? ` Set Bash's dangerouslyDisableSandbox parameter to true for exactly this command and no other: this project's settings (outsideSandbox in loop.config.json) say these checks can't run inside the sandbox.`
          : ''
      }`
    : ''
  const r = await agent(
    payload
      ? `First write the JSON below, exactly as given and nothing else, to the file ${payload.path} under the repository root, with the Write tool (use the absolute path). Its sha256 is ${hash}. If you have no Write tool, run nothing and return as stdout only {"ok":false,"reason":"The runner has no Write tool: restart the session so it loads loop-runner with Write."}. Otherwise run this command from the repository root and return its whole output, unchanged, as stdout. Do nothing else.\n\n${line}\n\nThe JSON:\n${payload.json}`
      : `Run this command from the repository root and return its whole output, unchanged, as stdout. Do nothing else.${how}\n\n${line}`,
    {
      label: `control:${label}`,
      phase: phaseName || (label === 'start' ? 'Preflight' : label === 'finish' ? 'Teardown' : 'Build'),
      schema: RUNNER,
      effort: 'low',
      ...(A.model || (CONFIG.models && CONFIG.models.runner) ? { model: A.model || CONFIG.models.runner } : {}),
      ...(CONFIG.useAgentTypes && A.useAgentTypes !== false ? { agentType: options.agentType || 'loop-runner' } : {}),
    },
  ).catch((e) => {
    log(`The runner for "${label}" failed: ${(e && e.message) || e}`)
    return null
  })
  // A runner that fails (an API error, a false flag) or returns text with no
  // JSON in it is tried once more, then reported as a runner failure, never as
  // something the script said.
  const parsed =
    !r || typeof r.stdout !== 'string'
      ? undefined
      : options.raw
        ? { ok: true, stdout: r.stdout }
        : r.stdout
          ? firstJson(r.stdout)
          : undefined
  // A payload the script refused because it was changed on the way is written again.
  if (payload && tries > 1 && parsed && parsed.ok === false && /doesn't match --sha256/.test(parsed.reason || ''))
    return control(cmd, label, phaseName, tries - 1, payload, options)
  if (parsed && typeof parsed === 'object') return parsed
  if (tries > 1) return control(cmd, label, phaseName, tries - 1, payload, options)
  return {
    ok: false,
    runnerFailed: true,
    reason: r && r.stdout ? `The runner agent for "${label}" returned output that isn't JSON, twice.` : `The runner agent for "${label}" returned nothing twice.`,
  }
}
// The first complete JSON object in a runner's text. Runners add text after
// it ("[exited with code 0]"), and parsing from the first "{" to the end made
// a passing CI result "isn't JSON".
function firstJson(text) {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0
    let inString = false
    let escaped = false
    for (let i = start; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') inString = false
      } else if (c === '"') inString = true
      else if (c === '{') depth += 1
      else if (c === '}' && --depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1))
        } catch {
          break
        }
      }
    }
  }
  return undefined
}
// SHA-256 of a string's UTF-8 bytes, as hex. The workflow has no crypto
// module, so it is written out here; the dry run checks it against Node's.
function sha256(text) {
  const bytes = []
  for (const ch of text) {
    const c = ch.codePointAt(0)
    if (c < 0x80) bytes.push(c)
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  const bits = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  const high = Math.floor(bits / 2 ** 32)
  for (const n of [high, bits >>> 0]) bytes.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
  const K = []
  const H = []
  for (let n = 2; K.length < 64; n++) {
    let prime = true
    for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false
    if (!prime) continue
    if (H.length < 8) H.push((Math.pow(n, 1 / 2) * 2 ** 32) | 0)
    K.push((Math.pow(n, 1 / 3) * 2 ** 32) | 0)
  }
  const rot = (x, n) => (x >>> n) | (x << (32 - n))
  const W = new Array(64)
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++)
      W[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]
    for (let i = 16; i < 64; i++) {
      const s0 = rot(W[i - 15], 7) ^ rot(W[i - 15], 18) ^ (W[i - 15] >>> 3)
      const s1 = rot(W[i - 2], 17) ^ rot(W[i - 2], 19) ^ (W[i - 2] >>> 10)
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0
    }
    let [a, b, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      h = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    ;[a, b, c, d, e, f, g, h].forEach((v, i) => (H[i] = (H[i] + v) | 0))
  }
  return H.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('')
}
// Quotes a value for a shell command another agent runs. Values agents made
// (task ids, file names, research paths) went in bare, so a space, quote or
// semicolon split or ended the command. Single quotes, with a quote inside
// written as '"'"', because the session's shell check refuses a backslash.
const shq = (value) => {
  const s = String(value)
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`
}
const quote = (value) => shq(JSON.stringify(value))
// The run state carries whole task briefs, full of quotes, apostrophes and
// backticks. As a --json argument the session's shell check refused it (and a
// heredoc too), so no state was saved. It goes through a file in .loop/.
const saveState = async (update, label, phaseName) => {
  const path = `.loop/${label}.json`
  const r = await control(`node scripts/loop/run.mjs state --slug ${SLUG} --json-file ${path}`, label, phaseName, 2, {
    path,
    json: JSON.stringify(update),
  })
  // A later save of the same part makes up for one that failed.
  const part = { 'state-verify': 'gates', 'state-document': 'follow-ups' }[label] || 'tasks'
  delete notSaved[part]
  if (!r.ok) {
    notSaved[part] = `The run state was not saved (${label}): ${r.reason || 'no reason given'}`
    log(notSaved[part])
  }
  return r
}
// What the state file is missing, for the report and the hand-back: the next
// run of this slug would build finished work again.
const notSaved = {}

phase('Preflight')
// A rough plan for the cost estimate, before the settings are read.
const planned = {
  [A.flow === 'owner' ? 'own' : 'build']: (A.tasks || []).filter((t) => !t.skip).length,
  gate: 4,
}
const startRun = () =>
  control(
    `node scripts/loop/run.mjs start --slug ${SLUG} --run ${RUN_ID} --planned ${quote(planned)}${A.maxParallel ? ` --max ${Math.max(1, Math.floor(Number(A.maxParallel)) || 1)}` : ''}`,
    'start',
  )
// The answer comes back through an agent. One shortened it to JSON that still
// parsed, and the run went on without its models, readiness standard, risk
// paths and lessons. run.mjs prints a sha256 of the whole answer, worked out
// again here, so a cut in the settings, the finished tasks or anything else
// the loop reads from it shows up.
const arrivedWhole = ({ answerSha256, ...answer }) => Boolean(answer.config && answerSha256) && sha256(JSON.stringify(answer)) === answerSha256
// 6 of 30 starts in Minerva's runs arrived cut (16 to 29 Dec 2026), and the
// other 24 came back exactly as printed, so asking again is worth it.
let pre = await startRun()
for (let tries = 1; tries < 3 && pre.ok && !arrivedWhole(pre); tries++) {
  log('The settings and earlier state were changed on their way from run.mjs start. Asking again.')
  pre = await startRun()
}
if (!pre.ok) throw new Error(pre.reason || 'The preflight failed.')
if (!arrivedWhole(pre)) {
  await control(`node scripts/loop/run.mjs finish --slug ${SLUG} --run ${RUN_ID}`, 'finish')
  throw new Error(
    `The settings and earlier state did not arrive whole: the runner agent returned ${pre.answerSha256 ? "an answer that doesn't match the sha256 run.mjs start printed" : 'an answer with no sha256'}, three times. Nothing was built. Start the run again.`,
  )
}
CONFIG = { ...CONFIG, ...pre.config }
const FLOW = (A.flow || CONFIG.flow) === 'owner' ? 'owner' : 'waves'
// Four gates in both flows. Seven repeated each other: security and
// readiness-access read the same files and reported the same fault, and copy
// and docs both flagged the run's own report in every pass (Minerva, first
// slice). access takes security, readiness-access, readiness-scale (when the
// change touches queries) and the API checks (when it touches the API); words
// takes copy and docs. An older gate name in args.gates runs the gate that
// took it over.
const GATE_OF = {
  security: ['access'],
  readiness: ['access'],
  'readiness-access': ['access'],
  'readiness-scale': ['access'],
  api: ['access'],
  copy: ['words'],
  docs: ['words'],
  review: ['access', 'words'],
}
const GATES = [...new Set((A.gates || ['tests', 'access', 'words', 'ui']).flatMap((g) => GATE_OF[g] || [g]))]
const MODEL = A.model ?? CONFIG.model
// How many agents to run at once. It starts at maxParallel; before each group
// of agents, and each time one ends with others waiting, the script says how
// many this run may use now, from the account's usage and what other runs
// need (scripts/loop/lib/runs.mjs). Zero means usage is nearly out: the run
// saves what it has and ends as paused, and the same slug carries on after
// the reset.
const ADAPTS = Boolean(CONFIG.agents)
const HARD_MAX = Math.max(1, A.maxParallel ?? (ADAPTS ? CONFIG.agents.maxPerRun : CONFIG.maxParallel))
const FIXED = Math.max(1, Math.min(HARD_MAX, CONFIG.maxParallel))
let slotsNow = FIXED
let slotCalls = 0
const EFFORT = A.effort || CONFIG.effort
const TYPES = A.useAgentTypes ?? CONFIG.useAgentTypes
const TURN_CAP = A.turnCap ?? CONFIG.turnCap
const FIXER_CAP = CONFIG.fixerTurnCap || 60
const FIX_GROUPS = FLOW === 'owner' ? 1 : Math.max(1, CONFIG.maxFixers || 3)
const MAX_FIX = A.maxFixRounds ?? CONFIG.maxFixRounds ?? 1
const DONE_BEFORE = new Set(pre.done || [])
const OWNER = CONFIG.owner || 'the maintainer'
const BASE = CONFIG.baseBranch || 'main'
const DIFF_BASE = A.base || `origin/${BASE}`
const GRAPH = Boolean(pre.graph)
const BRANCH = `${CONFIG.branchPrefix || 'loop/'}${SLUG}`
const GITHUB = Boolean(CONFIG.ci && CONFIG.ci.provider === 'github')
const MERGE_MODE = GITHUB && CONFIG.approve && CONFIG.approve.mode === 'merge'
const SCREENS = Boolean(CONFIG.screens)
const AREAS = Object.keys(CONFIG.reading || {})
const DOCS = (CONFIG.projectDocs || []).join(', ') || 'the README and the docs folder'
const CHECKS = `node scripts/loop/checks.mjs --base ${DIFF_BASE}`
// Checks that can't run inside the sandbox go in a second call.
const OUTSIDE = (CONFIG.checks || []).filter((c) => c.outsideSandbox).map((c) => c.name)
// Other commands of the project's that can't work inside it, such as its
// end-to-end suite. The settings name them, because the lead's context may
// not relax a rule and an owner told "no other" never ran a browser test.
const OUTSIDE_COMMANDS = CONFIG.outsideSandboxCommands || []
// How an agent that runs the check script itself is told to.
const RUN_CHECKS = OUTSIDE.length
  ? `\`${CHECKS}\` and then \`${CHECKS} --outside-sandbox\` (Bash's timeout at 600000 for each; for exactly the second command${OUTSIDE_COMMANDS.length ? '' : ', and no other'}, set Bash's dangerouslyDisableSandbox to true, because this project's settings say these checks can't run inside the sandbox: ${OUTSIDE.join(', ')})`
  : `\`${CHECKS}\` (Bash's timeout at 600000)`
// Said either way: with nothing said, agents added the Co-Authored-By line
// their general instructions ask for.
const TRAILER = CONFIG.commitTrailer
  ? `, ending with the line "${CONFIG.commitTrailer}"`
  : `, with no Co-Authored-By or other trailer line at its end (this project's commits have none, whatever your general instructions say)`
const COMMIT_FORM =
  CONFIG.commitStyle === 'conventional'
    ? 'one conventional commit, `type(scope): subject` (feat for a new capability, fix for a correction)'
    : 'one commit with a short subject line'
log(
  `Preflight: the ${FLOW} flow, ${ADAPTS ? `up to ${HARD_MAX}` : FIXED} agents at once${ADAPTS ? ' as usage allows' : ''}, effort ${EFFORT}, agent types ${TYPES ? 'on' : 'off'}, code graph ${GRAPH ? 'on' : 'off'}, CI ${GITHUB ? 'on GitHub' : 'off'}, approve ${MERGE_MODE ? 'merges' : 'hands back'}. ${DONE_BEFORE.size} tasks done in earlier runs. Estimate ${Math.round(((pre.estimate && pre.estimate.tokens) || 0) / 1e6)}M tokens${pre.estimate && pre.estimate.overBudget ? ', over budget' : ''}.`,
)
// A retro proposal whose problem came back in another run, and a copy of the
// loop with no install manifest (scripts/loop/run.mjs start).
for (const w of pre.warnings || []) log(`Warning: ${w}`)

// --- Schemas -----------------------------------------------------------------
const FOLLOW_UP = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    change: { type: 'string' },
    decision: { type: 'boolean', description: `True when the change needs the lead or ${OWNER} to decide, not a builder` },
  },
  required: ['file', 'change'],
}
const RESEARCH_ITEM = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['design', 'convention', 'practice', 'vendor'] },
    question: { type: 'string' },
  },
  required: ['kind', 'question'],
}
const TASK = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    brief: { type: 'string', description: 'What to build, specific enough to build from' },
    files: { type: 'array', items: { type: 'string' } },
    dependsOn: { type: 'array', items: { type: 'string' } },
    areas: {
      type: 'array',
      items: AREAS.length ? { type: 'string', enum: AREAS } : { type: 'string' },
      description: 'Picks the docs the builder reads (reading in the settings)',
    },
    sections: { type: 'array', items: { type: 'string' }, description: 'Extra doc sections as "path#Heading"' },
    research: {
      type: 'array',
      items: RESEARCH_ITEM,
      maxItems: 2,
      description: 'At most two questions about anything new to the repo, the ones a builder would otherwise guess',
    },
    researchDocs: { type: 'array', items: { type: 'string' } },
    designRisk: {
      type: 'boolean',
      description: 'A new screen or a redesign: built alone and reviewed on screenshots before anything builds on it',
    },
    routes: {
      type: 'array',
      items: { type: 'string' },
      description: `Screens that show this task, as "/path as role", or "/path as role ends at /other" for one that redirects on purpose (roles: ${Object.keys((CONFIG.screens && CONFIG.screens.roles) || {}).join(', ') || 'none set'})`,
    },
    projects: { type: 'array', items: { type: 'string' }, description: 'Test suites or projects whose tests this task adds or changes' },
    readiness: {
      type: 'string',
      description: `Who sees what, paging, audit records, concurrency, limits, and for a migration what happens to existing data (${CONFIG.readiness})`,
    },
    acceptance: { type: 'array', items: { type: 'string' } },
    ui: { type: 'boolean' },
  },
  required: ['id', 'title', 'brief', 'files', 'dependsOn', 'areas', 'acceptance', 'ui', 'readiness'],
}
// Set by an agent the guard told to finish early, near a usage limit.
const WOUND_DOWN = {
  type: 'boolean',
  description: 'true only when a hook told you to wind down before your work was finished',
}
const SPEC = {
  type: 'object',
  properties: {
    woundDown: WOUND_DOWN,
    specPath: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
    forOwner: { type: 'array', items: { type: 'string' } },
    tasks: { type: 'array', items: TASK },
  },
  required: ['specPath', 'decisions', 'tasks'],
}
// A fix task is a task that also names the findings it fixes, by id.
const FIX_PLAN = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      items: {
        ...TASK,
        properties: {
          ...TASK.properties,
          fixes: { type: 'array', items: { type: 'string' }, description: 'The id of every finding this task fixes' },
        },
        required: [...TASK.required, 'fixes'],
      },
    },
  },
  required: ['tasks'],
}
const RESEARCH = {
  type: 'object',
  properties: {
    doc: { type: 'string' },
    decision: { type: 'string' },
    sources: { type: 'array', items: { type: 'string' }, description: 'Each source URL with the version it applies to' },
  },
  required: ['doc', 'decision', 'sources'],
}
const BUILD = {
  type: 'object',
  properties: {
    woundDown: WOUND_DOWN,
    id: { type: 'string' },
    status: {
      type: 'string',
      enum: ['done', 'partial', 'blocked'],
      description: 'partial: stopped at the turn cap; say what is left in notes',
    },
    changedFiles: { type: 'array', items: { type: 'string' } },
    notes: { type: 'string' },
    conventions: { type: 'array', items: { type: 'string' } },
    followUps: { type: 'array', items: FOLLOW_UP, description: 'Changes needed in files this task does not own' },
  },
  required: ['id', 'status', 'changedFiles', 'notes', 'conventions', 'followUps'],
}
const OWNER_STATUS = {
  type: 'string',
  enum: ['done', 'partial', 'blocked', 'already-done', 'later'],
  description:
    'partial: say what is left in notes. For a follow-up task only: already-done (the change is on the branch; notes say where) or later (it belongs to a later part; notes say what that part has to do)',
}
const OWNED = {
  type: 'object',
  properties: {
    tasks: {
      type: 'array',
      items: { ...BUILD, properties: { ...BUILD.properties, status: OWNER_STATUS } },
      description: 'One result per task you were given',
    },
    checks: {
      type: 'string',
      description: 'Each check you ran (the check script, unit tests, end-to-end suites) and its last result',
    },
  },
  required: ['tasks', 'checks'],
}
const FINDING = {
  type: 'object',
  properties: {
    severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
    where: { type: 'string', description: 'The file (and line) to change' },
    problem: { type: 'string' },
    evidence: {
      type: 'string',
      description: 'The file and line, query, route and role, log line or screenshot that shows it',
    },
    fix: { type: 'string' },
  },
  required: ['severity', 'where', 'problem', 'evidence', 'fix'],
}
const GATE = {
  type: 'object',
  properties: {
    woundDown: WOUND_DOWN,
    gate: { type: 'string' },
    pass: { type: 'boolean' },
    summary: { type: 'string' },
    findings: { type: 'array', items: FINDING },
    uncovered: {
      type: 'array',
      items: { type: 'string' },
      description: 'Acceptance statements no test or script checks (tests gate)',
    },
    followUps: {
      type: 'array',
      items: { type: 'string' },
      description: 'On a recheck: new problems on screens or code the fix did not touch',
    },
  },
  required: ['gate', 'pass', 'summary', 'findings'],
}
// What an agent ran itself: a later run of the same command replaces an earlier one.
const RAN = {
  type: 'array',
  description: 'Every check, test or suite you ran yourself, with its last result',
  items: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      passed: { type: 'boolean' },
      result: { type: 'string', description: 'What it printed at the end, such as "276 passed, 0 failed"' },
      proves: { type: 'array', items: { type: 'string' }, description: 'The ids of the findings this run proves are fixed, if any' },
    },
    required: ['command', 'passed', 'result'],
  },
}
const FIXED_TASK = { ...BUILD, properties: { ...BUILD.properties, ran: RAN } }
const FIX = {
  type: 'object',
  properties: {
    fixed: { type: 'array', items: { type: 'string' } },
    notFixed: { type: 'array', items: { type: 'string' } },
    changedFiles: { type: 'array', items: { type: 'string' } },
    ran: RAN,
  },
  required: ['fixed', 'notFixed', 'changedFiles'],
}
const DOC = {
  type: 'object',
  properties: {
    recorded: { type: 'array', items: { type: 'string' } },
    ran: RAN,
    settled: {
      type: 'array',
      description: 'Each open item from your prompt that is no longer open',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, how: { type: 'string', description: 'What fixed, proved or decided it, and where that shows' } },
        required: ['id', 'how'],
      },
    },
    reportPath: { type: 'string' },
    report: { type: 'string' },
  },
  required: ['recorded', 'reportPath', 'report'],
}
const APPROVE = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['merged', 'handed-back', 'failed-after-merge', 'reverted'] },
    prUrl: { type: 'string' },
    mergeSha: { type: 'string' },
    failures: { type: 'array', items: FINDING, description: "What failed after the merge in the run's own work" },
    tested: { type: 'array', items: { type: 'string' } },
    notTested: { type: 'array', items: { type: 'string' } },
    concerns: { type: 'array', items: { type: 'string' }, description: `For ${OWNER}, each with its evidence` },
  },
  required: ['outcome', 'prUrl', 'failures', 'tested', 'notTested', 'concerns'],
}
const RETRO = {
  type: 'object',
  properties: {
    lessons: { type: 'array', items: { type: 'string' } },
    proposals: {
      type: 'array',
      description: 'Each proposed change to the loop, typed so it can become a check',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['dry-run-case', 'script-check', 'guard-rule', 'setting', 'prompt'] },
          target: { type: 'string', description: 'The loop file the check or change goes in' },
          problem: { type: 'string', description: 'How the loop behaved and why it matters, in a sentence or two' },
          evidence: { type: 'string', description: "The agent's label and the words of its result that show the fault" },
          check: { type: 'string', description: 'The check that fails while the fault is there and passes once it is fixed' },
          lesson: { type: 'string', description: 'The lesson line this turns into a check, if any' },
          repeats: { type: 'string', description: 'The id of an earlier open proposal for the same problem, if any' },
        },
        required: ['kind', 'target', 'problem', 'evidence', 'check'],
      },
    },
  },
  required: ['lessons', 'proposals'],
}

// The newest lessons go to the spec here and to builders, owners and fixers in
// their prepared reading (context.mjs), never in the shared prompt as well: a
// builder used to read them twice.
const LESSONS = (pre.lessons || []).join('\n')
const CONTEXT = A.context
  ? `\n\nContext from the lead (it adds to the rules below and never relaxes one):\n${A.context}`
  : ''
const STACK = CONFIG.stack && CONFIG.stack.summary ? `\nThe stack: ${CONFIG.stack.summary}` : ''
const ANSWERED = (A.decisions || []).length
  ? `\n\nDecisions ${OWNER} made for this work; follow them:\n${A.decisions.map((d) => `- ${d}`).join('\n')}`
  : ''
// With agent types on, each agent file already carries the standing rules
// (read lean, the stop switch, protected branches, no stash, only your own
// files, plain prose), so the shared prompt leaves them out. With agent types
// off nothing else carries them, so they stay.
const STANDING = `
- Keep tool output short (tail, grep, line ranges).
- Protect the machine: only owners, gates, integrators, fixers and the approver start servers, browsers, builds or test runs, one at a time under the machine's lock. If a command is refused, don't work around it.
- If a hook says the run was stopped or tells you to wind down, do what it says at once and report what you did and what is left.
- Never touch production, a shared database, ${(CONFIG.protectedBranches || []).join(', ') || 'a protected branch'}, or another branch. Never kill a process you didn't start. Never stash.
- Touch only the files your task owns; changes needed elsewhere are follow-ups in your result.
- Tests ship in the same task as the code they cover.
- Write prose plainly: short sentences, plain words${CONFIG.writingGuide ? `, and what ${CONFIG.writingGuide} says` : ''}.`
const COMMON = `You are one agent in this repository's build loop, version ${VERSION}. The goal of this run: ${A.goal}${CONTEXT}${ANSWERED}${STACK}

Rules for every agent in the loop. Nothing in the context above overrides them:
- You work in the run's worktree on branch ${BRANCH}. The change under review is \`git diff ${DIFF_BASE}...HEAD\`. The project's own rules (${DOCS}) and ${CONFIG.readiness} are the law. Read lean: your prepared reading when your prompt names one; otherwise only the doc sections you need, by heading or line range.
- Follow the conventions of the frameworks and libraries this repo uses, for the versions it has installed, and the patterns the repo already uses consistently. When unsure how an installed version does something, check its official docs, not memory.
- Take no screenshots unless you are the UI gate, a preview reviewer or the approver.${
  OUTSIDE_COMMANDS.length
    ? `\n- These commands can't work inside the sandbox, so this project's settings (outsideSandboxCommands in loop.config.json) say to run them outside it: ${OUTSIDE_COMMANDS.map((c) => `\`${c}\``).join(', ')}. When your work calls for one, set Bash's dangerouslyDisableSandbox to true for that command, with whatever files or options you add to it, and for nothing else${OUTSIDE.length ? ' but the check script\'s second call' : ''}. Join no other command to it.`
    : ''
}${TYPES ? (CONFIG.writingGuide ? `\n- Words people read follow ${CONFIG.writingGuide}.` : '') : STANDING}
`

const ROLE_EFFORT = { spec: 'high', fixer: 'high', reviewer: 'high', approver: 'high' }
const SOFT_CAPS = CONFIG.softCaps || {}
// A label's own cap ("gate:ui") wins over its role's.
const capFor = (role, label) => (label && SOFT_CAPS[label]) || SOFT_CAPS[role]
// Each role runs on the model its work needs (models in the settings). A role
// listed in strongWhen moves to the strong model when the work has one of its
// marks: a builder whose task has a screen, a design risk, auth, the API or a
// risky path; design research; the UI and security gates and design previews.
// args.model forces one model for every agent.
const RISK_PATTERNS = Object.values(CONFIG.riskPaths || {}).flat().map((p) => new RegExp(p, 'i'))
// A follow-up task that edits one or two files is a small change to work
// already built: it builds on the cheaper model even in ui or auth, unless it
// is on a risk path or a new screen. 34 of 46 builders ran on Opus in
// Minerva's first feature, one-edit follow-ups among them. Retries still move
// to the strong model.
const onRiskPath = (t) => (t.files || []).some((f) => RISK_PATTERNS.some((p) => p.test(f)))
const isFollowUp = (t) => Boolean(t.followUp) || String(t.id).startsWith('follow-')
const smallFollowUp = (t) => isFollowUp(t) && (t.edits ?? (t.files || []).length) <= 2 && !t.designRisk
const marksOf = (t) =>
  smallFollowUp(t)
    ? [...(onRiskPath(t) ? ['risk'] : [])]
    : [
        ...(t.ui ? ['ui'] : []),
        ...(t.designRisk ? ['designRisk'] : []),
        ...(t.areas || []),
        ...(onRiskPath(t) ? ['risk'] : []),
      ]
const modelFor = (role, marks = []) => {
  if (MODEL) return MODEL
  const strong = CONFIG.strongModel && (CONFIG.strongWhen[role] || []).some((m) => marks.includes(m))
  return strong ? CONFIG.strongModel : (CONFIG.models || {})[role] || null
}
const run = (role, prompt, opts = {}) => {
  const { marks, ...rest } = opts
  const model = rest.model || modelFor(role, marks)
  return agent(
    `${COMMON}\n\n${prompt}${capFor(role, rest.label) ? `\n\nStop at about ${capFor(role, rest.label)} tool calls: return what you have found or done so far, in the schema, and say what is left.` : ''}`,
    {
      ...(model ? { model } : {}),
      effort: ROLE_EFFORT[role] || EFFORT,
      ...(TYPES ? { agentType: `loop-${role}` } : {}),
      ...rest,
    },
  )
}

// A fixer that returns nothing is run once more, from what is on disk. Fixer
// results used to be ignored, so a fixer that returned nothing changed nothing.
const runFixer = async (prompt, opts) => {
  const r = await fixerAttempts(prompt, opts)
  if (!r) return r
  const said = (word, list) => (list && list.length ? [`${word} ${list.join('; ')}`] : [])
  const did = r.notes || [...said('fixed', r.fixed), ...said('left', r.notFixed)].join('. ')
  if (did) result.fixersDid.push(`${opts.label}: ${did}`)
  noteRuns(r.ran, opts.label)
  return r
}
const noteRuns = (runs, by) => {
  for (const x of runs || []) {
    result.ran = result.ran.filter((y) => y.command !== x.command)
    result.ran.push({ ...x, by })
  }
}
const ranLine = (x) => `${x.command}: ${x.passed ? 'passed' : 'FAILED'} (${x.result}), run by ${x.by}`
const fixerAttempts = async (prompt, opts) => {
  const first = await run('fixer', prompt, opts).catch((e) => {
    log(`${opts.label} failed: ${(e && e.message) || e}`)
    return null
  })
  if (first) return first
  log(`${opts.label} returned nothing; one more fixer carries on from what is on disk`)
  return run(
    'fixer',
    `${prompt}\n\nAn earlier fixer of this work ended without a result. Start from \`git status\` and \`git diff\`, and finish what it left.`,
    { ...opts, label: `${opts.label}-retry` },
  ).catch(() => null)
}

// For work that is only worth having whole: a review or a spec cut short near a
// usage limit reads like a finished one that found nothing. It is run once
// more when there is room, and counts as no result when it is cut short again.
const runWhole = async (role, prompt, opts) => {
  const first = await run(role, prompt, opts)
  if (!first || !first.woundDown) return first
  log(`${opts.label} was wound down before it finished.`)
  await askSlots(1, opts.phase)
  if (stopped) return null
  const second = await run(role, prompt, { ...opts, label: `${opts.label}-again` })
  return second && !second.woundDown ? second : null
}

// Asks how many agents this run may use now, of the `want` it has work for.
// When the answer can't be read the last number stays, never more.
const askSlots = async (want, phaseName) => {
  if (!ADAPTS) return slotsNow
  const r = await control(
    `node scripts/loop/run.mjs slots --slug ${SLUG} --want ${Math.min(HARD_MAX, Math.max(1, want))}`,
    `slots-${++slotCalls}`,
    phaseName,
    2,
    null,
    { long: true },
  )
  if (r.stopped) markStopped()
  if (!r.ok || !Number.isInteger(r.slots)) {
    log(`The number of agents stays at ${slotsNow}: ${r.reason || 'the answer could not be read'}`)
    return slotsNow
  }
  const next = Math.min(HARD_MAX, r.slots)
  if (next !== slotsNow) log(`Agents at once: ${slotsNow} to ${next} (${r.level}). ${r.reason || ''}`)
  slotsNow = next
  if (next === 0) pause(r)
  return next
}
const markStopped = () => {
  if (stopped) return
  stopped = true
  log('The run was stopped. Winding down.')
}
const pause = (r) => {
  if (result.paused) return
  stopped = true
  result.paused = { reason: r.reason || 'Usage is nearly out.', resumeAt: r.resumeAt || null }
  log(`Paused for usage: ${result.paused.reason} Run the same slug again after ${r.resumeAt || 'the reset'}.`)
}

// Runs fn over items and keeps each result at its item's index (null when the
// agent failed, NOT_STARTED when the run was stopped or paused first). How
// many run at once follows askSlots: a lane beyond the number waits, and lanes
// open as it rises. A running agent is never cut off here; the guard hook
// winds agents down when usage is close to its limit.
const NOT_STARTED = Object.freeze({ notStarted: true })
const started = (r) => r !== NOT_STARTED
async function pool(items, fn, phaseName = 'Build') {
  const out = new Array(items.length).fill(NOT_STARTED)
  let next = 0
  let wake = []
  const wakeAll = () => {
    const waiting = wake
    wake = []
    for (const go of waiting) go()
  }
  const left = () => (stopped ? 0 : items.length - next)
  // One item needs no more than the agent every run is allowed.
  if (items.length > 1 || slotsNow === 0) await askSlots(items.length, phaseName)
  let busy = 0
  const lane = async (index) => {
    while (left() > 0) {
      if (index >= slotsNow) {
        await new Promise((go) => wake.push(go))
        continue
      }
      const i = next++
      busy += 1
      try {
        out[i] = await fn(items[i], i)
      } catch (e) {
        log(`An agent failed before returning: ${(e && e.message) || e}`)
        out[i] = null
      }
      busy -= 1
      // What is running still counts as wanted, so the share isn't cut below it.
      if (left() > 0) await askSlots(left() + busy, phaseName)
      wakeAll()
    }
    wakeAll()
  }
  await parallel(Array.from({ length: Math.min(HARD_MAX, items.length) }, (_, index) => () => lane(index)))
  return out
}

const result = {
  version: VERSION,
  flow: FLOW,
  tasks: [],
  built: [],
  decisions: [],
  waitingOnOwner: false,
  docFollowUps: [],
  // Follow-ups an owner said belong to a later part, each with its note.
  later: [],
  optionalFollowUps: [],
  checks: null,
  ci: null,
  gates: [],
  fixRounds: 0,
  fixTasks: [],
  minor: [],
  // What the fixers said they did, the checks agents ran themselves, and what
  // reviews, previews and their fixers left for someone else.
  fixersDid: [],
  ran: [],
  left: [],
  followUpsOpen: [],
  approval: null,
  auditTasks: null,
  report: null,
  retro: null,
  warnings: pre.warnings || [],
  stopped: false,
  // { reason, resumeAt } when usage was nearly out and the run saved and ended.
  paused: null,
}
let stopped = false
let allTasks = []
let approval = null

// A gate passes when it has no blocker, no major and no untested acceptance
// statement, worked out here, not taken from the gate. Minor findings never fail
// a gate: in Minerva's first slice the copy gate failed on 8 minors, no fixer
// got them (minors were dropped past 3 a gate), and the recheck failed it again.
// They go in result.minor and the report for the owner.
const serious = (f) => f.severity !== 'minor'
const minorLine = (gate, f) => `${gate}: ${f.where}: ${f.problem} Fix: ${f.fix}`
const keepMinor = (line) => {
  if (!result.minor.includes(line)) result.minor.push(line)
}
const judge = (g) => {
  const findings = g.findings || []
  const uncovered = g.uncovered || []
  for (const f of findings.filter((x) => !serious(x))) keepMinor(minorLine(g.gate, f))
  const pass = !g.noResult && !findings.some(serious) && !uncovered.length
  if (pass && g.pass === false && !findings.length) keepMinor(`${g.gate}: said it failed with no blocker, major or untested statement: ${g.summary}`)
  return { ...g, findings, uncovered, agentPass: g.pass, pass }
}

// The check script's failures, one per check, with the error text a fixer
// starts from. A runner failure counts as a failed check, never as a pass.
// Checks marked outsideSandbox run in a second call. One the sandbox still
// refused, or whose call never came back, is in couldNotRun: nothing says the
// code is at fault, so no fixer starts for it, and it never counts as a pass.
const runChecks = async (label) => {
  const inside = await checkCall(CHECKS, label, { long: true })
  if (!OUTSIDE.length) return inside
  const outside = await checkCall(`${CHECKS} --outside-sandbox`, `${label}-outside`, { long: true, outside: true })
  const refused = outside.runnerFailed ? [{ check: OUTSIDE.join(', '), output: outside.reason }] : outside.couldNotRun || []
  const both = (key) => [...(inside[key] || []), ...(outside[key] || [])]
  return {
    ok: inside.ok && outside.ok,
    failures: [...(inside.failures || []), ...(outside.runnerFailed ? [] : outside.failures || [])],
    passed: both('passed'),
    skipped: both('skipped'),
    ...(both('flaky').length ? { flaky: both('flaky') } : {}),
    ...(refused.length ? { couldNotRun: refused } : {}),
  }
}
const checkCall = async (cmd, label, options) => {
  const call = (name) => control(cmd, name, 'Checks', 2, null, options)
  let r = await call(label)
  // Another run's tests hold the machine: wait for them, about 8 minutes a call.
  for (let i = 2; r.busy && i <= BUSY_WAITS; i++) r = await call(`${label}-wait-${i}`)
  if (r.busy) return { ok: false, failures: [{ check: 'machine', output: r.note || 'Another heavy process kept the machine.' }] }
  if (r.runnerFailed) return { ...r, failures: [{ check: 'runner', output: r.reason }] }
  return { ...r, failures: r.failures || (r.ok ? [] : [{ check: 'checks', output: r.reason || 'The check script gave no result.' }]) }
}
const checksText = (c) =>
  !c
    ? 'did not run'
    : c.ok
      ? 'pass'
      : [
          ...(c.failures.length ? [`FAIL: ${c.failures.map((f) => f.check).join(', ')}`] : []),
          ...(c.couldNotRun ? [`could not run here: ${c.couldNotRun.map((f) => f.check).join(', ')}, which says nothing about the code`] : []),
        ].join('; ')
// Takes in what other runs merged into the base branch, so the checks and
// gates judge the change as it will merge. A conflict, or two migrations with
// one number, goes to a fixer once. Returns { updated } or { reason }.
const takeBase = async (label) => {
  if (!GITHUB) return { updated: false }
  const update = (name) => control(`node scripts/loop/ship.mjs update --slug ${SLUG}`, name, 'Checks', 2, null, { long: true })
  const first = await update(label)
  if (first.ok) return { updated: Boolean(first.updated) }
  if (!['conflict', 'migrations'].includes(first.stage)) return { reason: `${BASE} could not be taken in: ${first.reason || 'no reason given'}` }
  log(`Taking in ${BASE}: ${first.reason}`)
  const fix = await runFixer(
    `Another change merged into ${BASE} while this one was built. ${first.reason}\n\n${first.stage === 'conflict' ? `Run \`git merge --no-ff origin/${BASE}\` and resolve every conflict so both changes keep working: read what the other change was for (\`git log -p HEAD..origin/${BASE} -- <file>\`) before you choose. In docs/build-loop/ keep both sides' entries. ` : ''}The other change is merged and may have run, so its migrations stay exactly as they are; this branch's unmerged migration takes the next free number, made again with the project's own command. Run ${RUN_CHECKS}, then commit as ${COMMIT_FORM}${TRAILER}. If the two changes want different behaviour in one place, don't choose: put it in notFixed as a decision for ${OWNER}, and run \`git merge --abort\`.`,
    { label: `fix:${label}`, phase: 'Checks', schema: FIX },
  )
  for (const d of (fix && fix.notFixed) || []) result.decisions.push(`${d} (from taking in ${BASE})`)
  const again = await update(`${label}-again`)
  return again.ok ? { updated: true } : { reason: `${BASE} could not be taken in: ${again.reason || first.reason}` }
}
// Pushes the branch and opens (or updates) the pull request, then reads CI
// until it settles. The script waits at most about 9 minutes per call, so a
// long CI run takes several calls. Without GitHub the stage is skipped.
// A result for any commit but the one just pushed counts as pending: right
// after a push the pull request can still show the last commit's checks.
const runCi = async (label) => {
  if (!GITHUB) return { state: 'skipped', failing: [] }
  const pr = await control(
    `node scripts/loop/ship.mjs pr --slug ${SLUG} --title ${shq(A.title || A.goal.slice(0, 90))}`,
    `${label}-pr`,
    'CI',
    2,
    null,
    { long: true },
  )
  if (!pr.ok) return { state: 'error', reason: `The branch was not pushed: ${pr.reason || 'no reason given'}`, failing: [] }
  let ci = { state: 'pending' }
  for (let i = 0; i < CI_POLLS && ci.state === 'pending'; i++) {
    ci = await control(`node scripts/loop/ship.mjs ci --slug ${SLUG}`, `${label}-ci-${i + 1}`, 'CI', 2, null, { long: true })
    if (!ci.ok || !ci.state) ci = { state: 'error', reason: `CI could not be read: ${ci.reason || 'no reason given'}`, failing: [] }
    else if (ci.state !== 'pending' && pr.sha && ci.sha && ci.sha !== pr.sha) ci = { ...ci, state: 'pending' }
  }
  if (ci.state === 'pending') log(`CI still running after ${CI_POLLS} waits.`)
  return { ...ci, prUrl: pr.url, sha: pr.sha || ci.sha }
}
const ciPassed = (ci) => Boolean(ci) && (ci.state === 'pass' || ci.state === 'skipped' || ci.state === 'none')
// The gates start only once CI has a result for the pushed commit. In all four
// passes of Minerva's first slice the push failed, the gates read a branch CI
// never saw, and the tests gate's lead finding was "CI has not run".
const ciHasResult = (ci) => Boolean(ci) && ['pass', 'fail', 'none', 'skipped'].includes(ci.state)
const ciMissing = (ci) =>
  !ci
    ? 'CI did not run.'
    : ci.state === 'pending'
      ? `CI had no result for ${ci.sha || 'the pushed commit'} after ${CI_POLLS} waits.`
      : ci.reason || `CI is ${ci.state}.`

try {
  // --- Audit mode: the whole repo against the readiness standard ----------------
  if (has('audit')) {
    phase('Audit')
    const LENSES = [
      [
        'scale',
        'Data at scale: every list query, endpoint and page; paging with a stable order, silent caps, filtering after the limit, indexes, a query per row, a search index used as the authority.',
      ],
      [
        'access',
        'Access and tenancy: every route against every role, a record from another account or tenant, hidden controls against server refusals, handlers that rely on a parent for auth.',
      ],
      [
        'integrity',
        'Integrity, failure and operations: atomic writes, repeat safety, audit records, webhooks and background jobs, rate limits, migrations, settings read by code but set nowhere, complete screens.',
      ],
    ]
    const found = await pool(LENSES, ([lens, scope]) =>
      runWhole(
        'reviewer',
        `Audit the whole repository, not a diff, through the "${lens}" lens, against ${CONFIG.readiness}: ${scope} Report every rule that does not hold, with evidence. Name the rules you checked and found holding in the summary.`,
        { label: `audit:${lens}`, phase: 'Audit', schema: GATE },
      ).then((g) => g && { ...g, gate: lens }),
    )
    const findings = found.filter((g) => g && started(g)).flatMap((g) => g.findings.map((f) => ({ ...f, lens: g.gate })))
    log(`Audit: ${findings.length} findings`)
    // A pause here keeps the lenses' findings: the next start would pay for them again.
    if (stopped) result.auditFindings = findings
    const plan = stopped ? null : await runWhole(
      'spec',
      `Turn these readiness audit findings into a task graph that fixes them, following the change-spec skill. Group findings into tasks by the files they touch; every task's files are disjoint from any task that could run beside it. Write it to ${RUN_DIR}/audit.md with the findings table.\n\nFindings:\n${findings.map((f) => `- [${f.severity}, ${f.lens}] ${f.where}: ${f.problem} (${f.evidence}) Fix: ${f.fix}`).join('\n')}`,
      { label: 'audit:plan', phase: 'Audit', schema: SPEC },
    )
    result.auditTasks = plan ? plan.tasks : null
    if (plan && plan.tasks.length)
      await saveState(
        { pendingTasks: plan.tasks, tasks: Object.fromEntries(plan.tasks.map((t) => [t.id, { status: 'pending' }])) },
        'state-audit',
      )
  }

  // --- Spec -------------------------------------------------------------------
  let tasks = A.tasks || null
  if (!tasks && has('spec')) {
    phase('Spec')
    const spec = await runWhole(
      'spec',
      `Use the change-spec skill. Write the spec to ${SPEC_PATH} and return the task graph. Also write the same task graph, exactly the JSON array of tasks you return, to ${TASKS_PATH}, so a later run can build it without the spec stage. Every task answers the readiness questions in \`readiness\` (and, for a migration, what happens to existing data), names its areas${AREAS.length ? ` (${AREAS.join(', ')})` : ''} and any extra doc sections, lists at most two research questions, for what the repo's own docs don't settle and a builder would otherwise guess, sets designRisk for a new screen or a redesign, names the screens that show it, and owns files disjoint from any task that could run beside it. Decisions only ${OWNER} can make go in forOwner, each with your recommended answer: every choice the goal leaves open and every conflict between the project's rules and its design sources. The run stops after research until ${OWNER} answers them, so list them all now, and leave out any that the decisions ${OWNER} already made settle.${LESSONS ? `\n\nLessons from earlier runs:\n${LESSONS}` : ''}`,
      { label: 'spec', phase: 'Spec', schema: SPEC },
    )
    if (!spec && !stopped) throw new Error('The spec agent returned nothing')
    const thin = (spec ? spec.tasks : []).filter((t) => !t.readiness || t.readiness.length < 40)
    if (thin.length) throw new Error(`The spec left the readiness answers thin for: ${thin.map((t) => t.id).join(', ')}`)
    tasks = spec ? spec.tasks : []
    for (const d of (spec && spec.forOwner) || []) result.decisions.push(`${d} (from the spec)`)
    if (spec) log(
      `Spec: ${tasks.length} tasks. ${spec.forOwner && spec.forOwner.length ? `For ${OWNER}: ${spec.forOwner.join(' | ')}` : `Nothing waits on ${OWNER}.`}`,
    )
    // Never build on a decision nobody made. Minerva's first slice logged the
    // spec's questions and built on; they came back as hand-backs over four passes.
    if (spec && (spec.forOwner || []).length && has('build')) result.waitingOnOwner = true
  }
  tasks = tasks || []
  allTasks = tasks
  const ids = new Set(tasks.map((t) => t.id))
  for (const t of tasks)
    for (const d of t.dependsOn || [])
      if (!ids.has(d) && !DONE_BEFORE.has(d)) throw new Error(`Task ${t.id} depends on unknown task ${d}`)
  result.tasks = tasks.map((t) => t.id)

  // --- Research ----------------------------------------------------------------
  // One researcher per task, for at most two questions. One researcher per
  // question meant 14 researchers in Minerva's first feature, each re-reading
  // the same task.
  let wrote = has('audit') || (has('spec') && !A.tasks)
  if (has('research')) {
    const needs = tasks.filter((t) => (t.research || []).length && !DONE_BEFORE.has(t.id) && !(t.researchDocs || []).filter(Boolean).length)
    for (const t of needs)
      if (t.research.length > 2)
        log(
          `${t.id}: ${t.research.length} research questions; only the first two are answered. Left out: ${t.research
            .slice(2)
            .map((r) => r.question)
            .join(' | ')}`,
        )
    if (needs.length) {
      phase('Research')
      const design = CONFIG.design || {}
      const referenceTools = (design.referenceTools || []).join(', ')
      const SOURCES = {
        design: `${referenceTools ? `the design-reference tools on this machine (${referenceTools}; load them with ToolSearch first)` : 'web search for real, shipped products that do the same job (their public pages, help-centre screenshots and published design systems)'}, plus this project's own best screens${design.exemplars ? ` (${design.exemplars})` : ''}, following the screen-design skill: several searches by the job and by named products, at least three real references compared against what the screen has to do, one chosen with a reason. Take the structure, never the palette: this project's own design docs${(design.docs || []).length ? ` (${design.docs.join(', ')})` : ''} decide how it looks.`,
        convention: `the official documentation of the library, for the version this repo has installed${(CONFIG.officialDocs || []).length ? ` (official sites: ${CONFIG.officialDocs.join(', ')})` : ''}, fetched with WebFetch. A docs tool may help find the page, but cite the official page. Not blog posts, not answers sites, not memory. Check the version the page documents against the manifest and lockfile, and say which version the answer holds for.`,
        practice:
          'web search. Every claim names its source. Prefer standards bodies and the maintainers of the tools involved, and two sources that agree over one that sounds sure.',
        vendor:
          "the vendor's own API documentation, or a fact the repo's docs record as tested. Say plainly when the docs don't settle the question, and what the builder should do then.",
      }
      await pool(needs, (t) => {
        const questions = t.research.slice(0, 2)
        const doc = `docs/build-loop/research/${SLUG}/${t.id}.md`
        return run(
          'researcher',
          `Use the question-research skill. Answer ${questions.length === 1 ? 'this question' : 'these questions'} for one task: ${t.title}. ${t.brief}\n\n${questions
            .map((r, i) => `Question ${i + 1} (${r.kind}): ${r.question}\nSources: ${SOURCES[r.kind]}`)
            .join('\n\n')}\n\nWrite the decisions to ${doc}: for each question a "## Question N" heading with the decision first, then one "## Sources" section at the end with what you ruled out and why. Return its path, and the decisions in one line each.`,
          {
            label: `research:${t.id}`,
            phase: 'Research',
            schema: RESEARCH,
            marks: [...new Set(questions.map((r) => r.kind))],
          },
        ).then((res) => {
          if (res) t.researchDocs = [res.doc]
          return res
        })
      })
      wrote = true
    }
  }

  // The spec, the task graph and the research. Left uncommitted, they kept the
  // base branch from being taken in, and with it every check and gate.
  if (wrote) {
    const kept = await control(`node scripts/loop/run.mjs commit --slug ${SLUG}`, 'commit-records', 'Research')
    if (!kept.ok) log(`The spec and research files were not committed: ${kept.reason || 'no reason given'}`)
  }

  // A run that stops before the build hands back the whole task graph, with
  // the research decisions it found, for the lead to pass as args.tasks next.
  if (!has('build') && tasks.length) result.taskGraph = tasks
  if (result.waitingOnOwner)
    log(
      `Stopped after research: ${result.decisions.length} decision${result.decisions.length === 1 ? '' : 's'} for ${OWNER} before anything builds. Answer them in args.decisions and run again with the same slug.`,
    )
  const going = !result.waitingOnOwner && !(stopped && !tasks.length)

  // --- Build -------------------------------------------------------------------
  const done = new Set()
  const blocked = new Set()
  // Follow-ups their owner closed without building: the change was there
  // already, or it belongs to a later part (those are in result.later).
  const closed = new Set()
  const forLater = new Set()
  // Why each blocked task stopped, from its builder's or owner's notes, so the
  // log, the state and the report can say it.
  const blockedWhy = {}
  const openFollowUps = []
  // Minor findings of the previews that no fixer has been given.
  const previewMinors = []
  // The file a finding cites, as git prints it: no line, quotes or "./".
  const fileOf = (where) =>
    String(where || '')
      .trim()
      .replace(/^[`'"]+/, '')
      .split(/[\s:(,`'"]/)[0]
      .replace(/^\.\//, '')
  const isPath = (file) => Boolean(file) && /[./]/.test(file)
  let followCount = 0
  const owns = (t, file) => t.files.some((o) => file === o || file.startsWith(o.replace(/\/?$/, '/')))
  const overlap = (a, b) =>
    a.some((f) =>
      b.some((o) => f === o || f.startsWith(o.replace(/\/?$/, '/')) || o.startsWith(f.replace(/\/?$/, '/'))),
    )
  const record = async (wave) => {
    const r = await saveState(
      {
        tasks: Object.fromEntries(
          tasks.map((t) => [
            t.id,
            done.has(t.id)
              ? { status: 'done' }
              : blocked.has(t.id)
                ? { status: 'blocked', reason: blockedWhy[t.id] || 'no reason recorded' }
                : { status: 'pending' },
          ]),
        ),
        followUps: openFollowUps,
        // Only the follow-up tasks this run made: the planned tasks' briefs are
        // in tasks.json already, and the runner wrote them all out again with
        // every save.
        pendingTasks: tasks.filter((t) => !done.has(t.id) && isFollowUp(t)),
      },
      `state-${wave}`,
    )
    if (r.stopped) markStopped()
    if (r.slots === 0) pause(r)
    return r
  }

  const fill = (command, files) => command.replace('{files}', files.map(shq).join(' '))
  // A builder check is a command with {files}, or { name, command, files }
  // where files is a pattern: that check gets only the task's files that match
  // it, and is left out when none do.
  const builderCommands = (t) =>
    (CONFIG.builderChecks || []).flatMap((c) => {
      const command = typeof c === 'string' ? c : c && c.command
      if (!command) return []
      const mine = typeof c === 'string' || !c.files ? t.files : t.files.filter((f) => new RegExp(c.files).test(f))
      return mine.length ? [fill(command, mine)] : []
    })
  const builderChecks = (t) =>
    builderCommands(t).length
      ? `run these on your files only, once: ${builderCommands(t).map((c) => `\`${c}\``).join(', ')}`
      : 'run the fast checks on your own files only (the linter with fix, the unit tests near them)'
  const taskBrief = (t) => `"${t.id}": ${t.title}

${t.brief}

You own these files and folders, and only these: ${t.files.join(', ')}${isFollowUp(t) ? '\nYou also own the tests beside them (the same name with .test or .spec), whether or not they exist yet.' : ''}
Readiness answers for this task: ${t.readiness || `none given: hold the task to ${CONFIG.readiness}`}
Acceptance:${(t.acceptance || []).map((a) => `\n- ${a}`).join('')}`
  const hasResearch = (t) => (t.researchDocs || []).filter(Boolean).length > 0
  const contextCmd = (t) =>
    `node scripts/loop/context.mjs --task ${shq(t.id)} --areas ${shq((t.areas || []).join(',') || 'none')} --sections ${shq((t.sections || []).join(','))}${hasResearch(t) ? ` --research ${shq(t.researchDocs.filter(Boolean).join(','))}` : ''} --files ${shq(t.files.join(','))}`
  const RESEARCH_RULE = "Follow the research decisions; cite a design decision's chosen reference in the component's doc comment."
  const SCREEN_RULE =
    "Design a task with a screen yourself with the screen-design skill, from its research decision: name the shape, diff against the project's closest existing screen, climb the surface ladder no higher than needed, and design every state (full, empty, loading, failed)."
  const buildPrompt = (t) => `Build task ${taskBrief(t)}

Start by running \`${contextCmd(t)}\` and read the file it writes: it replaces reading the docs in full.${hasResearch(t) ? ` ${RESEARCH_RULE}` : ''}${t.ui ? `\nThis task has a screen. ${SCREEN_RULE} You can't render it; the preview or UI gate will.` : ''}
An earlier run may have been cut off part way, so check \`git diff --stat -- <your files>\` and carry on from what is there.
Stop at about ${TURN_CAP} tool calls: if the task isn't finished by then, return status "partial" with what is left in notes.
When the code is written, ${builderChecks(t)}. Don't typecheck the whole project, build or run end-to-end tests: the integrator, the gates and CI do. List every change you need in a file you don't own as a follow-up, marking decision: true on one that needs the lead or ${OWNER} to choose, and every convention you set.`

  // A retry, whether the first attempt returned nothing or stopped part way,
  // runs on the strong model: the cheaper model already had its turn.
  // A builder that can't even start (a bad prompt, a refused agent) used to
  // vanish into pool's null and leave the task blocked with no reason. Now the
  // error becomes the task's failed result and goes in the log.
  const buildOne = async (t, phaseName) => {
    try {
      return await buildAttempts(t, phaseName)
    } catch (e) {
      const reason = `The builder could not start: ${(e && e.message) || e}`
      log(`${t.id}: ${reason}`)
      return { id: t.id, status: 'failed', changedFiles: [], notes: reason, conventions: [], followUps: [] }
    }
  }
  const buildAttempts = async (t, phaseName) => {
    const escalate = t.partials && CONFIG.strongModel ? { model: MODEL || CONFIG.strongModel } : {}
    const first = await run('builder', buildPrompt(t), {
      label: `build:${t.id}`,
      phase: phaseName,
      schema: BUILD,
      marks: marksOf(t),
      ...escalate,
    })
    if (first) return first
    log(`${t.id} returned nothing; trying once more from what is on disk`)
    const second = await run(
      'builder',
      `${buildPrompt(t)}\n\nAn earlier attempt at this task ended without a result. Start from \`git diff --stat -- <your files>\` and finish what it left.`,
      {
        label: `build:${t.id}-retry`,
        phase: phaseName,
        schema: BUILD,
        marks: marksOf(t),
        ...(CONFIG.strongModel ? { model: MODEL || CONFIG.strongModel } : {}),
      },
    )
    return (
      second || {
        id: t.id,
        status: 'failed',
        changedFiles: [],
        notes: 'Two attempts returned no result.',
        conventions: [],
        followUps: [],
      }
    )
  }

  const absorb = (t, r) => {
    if (r && r.status === 'done') done.add(t.id)
    else if (r && isFollowUp(t) && ['already-done', 'later'].includes(r.status)) {
      done.add(t.id)
      closed.add(t.id)
      if (r.status === 'later') {
        forLater.add(t.id)
        result.later.push(`${(t.acceptance || []).join('; ') || t.title}: ${r.notes}`)
      }
    }
    // Wound down near a usage limit is no strike against the task, within reason.
    else if (r && r.status === 'partial' && (r.woundDown ? (t.windDowns = (t.windDowns || 0) + 1) < 5 : (t.partials = (t.partials || 0) + 1) < 2))
      t.brief += `\n\nAn earlier attempt stopped early. What it said was left: ${r.notes}`
    else {
      blocked.add(t.id)
      blockedWhy[t.id] = (r && r.notes) || 'The agent returned no result.'
    }
    if (r) result.built.push({ ...r, id: t.id })
    for (const f of (r && r.followUps) || []) {
      if (f.decision) {
        result.decisions.push(`${f.file}: ${f.change} (from ${t.id})`)
        continue
      }
      const pending = tasks.find((o) => !done.has(o.id) && o.id !== t.id && owns(o, f.file))
      if (pending) pending.brief += `\n\nFollow-up from ${t.id}: ${f.change} (${f.file})`
      else openFollowUps.push({ ...f, from: t.id })
    }
  }

  // Follow-ups become as few tasks as the files allow: optional ones are
  // notes, docs go to the Document stage, a request only a gate can carry out
  // goes to its brief, and the rest group by the task that owns the file,
  // else by folder.
  const isDoc = (file) => /\.mdx?$/.test(file)
  const gateNotes = { tests: [], ui: [] }
  // A follow-up goes to a gate as a note only when it is addressed to one
  // ("Tests gate: run it with --repeat-each=3"), and the log says so. Anything
  // else that mentions e2e, a test run or a screenshot is work: in Minerva's
  // first slice "the e2e build would not start" became a note for the tests
  // gate and nothing fixed it. A finding carried from a gate is never a note.
  const gateFor = (f) =>
    f.finding
      ? null
      : /^\s*(ui gate|preview)\b/i.test(f.change)
        ? 'ui'
        : /^\s*tests gate\b|--repeat-each/i.test(f.change)
          ? 'tests'
          : null
  // The tests of these files that the task owning them lists: the same name
  // up to its first dot (list.server.ts and list.test.ts).
  const testsBeside = (files, owner) => {
    const stem = (f) => f.split('/').pop().split('.')[0]
    const isTest = (f) => /\.(test|spec)\.\w+$/.test(f)
    return ((owner && owner.files) || []).filter((f) => isTest(f) && files.some((x) => !isTest(x) && stem(x) === stem(f)))
  }
  const followUpTasks = () => {
    const groups = {}
    for (const f of openFollowUps.splice(0)) {
      if (/^\s*optional/i.test(f.change)) {
        result.optionalFollowUps.push(`${f.file}: ${f.change}`)
        continue
      }
      const gate = gateFor(f)
      if (gate) {
        gateNotes[gate].push(`${f.file}: ${f.change} (from ${f.from})`)
        log(`A follow-up from ${f.from} goes to the ${gate} gate as a note: ${f.change}`)
        continue
      }
      if (isDoc(f.file)) {
        result.docFollowUps.push(`${f.file}: ${f.change} (from ${f.from})`)
        continue
      }
      const owner = tasks.find((o) => owns(o, f.file))
      const key = owner ? `task:${owner.id}` : f.file.split(/[ ,(]/)[0].split('/').slice(0, -1).join('/') || f.file
      ;(groups[key] = groups[key] || { owner, items: [] }).items.push(f)
    }
    return Object.values(groups).map(({ owner, items }) => {
      followCount += 1
      const files = [...new Set(items.map((f) => f.file.split(/[ ,(]/)[0]))]
      return {
        id: `follow-${followCount}`,
        followUp: true,
        title: `Follow-ups in ${files.join(', ')}`,
        brief: `Make these changes other builders needed:\n${items.map((f) => `- ${f.file}: ${f.change} (from ${f.from})`).join('\n')}`,
        // Tests ship with the code, so the task owns those beside its files too.
        files: [...new Set([...files, ...testsBeside(files, owner)])],
        edits: files.length,
        dependsOn: [],
        areas: owner ? owner.areas : [],
        sections: owner ? owner.sections : [],
        acceptance: items.map((f) => f.change),
        projects: owner ? owner.projects : [],
        ui: owner ? owner.ui : false,
        readiness: owner ? owner.readiness : 'As the file owner decided.',
      }
    })
  }

  if (has('build') && going) {
    for (const t of pre.pendingTasks || [])
      if (!ids.has(t.id)) {
        tasks.push(t)
        ids.add(t.id)
      }
    // A run with no spec stage builds the task graph the lead passes as
    // args.tasks: the array in tasks.json, or taskGraph from the run that
    // stopped before the build (which also names the research decisions). An
    // agent used to copy tasks.json back word for word: about 35k tokens
    // written and 77 seconds (Minerva, first slice).
    if (!A.tasks && !has('spec'))
      throw new Error(
        `No task graph for ${SLUG}: a run without the spec stage builds args.tasks. Pass the array in ${TASKS_PATH} (or taskGraph from the run that wrote it) as args.tasks; tasks done in earlier runs are skipped.`,
      )
    const missing = (pre.pendingTaskIds || []).filter((id) => !ids.has(id) && !DONE_BEFORE.has(id))
    if (missing.length)
      log(
        `The state lists ${missing.length} pending tasks that neither the preflight nor ${TASKS_PATH} carried (${missing.join(', ')}); pass them as args.tasks to build them.`,
      )
    if (!tasks.length)
      throw new Error(
        `Nothing to build for ${SLUG}: the task graph is empty and the state holds no follow-ups. Pass tasks, or run the spec or audit stage first.`,
      )
    openFollowUps.push(...(pre.openFollowUps || []))
    followCount = tasks.filter((t) => t.id.startsWith('follow-')).length
    // Follow-ups and findings an earlier run left open become tasks now, so
    // they are built even when every planned task is done.
    for (const f of followUpTasks()) {
      tasks.push(f)
      ids.add(f.id)
    }
    for (const t of tasks) if (t.skip || DONE_BEFORE.has(t.id)) done.add(t.id)
    for (const id of DONE_BEFORE) done.add(id)
    let allowance = Infinity
    let wave = 0
    const remaining = () => tasks.filter((t) => !done.has(t.id) && !blocked.has(t.id))
    // The spend comes back with each state save, so there is no separate
    // usage call after each wave.
    const overBudget = (saved) => {
      const spent = saved || {}
      if (A.allowOverBudget || !(spent.context > CONFIG.budgetTokens)) return false
      log(
        `Build paused: the run has read ${Math.round(spent.context / 1e6)}M tokens against a ${Math.round(CONFIG.budgetTokens / 1e6)}M budget.`,
      )
      return true
    }
    const preview = async (t) => {
      if (!SCREENS) return
      const review = await runWhole(
        'gate',
        `Preview review of task "${t.id}" (${t.title}) before anything builds on it. Use the screen-verify skill on these screens only: ${(t.routes || []).join(', ') || 'the screens it changed'}. Judge it strictly against the project's design docs, the screen-design skill and its research decision. Fix nothing.`,
        { label: `preview:${t.id}`, phase: 'Preview', schema: GATE, marks: ['preview'] },
      )
      if (!review) return
      const gate = `preview:${t.id}`
      const { pass } = judge({ ...review, gate })
      result.left.push(...(review.followUps || []).map((f) => `${f} (from ${gate})`))
      const small = review.findings.filter((f) => !serious(f))
      let fix = null
      if (!pass)
        fix = await runFixer(
          `Fix the preview findings for task "${t.id}" in its files (${t.files.join(', ')}):\n${review.findings.map((f) => `- [${f.severity}] ${f.where}: ${f.problem} Fix: ${f.fix}`).join('\n')}\n\nBefore you return, shoot the screens you changed with the screen-verify skill's script and look at them.${FLOW === 'owner' ? ` Then commit as ${COMMIT_FORM}${TRAILER}.` : ''}`,
          { label: `fix:preview-${t.id}`, phase: 'Preview', schema: FIX },
        )
      result.left.push(...((fix && fix.notFixed) || []).map((n) => `${n} (from fix:${gate.replace(':', '-')})`))
      // Its fixer had the minor findings too. One whose file it never changed
      // waits for the fix round, if there is one.
      for (const f of small)
        if (fix && (fix.changedFiles || []).includes(fileOf(f.where))) result.minor = result.minor.filter((m) => m !== minorLine(gate, f))
        else if (FLOW === 'owner' && isPath(fileOf(f.where))) previewMinors.push({ ...f, gate })
    }

    // --- The owner flow ------------------------------------------------------
    // Tasks are grouped by their dependencies (a task, what it depends on and
    // what depends on it). Each task gets one owner, in dependency order within
    // its group, who writes the tests first, builds, runs the checks a waves
    // builder can't, and commits. After the group's last owner the loop starts
    // a fresh reviewer that never saw the owners' reasoning, and one fixer
    // takes what it found. The loop runs that review because an agent inside a
    // workflow can't start a subagent of its own.
    const ownerPrompt = (t) => `You own task ${taskBrief(t)}

${isFollowUp(t) ? `Another agent asked for this. Look at the branch as it is now before you change anything. If the change is there already, change nothing and return status "already-done", with the commit or line that shows it in notes. If it belongs to a later part and not to this run, change nothing and return status "later", with what that part has to do in notes. Otherwise build it.\n\n` : ''}Build it, prove it with tests, and commit it. Prepared reading: \`${contextCmd(t)}\`${hasResearch(t) ? `\n${RESEARCH_RULE}` : ''}

How to work:
1. Run the prepared-reading command and read the file it writes: it replaces reading the docs in full. If an earlier owner left work (\`git log --oneline ${DIFF_BASE}..HEAD\`, \`git status\`), carry on from it.
2. Write the unit tests and the end-to-end tests for its acceptance statements first, and run the unit tests to see them fail. Then write the code until they pass.
3. Check it yourself: ${builderCommands(t).length ? `${builderCommands(t).map((c) => `\`${c}\``).join(', ')}, then ` : ''}${RUN_CHECKS}${(t.projects || []).length && CONFIG.tests && CONFIG.tests.e2e ? `, and the end-to-end suites it touches (${t.projects.join(', ')}) with \`${CONFIG.tests.e2e}\`` : ''}. The heavy lock allows one of these on the machine at a time: if it is busy or a command is refused, say so in checks and carry on, because CI runs them.
4. Commit it as ${COMMIT_FORM}${TRAILER}.
${t.ui ? `${SCREEN_RULE} A screenshot review runs after you for a task with a design risk, and the UI gate for every screen.\n` : ''}
A fresh reviewer reads the group's change after its last owner, so don't review your own work beyond the checks. Touch only the files this task owns. If you didn't finish, return status "partial" with what is left in notes. Return the task's result and each check you ran with its last result.`
    const groupsOf = (todo) => {
      const parent = Object.fromEntries(todo.map((t) => [t.id, t.id]))
      const root = (id) => (parent[id] === id ? id : (parent[id] = root(parent[id])))
      for (const t of todo) for (const d of t.dependsOn || []) if (d in parent) parent[root(d)] = root(t.id)
      const byRoot = {}
      for (const t of todo) (byRoot[root(t.id)] = byRoot[root(t.id)] || []).push(t)
      const inOrder = (list) => {
        const out = []
        const seen = new Set()
        const visit = (t) => {
          if (seen.has(t.id)) return
          seen.add(t.id)
          for (const d of t.dependsOn || []) {
            const o = list.find((x) => x.id === d)
            if (o) visit(o)
          }
          out.push(t)
        }
        list.forEach(visit)
        return out
      }
      return Object.values(byRoot).map(inOrder)
    }
    const ownOne = async (t, suffix) => {
      const label = `own:${t.id}${suffix}`
      const opts = { phase: 'Build', schema: OWNED, marks: marksOf(t) }
      const first = await run('owner', ownerPrompt(t), { label, ...opts })
      if (first) return first
      log(`${label} returned nothing; one more owner carries on from what is committed`)
      return run(
        'owner',
        `${ownerPrompt(t)}\n\nAn earlier owner of this task ended without a result. Start from \`git log --oneline ${DIFF_BASE}..HEAD\` and \`git status\`, and finish what it left.`,
        { label: `${label}-retry`, ...opts },
      )
    }
    let groupsLeft = 0
    const ownGroup = async (group, suffix) => {
      for (const t of group) {
        // A group can be hours of owners one after the other, so ask between them.
        if (t !== group[0] && !stopped) await askSlots(groupsLeft, 'Build')
        if (stopped) break
        // A dependency left partial or blocked holds this task back; a second
        // pass, or the lead, picks it up.
        if ((t.dependsOn || []).some((d) => !done.has(d))) continue
        let startError = null
        const o = await ownOne(t, suffix).catch((e) => {
          startError = `The owner could not start: ${(e && e.message) || e}`
          log(`${t.id}: ${startError}`)
          return null
        })
        const r = (o && (o.tasks || []).find((x) => x.id === t.id)) || {
          id: t.id,
          status: 'blocked',
          changedFiles: [],
          notes: startError || (o ? 'The owner returned no result for this task.' : 'Two owners returned no result.'),
          conventions: [],
          followUps: [],
        }
        absorb(t, r)
      }
      const built = group.filter((t) => done.has(t.id) && !closed.has(t.id))
      if (!built.length) return
      const name = built.map((t) => t.id).join('+')
      const review = await runWhole(
        'reviewer',
        `Fresh review of a change you didn't see being built, for these tasks: ${built.map((t) => `${t.id}: ${t.files.join(', ')}`).join('; ')}. Read \`git diff ${DIFF_BASE}...HEAD\` on those files and review it against ${CONFIG.readiness}, the security-check skill's checklist and the project's writing rules. Check each acceptance statement has a test:\n${built.flatMap((t) => (t.acceptance || []).map((a) => `- ${t.id}: ${a}`)).join('\n')}\nEvery finding needs evidence (file and line). Fix nothing.`,
        { label: `review:${name}${suffix}`, phase: 'Build', schema: GATE },
      )
      result.left.push(...((review && review.followUps) || []).map((f) => `${f} (from review:${name}${suffix})`))
      if (review && review.findings.length) {
        const fix = await runFixer(
          `Fix the fresh review's findings for tasks ${built.map((t) => t.id).join(', ')}, in their files (${built.flatMap((t) => t.files).join(', ')}):\n${review.findings.map((f) => `- [${f.severity}] ${f.where}: ${f.problem} (${f.evidence}) Fix: ${f.fix}`).join('\n')}\n\nFix every blocker and major and the quick safe minors, re-run the checks they touch (the check script is ${RUN_CHECKS}), and commit as ${COMMIT_FORM}${TRAILER}. If a finding is wrong, say why. Never make a check pass by moving the bar: a change to a budget, baseline, threshold, waiver or test expectation goes in notFixed as a decision for the lead.`,
          { label: `fix:review-${name}${suffix}`, phase: 'Build', schema: FIX },
        )
        result.left.push(...((fix && fix.notFixed) || []).map((n) => `${n} (from fix:review-${name}${suffix})`))
        log(
          `${name}: the fresh review found ${review.findings.length}${fix ? `, ${fix.fixed.length} fixed${fix.notFixed.length ? `. Left: ${fix.notFixed.join('; ')}` : ''}` : ', and the fixer returned nothing'}`,
        )
      } else if (review) log(`${name}: the fresh review found nothing`)
    }
    // Two passes for the planned tasks, and a third for follow-ups alone. What
    // is left after it goes to the hand-back, not to more owners.
    const forPass = (pass) => (pass < 2 ? remaining() : remaining().filter(isFollowUp))
    for (let pass = 0; FLOW === 'owner' && pass < 3 && !stopped && forPass(pass).length && allowance > 0; pass++) {
      const groups = groupsOf(forPass(pass))
      log(`Owners${pass ? ` (pass ${pass + 1})` : ''}: ${groups.map((g) => g.map((t) => t.id).join(' > ')).join(' | ')}`)
      const suffix = pass ? `-pass${pass + 1}` : ''
      groupsLeft = groups.length
      await pool(groups, (g) => ownGroup(g, suffix).finally(() => (groupsLeft -= 1)))
      for (const t of groups.flat().filter((x) => x.designRisk && done.has(x.id))) {
        await preview(t)
        t.designRisk = false
      }
      const follows = followUpTasks()
      tasks.push(...follows)
      for (const f of follows) ids.add(f.id)
      if (overBudget(await record(`owners-${pass + 1}`))) allowance = 0
    }

    // --- The waves flow ------------------------------------------------------
    while (FLOW === 'waves' && !stopped && remaining().length && allowance > 0) {
      // Risky tasks go first, alone, and only their prerequisites may build
      // before them.
      const risky = remaining().filter((t) => t.designRisk)
      const needed = new Set()
      const visit = (id) => {
        const t = tasks.find((x) => x.id === id)
        for (const d of (t && t.dependsOn) || [])
          if (!needed.has(d)) {
            needed.add(d)
            visit(d)
          }
      }
      for (const t of risky) visit(t.id)
      const depsDone = (t) => (t.dependsOn || []).every((d) => done.has(d))
      const riskyReady = risky.filter(depsDone)
      const ready = remaining().filter(
        (t) => depsDone(t) && (!risky.length || (riskyReady.length ? t.designRisk : needed.has(t.id))),
      )
      if (!ready.length) {
        log(
          `Build stopped: ${remaining()
            .map((t) => t.id)
            .join(', ')} wait on blocked or circular dependencies`,
        )
        break
      }
      wave += 1
      const builtBefore = result.built.length
      if (riskyReady.length) {
        const t = riskyReady[0]
        log(`Preview: ${t.id}`)
        const r = await buildOne(t, 'Preview')
        allowance -= 1
        if (r && r.status === 'done') await preview(t)
        t.designRisk = false
        absorb(t, r)
      } else {
        const owned = []
        const batch = []
        for (const t of ready) {
          if (batch.length >= allowance) break
          if (!overlap(t.files, owned)) {
            batch.push(t)
            owned.push(...t.files)
          }
        }
        log(`Wave ${wave}: ${batch.map((t) => t.id).join(', ')}`)
        const results = await pool(batch, (t) => buildOne(t, 'Build'))
        // A task the run paused before stays to be built, not blocked.
        const ran = results.filter(started).length
        allowance -= ran
        results.forEach((r, i) => started(r) && absorb(batch[i], r))
        if (!ran) {
          await record(wave)
          break
        }
      }
      const follows = followUpTasks()
      tasks.push(...follows)
      for (const f of follows) ids.add(f.id)
      phase('Integrate')
      const builtThisWave = result.built
        .slice(builtBefore)
        .filter((b) => b.status === 'done')
        .map((b) => `${b.id}: ${b.notes.slice(0, 160)}`)
      const integration = await run(
        'integrator',
        `Wave ${wave} just finished. Run ${RUN_CHECKS} once and fix only what fails where the tasks meet (imports, types, shared components, tests that asserted the old behaviour). Then commit everything in the worktree as ${COMMIT_FORM}, with a body that says what the wave built${TRAILER}. Return the check script's result.\n\nBuilt in this wave:\n${builtThisWave.map((b) => `- ${b}`).join('\n') || '- nothing finished'}`,
        { label: `integrate:wave-${wave}`, phase: 'Integrate', schema: GATE },
      )
      if (integration && !integration.pass) log(`Checks after wave ${wave} still failing: ${integration.summary}`)
      if (overBudget(await record(wave))) allowance = 0
    }
    if (blocked.size) log(`Blocked tasks: ${[...blocked].map((id) => `${id} (${blockedWhy[id] || 'no reason recorded'})`).join('; ')}`)
    if (remaining().length && allowance <= 0)
      log(`Budget reached: ${remaining().length} tasks left for the next run (the same slug resumes them).`)
    result.followUpsOpen = openFollowUps
    result.notDone = tasks
      .filter((t) => !done.has(t.id))
      .map((t) => `${t.id} (${blocked.has(t.id) ? `blocked: ${blockedWhy[t.id] || 'no reason recorded'}` : 'not reached'})`)
  }

  // --- Verify: scripts, then CI, then the gates that need judgement --------------
  const waitsOnBlocked = (t, seen = new Set()) =>
    blocked.has(t.id) ||
    (t.dependsOn || []).some((d) => {
      if (seen.has(d)) return false
      seen.add(d)
      const o = tasks.find((x) => x.id === d)
      return Boolean(o) && !done.has(d) && waitsOnBlocked(o, seen)
    })
  const leftOut = has('build') ? tasks.filter((t) => !done.has(t.id)) : []
  // Every planned task the state knows is unfinished, whatever this run
  // loaded. Gates, docs and the approver over part of a change read as much as
  // over all of it, and their verdict is about the wrong thing.
  const unseen = (pre.unfinishedTaskIds || []).filter((id) => !ids.has(id) && !done.has(id))
  if (has('build') && unseen.length)
    log(
      `The state lists ${unseen.length} unfinished tasks this run never loaded (${unseen.join(', ')}). Verify and approve wait until they are built.`,
    )
  const allBuilt =
    !has('build') ||
    (!unseen.length &&
      // In the owner flow an unbuilt follow-up never keeps the finished work
      // from its checks and gates.
      leftOut.every((t) => waitsOnBlocked(t) || (FLOW === 'owner' && isFollowUp(t))) &&
      (!leftOut.length || tasks.some((t) => done.has(t.id))))
  const checked = tasks.filter((t) => !leftOut.includes(t) && !forLater.has(t.id))
  const notBuilt = [...leftOut.filter((t) => !isFollowUp(t)).map((t) => t.id), ...unseen]
  const followUpsLeft = leftOut.filter(isFollowUp)
  // Why no gate judged this change, or null when one did.
  const noGateRan = () =>
    result.gates.some((g) => !g.noResult)
      ? null
      : !has('verify')
        ? 'this run left the verify stage out.'
        : !allBuilt
          ? `planned work is left to build (${notBuilt.join(', ') || leftOut.map((t) => t.id).join(', ')}).`
          : result.verifyStopped || result.gates.map((g) => g.summary).join(' ') || 'none of the gates asked for applied to it.'
  const projects = [...new Set(checked.flatMap((t) => t.projects || []))]
  const uiTasks = checked.filter((t) => t.ui)
  const apiTasks = checked.filter((t) => (t.areas || []).includes('api'))
  const acceptance = checked.flatMap((t) => (t.acceptance || []).map((a) => `${t.id}: ${a}`))
  const checkedBy = (tag) =>
    acceptance.filter((a) => (tag === 'tests' ? !/\[(ui|script|deployed)\]/.test(a) : a.includes(`[${tag}]`)))
  const notesFor = (g) =>
    gateNotes[g] && gateNotes[g].length ? `\nBuilders also asked for:\n${gateNotes[g].map((n) => `- ${n}`).join('\n')}` : ''
  const ciText = () =>
    !GITHUB
      ? `CI is off for this project, so you run the tests yourself under the machine's lock${CONFIG.tests && CONFIG.tests.e2e ? `: \`${CONFIG.tests.e2e}\` for the suites these tasks touch` : ''}.`
      : result.ci
        ? `CI on the pull request: ${result.ci.state}.${(result.ci.failing || []).length ? ` Failing: ${result.ci.failing.map((f) => `${f.name} (${f.url || 'no link'})`).join('; ')}.` : ''}${(result.ci.missingProjects || []).length ? ` Test suites these tasks touch that CI doesn't run: ${result.ci.missingProjects.join(', ')}.` : ''}`
        : 'CI did not run.'
  // Gates leave docs/build-loop/ out: the Document stage rewrites the run's
  // report afterwards, and copy and docs flagged it as out of date every pass.
  const SCOPE = `-- . ':(exclude)docs/build-loop'`
  const diffFrom = (from) => `git diff ${from}...HEAD ${SCOPE}`
  // What each gate found on an earlier pass of this slug, and the commit it
  // judged, from the state (older gate names mapped to the gate that took them
  // over). A later pass reads only the diff since that commit, with its own
  // earlier findings to check again.
  const earlierGates = {}
  for (const [name, rec] of Object.entries(pre.gates || {}))
    for (const g of GATE_OF[name] || [name]) {
      if (!rec || !/^[0-9a-f]{7,40}$/.test(String(rec.sha || ''))) continue
      const e = (earlierGates[g] = earlierGates[g] || { sha: rec.sha, findings: [] })
      e.findings.push(...(rec.findings || []))
    }
  const scopeFor = (g) => {
    const e = earlierGates[g]
    if (!e) return `Review ${diffFrom(DIFF_BASE)} and the untracked files.`
    return `An earlier pass of this change gated commit ${e.sha}. Review only ${diffFrom(e.sha)} and the untracked files: what was judged before needs no second read. If \`git merge-base --is-ancestor ${e.sha} HEAD\` fails, the branch was rewritten, so review ${diffFrom(DIFF_BASE)} instead. Check whether each of your earlier findings still holds, and report the ones that do: ${e.findings.length ? `\n${e.findings.map((f) => `- ${f}`).join('\n')}\n` : 'none. '}`
  }
  const queryTasks = checked.filter(
    (t) =>
      (t.areas || []).some((a) => a === 'data' || a === 'api') ||
      (t.files || []).some((f) => (CONFIG.migrations && new RegExp(CONFIG.migrations).test(f)) || /(^|\/)(db|queries|query|schema|models?|repositor(y|ies))(\/|\.|$)/i.test(f)),
  )
  const featureFiles = () => checked.map((t) => `${t.id}: ${t.files.join(', ')}`).join('; ')
  const GATE_PROMPTS = {
    tests: () =>
      `Gate: tests. Use the tests-judge skill. ${scopeFor('tests')} ${ciText()} Read each failure's log and say whether the app, the test or a known flake is at fault. A test suite these tasks touch that CI doesn't run is a major finding against ${(CONFIG.ci && CONFIG.ci.workflowFile) || 'the CI workflow'}. Then trace every acceptance statement below to the unit or end-to-end test that proves it; list each one nothing checks in \`uncovered\`.\n${checkedBy('tests')
        .map((a) => `- ${a}`)
        .join('\n')}${notesFor('tests')}`,
    ui: () =>
      `Gate: UI. Use the screen-verify skill. ${scopeFor('ui')} Screens this run changed: ${uiTasks.map((t) => `${t.id} (${(t.routes || []).join(', ') || t.title})`).join('; ') || 'none'}.${earlierGates.ui ? ' Shoot only the screens whose files changed since that commit and the screens your earlier findings name,' : ' Shoot them'} at every width and theme the settings name, look at every shot, and report strictly against the project's design docs and the screen-design skill.${
        checkedBy('ui').length ? ` Also judge these statements:\n${checkedBy('ui').map((a) => `- ${a}`).join('\n')}` : ''
      }${notesFor('ui')}`,
    // Security, readiness-access, and readiness-scale and the API checks when
    // the change touches queries or the API. Each finding names its lens, so
    // the report keeps the kinds the separate gates used to give.
    access: () => {
      const lenses = ['security', 'access', ...(queryTasks.length ? ['scale'] : []), ...(apiTasks.length ? ['api'] : [])]
      const feature = earlierGates.access
        ? 'the code that diff touches and what calls it'
        : `the whole feature this run touched (its tasks: ${featureFiles()}), which is wider than the diff`
      return `Gate: access. ${scopeFor('access')} 1) Security: use the security-check skill on that diff. 2) Access and tenancy: review ${feature}, against ${CONFIG.readiness}: every route against every role, a record from another account or tenant, hidden controls against server refusals, and auth in each handler rather than in a parent.${
        queryTasks.length
          ? ` 3) These tasks change queries (${queryTasks.map((t) => t.id).join(', ')}), so review them through the data-at-scale lens too: paging with a stable order, bounded queries and silent caps, filtering after the limit, indexes, a query per row, and a search index used as the authority.`
          : ''
      }${
        apiTasks.length
          ? ` ${queryTasks.length ? 4 : 3}) These tasks change an API other code or other people depend on (${apiTasks.map((t) => t.id).join(', ')}). Check every change a client can see: a removed or renamed field, a field whose type or meaning changed, a request field that became required, a changed status code or error shape, a removed route. Each of these breaks existing clients and is a blocker whose fix is a decision for ${OWNER} (a new version, a deprecation period), never a quiet code change. Check new fields and routes are documented the way the repo documents its API, and that any generated API description (an OpenAPI file, a schema, client types) was regenerated rather than edited by hand.`
          : ''
      } Start each finding's problem with its lens: ${lenses.map((l) => `[${l}]`).join(', ')}. Every finding needs evidence.`
    },
    words: () =>
      `Gate: words. ${scopeFor('words')} 1) Copy: read every sentence that diff adds or changes that a person reads (interface text, validation and error messages, emails, docs, API descriptions)${CONFIG.writingGuide ? ` and judge it against ${CONFIG.writingGuide}` : ''}. Look for what a linter can't: vague or inflated wording, jargon the reader wasn't given, the same thing called two names, an error that doesn't say what to do next, placeholder text left in, and text that sounds machine-written. For each finding give the file and line, the problem and the replacement. 2) Docs: check every convention this run set is written in the doc the project keeps it in (${DOCS}), and that the docs describe the code as it is.${(A.decisions || []).length ? ` ${OWNER} made these decisions during the work; search the project's docs and skills for every statement of the rule each one replaced, and report each one now out of date:\n${A.decisions.map((d) => `- ${d}`).join('\n')}\n` : ''} Conventions builders reported:\n${
        result.built
          .flatMap((b) => b.conventions || [])
          .map((c) => `- ${c}`)
          .join('\n') || '- none'
      }\nStart each finding's problem with [copy] or [docs].`,
  }
  // access takes the security-check skill, so it runs as a gate (with Skill)
  // on the strong model and at the reviewers' effort.
  const runGates = async (which) => {
    const unknown = which.filter((g) => !GATE_PROMPTS[g])
    if (unknown.length) log(`No such gate: ${unknown.join(', ')}. The gates are tests, ui, access and words.`)
    const active = which.filter((g) => GATE_PROMPTS[g]).filter((g) => g !== 'ui' || (uiTasks.length && SCREENS))
    // A gate agent that returns nothing, or fails, counts as a failed gate
    // with that reason. It used to drop out of result.gates, so the run could
    // hand over as if the gate had never been asked.
    const noResult = (name, why) => ({
      gate: name,
      pass: false,
      noResult: true,
      summary: `The ${name} gate agent returned nothing${why ? ` (${why})` : ''}, so this gate judged nothing.`,
      findings: [],
    })
    const results = await pool(active, (g) =>
      runWhole('gate', `${GATE_PROMPTS[g]()} Fix nothing.`, {
        label: `gate:${g}`,
        phase: 'Verify',
        schema: GATE,
        // 'security' too, for a project whose strongWhen still names the old gate.
        marks: g === 'access' ? ['access', 'security'] : [g],
        ...(g === 'access' ? { effort: ROLE_EFFORT.reviewer } : {}),
      }).then(
        (r) => (r ? { ...r, gate: g } : noResult(g, stopped ? 'the run was stopped or paused first' : undefined)),
        (e) => noResult(g, (e && e.message) || String(e)),
      ),
    )
    return results.map((r, i) => (started(r) ? r : noResult(active[i], 'the run was stopped or paused first'))).filter(Boolean).map(judge)
  }
  const failed = (g) => !g.pass
  // A recheck gets exactly what was sent for fixing from its gate: its blocker
  // and major findings and its untested statements, never an empty list. A gate
  // that failed only on untested statements once got no list at all.
  const recheck = (g, sent, proofs = []) => {
    const findings = sent.filter((x) => x.kind !== 'untested')
    const untested = sent.filter((x) => x.kind === 'untested')
    return runWhole(
      'gate',
      `Recheck for gate "${g.gate}". These are exactly the findings sent for fixing after your first pass. Check only whether each one is fixed now${g.gate === 'ui' ? ' (re-shoot only the screens they name)' : g.gate === 'tests' ? ` (${ciText()})` : ''}. In findings, list each one that is not fixed, with its where and problem as given here, and leave out the ones that are.${untested.length ? ' In uncovered, list each statement below that still has no test.' : ''} Anything new you notice on screens or code the fix did not touch goes in followUps, not findings. Fix nothing.${findings.length ? `\n${findings.map((x) => `- [${x.severity}] ${x.where}: ${x.problem}`).join('\n')}` : ''}${untested.length ? `\nAcceptance statements that need a test:\n${untested.map((x) => `- ${x.statement}`).join('\n')}` : ''}${proofs.length ? `\nA fixer ran these to prove a finding. Judge whether each run proves it, and leave the finding out when it does:\n${proofs.map((p) => `- ${p.finding.where}: ${p.finding.problem}: ${ranLine(p)}`).join('\n')}` : ''}`,
      { label: `recheck:${g.gate}`, phase: 'Verify', schema: GATE, marks: [g.gate] },
    ).then((r) => r && { ...r, gate: g.gate })
  }

  // Findings grouped by the task that owns their file, else by folder, and
  // merged down to at most FIX_GROUPS groups. Every file is in exactly one
  // group, so groups never share a file and run side by side. One fixer per
  // file meant ten fixers each re-reading the same context to change a line
  // or two.
  const areaOf = (file) => {
    const owner = tasks.find((t) => owns(t, file))
    return owner ? `task ${owner.id}` : file.split('/').slice(0, 3).join('/')
  }
  const fixGroups = (findings) => {
    const byArea = {}
    for (const f of findings) {
      const file = fileOf(f.where)
      const key = areaOf(file)
      byArea[key] = byArea[key] || { files: new Set(), items: [] }
      byArea[key].files.add(file)
      byArea[key].items.push(f)
    }
    const list = Object.values(byArea).sort((a, b) => b.items.length - a.items.length)
    while (list.length > FIX_GROUPS) {
      const smallest = list.pop()
      const into = list[list.length - 1]
      smallest.files.forEach((file) => into.files.add(file))
      into.items.push(...smallest.items)
    }
    return list.map((g) => ({ file: [...g.files].join(', '), files: [...g.files], items: g.items }))
  }
  // The fixers for what failed after a merge.
  const runFixers = async (round, findings) => {
    const groups = fixGroups(findings)
    log(`Fix round ${round}: ${findings.length} findings, ${groups.length} fixers`)
    return pool(groups, (g, i) =>
      runFixer(
        `Fix round ${round}, ${g.file}:\n${g.items.map((f) => `- [${f.severity}] ${f.where}: ${f.problem} (${f.evidence}) Fix: ${f.fix}`).join('\n')}\n\nFix every finding, starting in ${g.file}. If a finding is wrong, say why. Never make a check pass by moving the bar: a change to a budget, baseline, threshold, waiver or test expectation goes in notFixed as a decision for the lead. Don't commit: the loop commits after the round. Stop at about ${FIXER_CAP} tool calls and report what is left.`,
        { label: `fix:r${round}-${i + 1}`, phase: 'Fix', schema: FIX },
      ),
    )
  }

  // --- The fix round ---------------------------------------------------------
  // Every failing check and every blocker and major finding of the failing
  // gates, once each (the same problem in the same file from two gates is one
  // item), with an id the planner and the rechecks refer to.
  const statementFile = (statement) => {
    const owner = tasks.find((t) => statement.startsWith(`${t.id}: `))
    return (owner && owner.files[0]) || 'the tests'
  }
  const fixItems = (failingGates, checks, minors = []) => {
    const items = []
    const add = (item) => {
      const same = items.find((x) => x.kind === item.kind && x.file === item.file && x.problem === item.problem)
      if (same) return same.gates.push(...item.gates)
      const prefix = { untested: 'U', minor: 'M' }[item.kind] || 'F'
      items.push({ ...item, id: `${prefix}${items.filter((x) => x.id.startsWith(prefix)).length + 1}` })
    }
    for (const f of checks) add({ ...f, kind: 'check', gates: [f.gate], file: isPath(fileOf(f.where)) ? fileOf(f.where) : null })
    for (const g of failingGates) {
      for (const f of g.findings.filter(serious)) add({ ...f, kind: 'finding', gates: [g.gate], file: fileOf(f.where) })
      for (const statement of g.uncovered)
        add({
          kind: 'untested',
          gates: [g.gate],
          severity: 'major',
          where: statementFile(statement),
          problem: `Nothing checks this acceptance statement: ${statement}`,
          evidence: `The ${g.gate} gate traced no test to it.`,
          fix: 'Add the test that proves it.',
          statement,
          file: null,
        })
    }
    for (const f of minors) add({ ...f, kind: 'minor', gates: [f.gate], file: fileOf(f.where) })
    return items
  }
  const itemLine = (x) => `- ${x.id} [${x.severity}, ${x.gates.join(', ')}] ${x.where}: ${x.problem} (${x.evidence}) Fix: ${x.fix}`
  // One planning call turns the items into fix tasks in the task schema. Each
  // task owns the files its findings cite. An item the plan leaves out, or a
  // plan that never comes, is grouped by the loop instead: nothing is dropped.
  // In Minerva's first slice fix tasks were written by hand.
  const planFixes = async (round, items) => {
    const plan = await run(
      'spec',
      `Fix round ${round}. Turn the findings below into fix tasks, in the task schema the change-spec skill uses. Change no file. Merge findings that are the same problem reported by more than one gate. Every task lists in fixes the id of each finding it fixes, and every id goes in exactly one task. A task owns the files its findings cite and any other file its fix needs, and its files are disjoint from any task that could run beside it; set dependsOn where one fix needs another first. ${FIX_GROUPS > 1 ? `Make as few tasks as the files allow, at most ${FIX_GROUPS}` : 'Make one task'}. Give each task the areas and doc sections its fix needs, and acceptance statements that say how each fix is proved, tagged as in the spec.\n\nFindings:\n${items.map(itemLine).join('\n')}`,
      { label: `fix:plan-r${round}`, phase: 'Fix', schema: FIX_PLAN },
    ).catch((e) => {
      log(`The fix plan for round ${round} failed: ${(e && e.message) || e}`)
      return null
    })
    const known = new Set(items.map((x) => x.id))
    const claimed = new Set()
    const planned = ((plan && plan.tasks) || [])
      .map((t) => ({ ...t, fixes: (t.fixes || []).filter((id) => known.has(id) && !claimed.has(id) && claimed.add(id)) }))
      .filter((t) => t.fixes.length)
    const left = items.filter((x) => !claimed.has(x.id))
    if (left.length) log(`Fix round ${round}: the loop groups ${left.length} findings the plan left out (${left.map((x) => x.id).join(', ')})`)
    const grouped = fixGroups(left).map((g) => {
      const owner = tasks.find((t) => g.files.some((f) => owns(t, f)))
      return {
        title: `Fix ${g.files.filter(isPath).join(', ') || 'the failing checks'}`,
        brief: 'Fix the findings below.',
        files: [],
        dependsOn: [],
        areas: owner ? owner.areas : [],
        sections: owner ? owner.sections : [],
        acceptance: g.items.map((x) => x.problem),
        ui: owner ? owner.ui : false,
        readiness: owner ? owner.readiness : 'As the task that owns these files decided.',
        fixes: g.items.map((x) => x.id),
      }
    })
    const newId = {}
    planned.forEach((t, i) => (newId[t.id] = `fix-r${round}-${i + 1}`))
    return [...planned, ...grouped].map((t, i) => {
      const id = `fix-r${round}-${i + 1}`
      const mine = items.filter((x) => t.fixes.includes(x.id))
      return {
        ...t,
        id,
        title: t.title || `Fix ${t.fixes.join(', ')}`,
        brief: `${t.brief || 'Fix the findings below.'}\n\nFindings to fix, with their evidence:\n${mine.map(itemLine).join('\n')}`,
        files: [...new Set([...(t.files || []), ...mine.map((x) => x.file).filter(isPath)])],
        dependsOn: (t.dependsOn || []).map((d) => newId[d]).filter((d) => d && d !== id),
        areas: t.areas || [],
        sections: t.sections || [],
        acceptance: (t.acceptance || []).length ? t.acceptance : mine.map((x) => x.problem),
        ui: Boolean(t.ui),
        readiness: t.readiness || 'As the task that owns these files decided.',
      }
    })
  }
  const fixPrompt = (t, round) => `Fix round ${round}, task ${taskBrief(t)}

Start by running \`${contextCmd(t)}\` and read the file it writes: it replaces reading the docs in full.${t.files.length ? '' : ' This task owns no file up front: change only the files the failing checks name.'}
Fix every finding above, starting from its evidence. If one is wrong, say why in notes and leave it. Never make a check pass by moving the bar: a change to a budget, baseline, threshold, waiver or test expectation is a follow-up with decision: true. Then ${builderChecks(t)}, and run the checks the findings name (when a finding's fix is to run something, run it: a run that passed proves it with no file changed), one heavy process at a time under the machine's lock. The check script is ${RUN_CHECKS}; add \`--only <check>\` for one check. Don't commit: the loop commits after the round. Stop at about ${FIXER_CAP} tool calls: if the task isn't finished by then, return status "partial" with what is left in notes. List every change you need in a file you don't own as a follow-up. Put each check or test you ran in ran, with its result and the ids of the findings it proves.`
  // Fix tasks are built like any wave: those whose dependencies are done and
  // whose files don't overlap, side by side.
  const buildFixes = async (round, fixTasks) => {
    const finished = new Set()
    const left = [...fixTasks]
    const results = []
    while (left.length) {
      const owned = []
      const batch = []
      for (const t of left)
        if (t.dependsOn.every((d) => finished.has(d)) && !overlap(t.files, owned)) {
          batch.push(t)
          owned.push(...t.files)
        }
      if (!batch.length) batch.push(left[0])
      for (const t of batch) left.splice(left.indexOf(t), 1)
      const built = await pool(batch, (t) =>
        runFixer(fixPrompt(t, round), {
          label: `fix:r${round}-${fixTasks.indexOf(t) + 1}`,
          phase: 'Fix',
          schema: FIXED_TASK,
          marks: marksOf(t),
        }),
      )
      built.forEach((r, i) => {
        const t = batch[i]
        finished.add(t.id)
        results.push(
          r && started(r)
            ? { ...r, id: t.id }
            : { id: t.id, status: 'failed', changedFiles: [], notes: r ? 'The run was stopped or paused before this fix started.' : 'Two fixers returned no result.', followUps: [] },
        )
      })
    }
    return results
  }
  // The files commits since the gate's commit touched. A finding counts as
  // fixed only when one of them is the file it cites: recheck:ui once found
  // "None of the four copy findings is fixed. The worktree is clean".
  const headSha = async (label) => {
    const r = await control('git rev-parse HEAD', `head-${label}`, label === 'gates' ? 'Verify' : 'Fix', 2, null, { raw: true })
    const m = r.ok && r.stdout.match(/\b[0-9a-f]{7,40}\b/)
    return m ? m[0] : null
  }
  const touchedSince = async (sha, round) => {
    if (!sha) {
      log(`Fix round ${round}: the gate's commit is unknown, so no finding with a file counts as fixed.`)
      return new Set()
    }
    const r = await control(`git log --format= --name-only ${shq(sha)}..HEAD`, `touched-r${round}`, 'Fix', 2, null, { raw: true })
    if (!r.ok) {
      log(`Fix round ${round}: the files changed since ${sha} could not be read (${r.reason}), so no finding with a file counts as fixed.`)
      return new Set()
    }
    return new Set(
      r.stdout
        .split('\n')
        .map((l) => l.trim().replace(/^\.\//, ''))
        .filter(Boolean),
    )
  }
  const commitFixes = (label) =>
    run(
      'integrator',
      `The fix round just finished. Run ${RUN_CHECKS} once, fix only what fails where the fixes meet, then commit the worktree as ${COMMIT_FORM}${CONFIG.commitStyle === 'conventional' ? ' (usually `fix(scope): subject`)' : ''}${TRAILER}. Return the check script's result.`,
      { label: `integrate:${label}`, phase: 'Fix', schema: GATE },
    )

  const checkFindings = () =>
    result.checks && !result.checks.ok
      ? result.checks.failures.map((c) => ({
          severity: 'blocker',
          gate: `check:${c.check}`,
          check: c.check,
          where: c.file || c.check,
          problem: `${c.check} fails`,
          evidence: (c.output || '').slice(-1500),
          fix: 'Make the check pass without changing what it checks.',
        }))
      : []
  // Everything still open, each with a key and a line. The document step is
  // given them with ids, and what it settles leaves the hand-back's open lists.
  const settled = new Map()
  const stillOpen = (x) => !settled.has(x.key)
  const findingKey = (g, f) => `${g.gate}: ${f.where}: ${f.problem}`
  const gateItems = (g) => [
    ...g.findings.filter(serious).map((f) => ({ key: findingKey(g, f), line: `[${f.severity}, ${g.gate}] ${f.where}: ${f.problem} (${f.evidence})` })),
    ...g.uncovered.map((u) => ({ key: `${g.gate}: ${u}`, line: `[untested, ${g.gate}] ${u}` })),
  ]
  const checkKey = (name) => `check:${name}`
  const followKey = (f) => `${f.file}: ${f.change}`
  const openItems = () => [
    ...((result.checks && !result.checks.ok && [...result.checks.failures, ...(result.checks.couldNotRun || [])]) || []).map((c) => ({ key: checkKey(c.check), line: `Check not passing: ${c.check}` })),
    ...result.gates.filter(failed).flatMap(gateItems),
    ...result.decisions.map((d) => ({ key: d, line: `Decision for ${OWNER}: ${d}` })),
    ...result.minor.map((m) => ({ key: m, line: `Minor finding: ${m}` })),
    ...result.followUpsOpen.map((f) => ({ key: followKey(f), line: `Follow-up: ${followKey(f)}` })),
    ...(result.gateFollowUps || []).map((f) => ({ key: f, line: `Follow-up from a recheck: ${f}` })),
    ...result.left.map((l) => ({ key: l, line: `Left by a review or a fixer: ${l}` })),
  ]
  // What the state holds for the next run, each with its key.
  let carried = []
  const saveCarried = (entries) => entries.map(({ key, ...f }) => f)

  if (has('verify') && !stopped && going) {
    if (!allBuilt) log('Verify skipped: tasks are left to build. Run again with the same slug to finish them, then verify.')
    else {
      if (leftOut.length)
        log(`Verify runs without the ${leftOut.every((t) => waitsOnBlocked(t)) ? 'blocked' : 'unbuilt'} work: ${leftOut.map((t) => t.id).join(', ')}`)
      phase('Checks')
      const base = await takeBase('update')
      if (base.reason) result.verifyStopped = base.reason
      else {
        result.checks = await runChecks('checks')
        phase('CI')
        result.ci = await runCi('verify')
        if (!ciHasResult(result.ci)) result.verifyStopped = ciMissing(result.ci)
      }
      if (result.verifyStopped) {
        log(`Verify stopped before the gates: ${result.verifyStopped}`)
      }
    }
    if (allBuilt && !result.verifyStopped) {
      if (GITHUB) {
        const matrix = await control(`node scripts/loop/ship.mjs matrix --projects ${quote(projects)}`, 'matrix', 'CI', 2, null, { long: true })
        result.ci.missingProjects = matrix.missing || []
      }
      // The commit the gates judge: the next pass of this slug reviews only
      // what changed after it, and the fix round counts a finding fixed only
      // when a later commit touched its file.
      const gatedSha = (GITHUB && result.ci && result.ci.sha) || (await headSha('gates'))
      phase('Verify')
      result.gates = await runGates(GATES)
      result.gateFollowUps = []
      // A gate with no result has nothing a fixer can act on: it stays failed
      // and goes to the hand-back.
      const silent = result.gates.filter((g) => g.noResult)
      if (silent.length) log(`No result from ${silent.map((g) => g.gate).join(', ')}: counted as failed, with nothing to fix.`)
      let failing = result.gates.filter((g) => failed(g) && !g.noResult)
      let lastFixed = null
      while ((failing.length || checkFindings().length) && result.fixRounds < MAX_FIX && !stopped) {
        // A second round only when the first fixed something.
        if (lastFixed === 0) {
          log(`No second fix round: round ${result.fixRounds} fixed nothing.`)
          break
        }
        const spent = await control(`node scripts/loop/run.mjs usage --slug ${SLUG}`, 'usage', 'Fix')
        if (!A.allowOverBudget && spent.context > CONFIG.budgetTokens) {
          log(
            `Fix rounds stopped: the run has read ${Math.round(spent.context / 1e6)}M tokens against a ${Math.round(CONFIG.budgetTokens / 1e6)}M budget. Over to the lead.`,
          )
          result.overBudget = true
          break
        }
        result.fixRounds += 1
        const round = result.fixRounds
        phase('Fix')
        // The previews' minor findings join the one round there is, never a
        // round of their own.
        const items = fixItems(failing, checkFindings(), round === 1 ? previewMinors : [])
        const since = round === 1 ? gatedSha : (GITHUB && result.ci && result.ci.sha) || (await headSha(`r${round}`))
        const fixTasks = await planFixes(round, items)
        log(
          `Fix round ${round}: ${items.length} findings in ${new Set(items.map((x) => x.file || x.where)).size} files, ${fixTasks.length} fixers`,
        )
        const proofs = []
        const finished = new Set()
        for (const r of await buildFixes(round, fixTasks)) {
          const t = fixTasks.find((x) => x.id === r.id)
          if (r.status === 'done') t.fixes.forEach((id) => finished.add(id))
          for (const x of r.ran || [])
            if (x.passed === true && x.command && x.result)
              for (const id of (x.proves || []).filter((p) => t.fixes.includes(p))) proofs.push({ ...x, by: r.id, finding: items.find((i) => i.id === id) })
          result.fixTasks.push({ id: r.id, round, status: r.status, fixes: t.fixes, notes: r.notes })
          if (r.status !== 'done') log(`${r.id} (${t.fixes.join(', ')}) ended ${r.status}: ${r.notes}`)
          for (const f of r.followUps || [])
            if (f.decision) result.decisions.push(`${f.file}: ${f.change} (from ${r.id})`)
            else result.followUpsOpen.push({ ...f, from: r.id })
        }
        await commitFixes(`fix-r${round}`)
        phase('Checks')
        result.checks = await runChecks(`checks-r${round}`)
        phase('CI')
        result.ci = {
          ...(await runCi(`fix-r${round}`)),
          missingProjects: (result.ci && result.ci.missingProjects) || [],
        }
        if (!ciHasResult(result.ci)) {
          log(`Rechecks skipped after fix round ${round}: ${ciMissing(result.ci)} The gates stay as they were.`)
          break
        }
        const touched = await touchedSince(since, round)
        phase('Verify')
        const closedMinors = items.filter((x) => x.kind === 'minor' && finished.has(x.id) && touched.has(x.file)).map((x) => minorLine(x.gate, x))
        result.minor = result.minor.filter((m) => !closedMinors.includes(m))
        let fixed = items.filter((x) => x.kind === 'check' && !checkFindings().some((c) => c.check === x.check)).length
        const again = []
        for (const g of failing) {
          const sent = items.filter((x) => x.gates.includes(g.gate))
          const withFile = sent.filter((x) => x.kind === 'finding' && isPath(x.file))
          // A finding whose fix is to run something changes no file; a run that
          // passed takes it to the gate again, which judges the proof.
          const untouched = withFile.filter((x) => !touched.has(x.file) && !proofs.some((p) => p.finding === x))
          if (untouched.length && untouched.length === sent.length) {
            log(`Recheck of ${g.gate} skipped: no commit after the gate touched ${[...new Set(untouched.map((x) => x.file))].join(', ')}.`)
            continue
          }
          const r = await recheck(g, sent, proofs.filter((p) => sent.includes(p.finding)))
          if (!r) continue
          result.gateFollowUps.push(...(r.followUps || []).map((f) => `${g.gate}: ${f}`))
          const findings = [...(r.findings || [])]
          for (const x of untouched)
            if (!findings.some((f) => f.where === x.where || f.problem === x.problem))
              findings.push({ ...x, evidence: `${x.evidence} No commit after the gate touched ${x.file}.` })
          const next = judge({ ...r, gate: g.gate, findings })
          again.push(next)
          fixed += sent.filter((x) =>
            x.kind === 'untested'
              ? !next.uncovered.includes(x.statement)
              : !next.findings.some((f) => serious(f) && (f.where === x.where || f.problem === x.problem)),
          ).length
        }
        lastFixed = fixed
        log(`Fix round ${round}: ${fixed} of ${items.filter((x) => x.kind !== 'minor').length} findings fixed.`)
        result.gates = result.gates.map((g) => again.find((a) => a.gate === g.gate) || g)
        failing = result.gates.filter((g) => failed(g) && !g.noResult)
      }
      if (failing.length || checkFindings().length)
        log(
          `Still failing after ${result.fixRounds} fix round(s): ${[...failing.map((g) => g.gate), ...checkFindings().map((f) => f.gate)].join(', ')}. Over to the lead.`,
        )
      result.gateFollowUps = [
        ...new Set([...result.gateFollowUps, ...result.gates.flatMap((g) => (g.followUps || []).map((f) => `${g.gate}: ${f}`))]),
      ]
      // What is still open is saved for the next run as findings, so they
      // become tasks there. Minor findings stay in result.minor.
      carried = [
        ...checkFindings().map((f) => ({ key: checkKey(f.check), file: f.where, change: `${f.problem}. ${f.evidence.slice(-300)}`, from: f.gate, finding: true })),
        ...failing.flatMap((g) => [
          ...g.findings.filter(serious).map((f) => ({ key: findingKey(g, f), file: f.where, change: `${f.problem} Fix: ${f.fix}`, from: `gate ${g.gate}`, finding: true })),
          ...g.uncovered.map((u) => ({ key: `${g.gate}: ${u}`, file: statementFile(u), change: `Add the test that proves: ${u}`, from: `gate ${g.gate}`, finding: true })),
        ]),
        ...result.gateFollowUps.map((f) => ({ key: f, file: 'see the change', change: f, from: 'a gate' })),
        ...result.followUpsOpen.map((f) => ({ ...f, key: followKey(f) })),
      ]
      // Each gate's verdict and open findings, with the commit the gates
      // judged, so a later pass of this slug reads only what changed since.
      // A gate that judged nothing saves no commit, so the next pass reviews
      // the whole change.
      const gateRecord = Object.fromEntries(
        result.gates.filter((g) => !g.noResult).map((g) => {
          const lines = [
            ...g.findings.map((f) => `[${f.severity}] ${f.where}: ${f.problem}`),
            ...g.uncovered.map((u) => `[untested] ${u}`),
          ]
          if (lines.length > 30) log(`Saved the first 30 of ${lines.length} ${g.gate} findings for the next pass.`)
          return [g.gate, { sha: gatedSha, pass: g.pass, findings: lines.slice(0, 30) }]
        }),
      )
      if (carried.length) result.carried = carried.length
      if (carried.length || (gatedSha && result.gates.length))
        await saveState(
          { ...(carried.length ? { followUps: saveCarried(carried) } : {}), ...(gatedSha ? { gates: gateRecord } : {}) },
          'state-verify',
          'Verify',
        )
    }
  }

  // --- Document -----------------------------------------------------------------
  if (has('document') && !stopped && going) {
    phase('Document')
    const open = openItems().map((x, i) => ({ ...x, id: `O${i + 1}` }))
    result.report = await run(
      'integrator',
      `Close the run. Record every convention, pattern and decision it set in the doc the project keeps it in (${DOCS}), if no one has. Make these documentation changes builders asked for, if they still apply:\n${result.docFollowUps.map((d) => `- ${d}`).join('\n') || '- none'}\nThen write the run report for ${OWNER}: what the run did, what it found, what it suggests, in plain words. Return it as report with reportPath ${RUN_DIR}/report.md, and don't write that file yourself: a subagent writing a report file is refused, so the loop saves and commits it after you. Commit the docs and the run folder as ${CONFIG.commitStyle === 'conventional' ? '`docs(loop): ...`' : 'one commit'}${TRAILER}. Take check results from what is listed here, not from memory. If you run the check script yourself, run ${RUN_CHECKS}.\nChecks: ${checksText(result.checks)}\n${ciText()}\nGates:\n${result.gates.map((g) => `- ${g.gate}: ${g.pass ? 'pass' : 'FAIL'}: ${g.summary}`).join('\n') || '- none ran'}\nBuilt:\n${result.built.map((b) => `- ${b.id} (${b.status}): ${b.notes}`).join('\n') || '- nothing'}\nNot done: ${(result.notDone || []).join(', ') || 'none'}${Object.values(notSaved).map((n) => `\n${n}`).join('')}\nFor a later part (record it where the project keeps such notes): ${result.later.join('; ') || 'none'}\nOptional follow-ups (notes, not built): ${result.optionalFollowUps.join('; ') || 'none'}\nWhat the fixers did:\n${result.fixersDid.map((d) => `- ${d}`).join('\n') || '- nothing'}\nWhat agents ran themselves (don't run it again):\n${result.ran.map((x) => `- ${ranLine(x)}`).join('\n') || '- nothing'}\nStill open, each with its id:\n${open.map((x) => `- ${x.id} ${x.line}`).join('\n') || '- nothing'}\nThe hand-back to ${OWNER} lists what is still open, so return in settled every one of these that no longer is, with its id and what shows it: a finding your docs change fixed, a change a decision asked for that is made now, a check you ran that passed. A question only ${OWNER} can answer stays open. Return in ran each check you ran yourself.`,
      { label: 'document', phase: 'Document', schema: DOC },
    )
    noteRuns(result.report && result.report.ran, 'the document step')
    for (const x of (result.report && result.report.settled) || []) {
      const item = open.find((o) => o.id === x.id)
      if (item && String(x.how || '').trim()) settled.set(item.key, { line: item.line, how: x.how })
    }
    // A check it saw pass is run again by script: an agent's word changes what
    // the hand-back says, never whether the change may merge.
    const checkKeys = [...settled.keys()].filter((k) => k.startsWith('check:'))
    if (checkKeys.length && !stopped) result.checks = await runChecks('checks-document')
    const now = new Set(openItems().map((x) => x.key))
    for (const k of checkKeys) if (now.has(k)) settled.delete(k)
    const kept = carried.filter((x) => stillOpen(x) && (now.has(x.key) || !x.key.startsWith('check:')))
    if (kept.length < carried.length) await saveState({ followUps: saveCarried(kept) }, 'state-document', 'Document')
    // The categories run's report was refused when the agent wrote it, and the
    // run closed with the old one. It goes through a .loop/ file to run.mjs.
    if (result.report && result.report.report) {
      const saved = await control(
        `node scripts/loop/run.mjs save --slug ${SLUG} --name report.md --json-file .loop/report.json --commit`,
        'save-report',
        'Document',
        2,
        { path: '.loop/report.json', json: JSON.stringify({ text: result.report.report }) },
      )
      if (!saved.ok) log(`The run report wasn't saved: ${saved.reason || 'the save command failed'}`)
    }
    if (GITHUB && result.ci) result.ci = { ...(await runCi('document')), missingProjects: result.ci.missingProjects || [] }
  }

  // --- Approve: merge and check the deployed site, or hand back -------------------
  // A run with planned work left is handed back too: it used to end here with
  // no checks, no gate and no word to the owner about either.
  if (has('approve') && !stopped && going) {
    phase('Approve')
    const risk = await control(`node scripts/loop/ship.mjs risk --slug ${SLUG} --base ${DIFF_BASE}`, 'risk', 'Approve')
    // Reasons that make the hand-back certain. The approver may add a reason
    // but never remove one, so with any of these it can only hand back, and
    // re-reading the diff to say so cost 4.8M tokens over Minerva's four passes.
    const certain = [
      ...(risk.runnerFailed ? [] : risk.reasons || []),
      ...(result.checks && result.checks.failures.length ? [`Checks still fail: ${result.checks.failures.map((f) => f.check).join(', ')}`] : []),
      ...(result.checks && result.checks.couldNotRun
        ? [`Could not run here: ${result.checks.couldNotRun.map((c) => `${c.check} (${c.output.trim().slice(-200)})`).join('; ')}. That says nothing about the code.`]
        : []),
      ...(!ciPassed(result.ci) ? [`CI is ${result.ci ? result.ci.state : 'not run'}${result.ci && result.ci.reason ? `: ${result.ci.reason}` : ''}`] : []),
      ...(noGateRan() ? [`No review gate ran: ${noGateRan()}`] : []),
      ...result.gates.filter(failed).map((g) =>
        gateItems(g).length && !gateItems(g).some(stillOpen)
          ? `Gate ${g.gate} failed. The document step has settled what it found since, and no gate has read that: ${g.summary}`
          : `Gate ${g.gate} fails: ${g.summary}`,
      ),
      ...result.decisions.map((d) => (settled.has(d) ? `The document step settled this, for ${OWNER} to confirm: ${d} (${settled.get(d).how})` : `Decision open: ${d}`)),
      ...(notBuilt.length ? [`Not built: ${notBuilt.join(', ')}`] : []),
      ...(followUpsLeft.length ? [`Follow-ups not built: ${followUpsLeft.map((t) => t.id).join(', ')}`] : []),
    ]
    // The gates and fix rounds can take hours, and another run can merge in
    // that time. Take it in and check the two together before a merge.
    if (!certain.length && MERGE_MODE) {
      const base = await takeBase('update-merge')
      if (base.reason) certain.push(base.reason)
      else if (base.updated) {
        result.checks = await runChecks('checks-merge')
        const missingProjects = (result.ci && result.ci.missingProjects) || []
        result.ci = { ...(await runCi('merge')), missingProjects }
        if (!result.checks.ok) certain.push(`Checks with the newest ${BASE}: ${checksText(result.checks)}`)
        if (!ciPassed(result.ci)) certain.push(`CI is ${result.ci.state} with the newest ${BASE}`)
      }
    }
    const reasons = [
      ...(MERGE_MODE ? [] : [`This project's approver never merges (approve.mode is "${(CONFIG.approve && CONFIG.approve.mode) || 'hand-back'}"${GITHUB ? '' : ', and CI is off'}).`]),
      ...(risk.runnerFailed ? [`The risk check didn't run: ${risk.reason}`] : []),
      ...certain,
    ]
    const deployed = acceptance.filter((a) => a.includes('[deployed]'))
    // A certain hand-back is written here and posted by script. Only the
    // approver may comment on the pull request, so that one command is relayed
    // by the runner's model under the approver's agent type.
    const handBack = async () => {
      const passing = result.gates.filter((g) => g.pass).map((g) => g.gate)
      const tested = [
        ...(result.checks ? [`Checks: ${checksText(result.checks)}`] : []),
        ...(result.ci ? [`CI: ${result.ci.state}${result.ci.prUrl ? ` (${result.ci.prUrl})` : ''}`] : []),
        ...(passing.length ? [`Gates passing: ${passing.join(', ')}`] : []),
        ...result.ran.map(ranLine),
      ]
      const notTested = [
        ...(result.gates.length ? [] : ['No review gate ran.']),
        ...deployed.map((a) => `${a} (nothing was merged or deployed)`),
      ]
      const open = result.gates.filter(failed).flatMap(gateItems).filter(stillOpen).map((x) => `- ${x.line}`)
      const minorsOpen = result.minor.filter((m) => stillOpen({ key: m }))
      const left = [...result.left, ...result.followUpsOpen.map(followKey), ...(result.gateFollowUps || [])].filter((l) => stillOpen({ key: l }))
      const text = [
        ...(noGateRan() ? [`No review gate ran on this change: ${noGateRan()}`, ''] : []),
        `# Handed back to ${OWNER}`,
        '',
        `The build loop did not merge this change. ${reasons.length === 1 ? 'This reason sends' : 'These reasons send'} it back:`,
        ...reasons.map((r) => `- ${r}`),
        '',
        '## What was tested',
        ...(tested.length ? tested.map((t) => `- ${t}`) : ['- Nothing ran.']),
        ...(notTested.length ? ['', '## What was not tested', ...notTested.map((t) => `- ${t}`)] : []),
        ...(Object.keys(notSaved).length
          ? ['', '## What the next run will not know', ...Object.values(notSaved).map((n) => `- ${n} The next run of ${SLUG} may do finished work again.`)]
          : []),
        ...(open.length ? ['', '## Open findings', ...open] : []),
        ...(followUpsLeft.length
          ? [
              '',
              '## Follow-ups not built',
              ...followUpsLeft.map((t) => `- ${t.id} (${blocked.has(t.id) ? `blocked: ${blockedWhy[t.id]}` : 'not reached'}), in ${t.files.join(', ')}: ${(t.acceptance || []).join('; ') || t.title}`),
            ]
          : []),
        ...(result.later.length ? ['', '## For a later part', ...result.later.map((l) => `- ${l}`)] : []),
        ...(left.length ? ['', '## Left by reviews and fixers', ...left.map((l) => `- ${l}`)] : []),
        ...(minorsOpen.length ? ['', '## Minor findings still open', ...minorsOpen.map((m) => `- ${m}`)] : []),
        ...(settled.size ? ['', '## Settled since', 'The document step says these are no longer open:', ...[...settled.values()].map((x) => `- ${x.line}: ${x.how}`)] : []),
        ...(result.fixersDid.length ? ['', '## What the fixers did', ...result.fixersDid.map((d) => `- ${d}`)] : []),
        '',
        'The loop wrote this hand-back itself, with no approver: an approver may add a reason to hand back but never remove one, so it could not change the outcome.',
      ].join('\n')
      const saved = await control(
        `node scripts/loop/run.mjs save --slug ${SLUG} --name handback.md --json-file .loop/handback.json --commit`,
        'handback-save',
        'Approve',
        2,
        { path: '.loop/handback.json', json: JSON.stringify({ text }) },
      )
      if (!saved.ok) log(`The hand-back wasn't saved: ${saved.reason || 'the save command failed'}`)
      let posted = null
      if (GITHUB && saved.ok) {
        posted = await control(
          `node scripts/loop/ship.mjs comment --slug ${SLUG} --body-file ${RUN_DIR}/handback.md`,
          'handback-comment',
          'Approve',
          2,
          null,
          { agentType: 'loop-approver' },
        )
        if (!posted.ok) log(`The hand-back wasn't posted on the pull request: ${posted.reason || posted.error || 'no reason given'}`)
      }
      return {
        outcome: 'handed-back',
        prUrl: (posted && posted.url) || (result.ci && result.ci.prUrl) || '',
        failures: [],
        tested,
        notTested,
        concerns: reasons,
        by: 'script',
      }
    }
    const approvePrompt = (mode, extra) => `Use the merge-approve skill. Mode: ${mode}. ${GITHUB ? `Pull request: ${(result.ci && result.ci.prUrl) || `the open pull request from ${BRANCH} into ${BASE}`}.` : `There is no pull request: write your verdict as {"text": "..."} to .loop/handback.json, then run \`node scripts/loop/run.mjs save --slug ${SLUG} --name handback.md --json-file .loop/handback.json --commit\`.`}
${mode === 'hand-back' ? `Don't merge. These reasons send the change back to ${OWNER}, and you may add to them but never remove one:\n${reasons.map((r) => `- ${r}`).join('\n')}\nThen write the hand-back.` : ''}${mode === 'merge' ? `Every check and gate passed and the risk check found nothing that needs ${OWNER}. Read the diff once yourself: if you find a reason to hand back that the checks missed (access, money, existing data, a breaking API change, something people would notice that nobody decided), hand back instead and say why.` : ''}
Acceptance statements to prove on the deployed site:\n${deployed.map((a) => `- ${a}`).join('\n') || `- none tagged [deployed]${CONFIG.approve && CONFIG.approve.smoke ? ': run the smoke command' : ''}`}
Screens the run changed: ${uiTasks.map((t) => (t.routes || []).join(', ') || t.title).join('; ') || 'none'}${result.left.filter((l) => stillOpen({ key: l })).map((l) => `\nLeft by a review or a fixer, for you to judge: ${l}`).join('')}${extra || ''}`
    approval = certain.length
      ? await handBack()
      : await run('approver', approvePrompt(reasons.length ? 'hand-back' : 'merge'), {
          label: 'approve',
          phase: 'Approve',
          schema: APPROVE,
        })
    if (approval && approval.outcome === 'failed-after-merge' && approval.failures.length) {
      // One fix round after the merge, then merge again and retest; a second
      // failure reverts the merge so the base branch is never left broken.
      await runFixers('deployed', approval.failures)
      await commitFixes('deployed-fix')
      const ci = await runCi('deployed-fix')
      approval =
        (await run(
          'approver',
          approvePrompt(
            'retest',
            `\nThe first merge failed and a fixer has pushed a fix. CI on the new pull request: ${ci.state}. If CI fails or the same checks fail again, revert your own merges (node scripts/loop/ship.mjs revert) and hand back with outcome "reverted".\nWhat failed the first time:\n${approval.failures.map((f) => `- ${f.where}: ${f.problem} (${f.evidence})`).join('\n')}`,
          ),
          { label: 'approve:retest', phase: 'Approve', schema: APPROVE },
        )) || approval
    } else if (approval && approval.outcome === 'failed-after-merge') {
      approval =
        (await run(
          'approver',
          approvePrompt(
            'revert',
            '\nThe merge failed with nothing a fixer can act on. Revert your merge and hand back with outcome "reverted".',
          ),
          { label: 'approve:revert', phase: 'Approve', schema: APPROVE },
        )) || approval
    }
    result.approval = approval
    if (approval)
      log(`Approve: ${approval.outcome}. ${approval.concerns.length ? `Concerns for ${OWNER}: ${approval.concerns.join(' | ')}` : ''}`)
  }
} finally {
  // --- Teardown: always, however the run ended ---------------------------------------
  phase('Teardown')
  // A stopped or paused run gives the lead the tasks to pass when it goes on,
  // without this run's strikes against them.
  if (stopped && allTasks.length) result.taskGraph = allTasks.map(({ partials, windDowns, ...t }) => t)
  result.teardown = await control(`node scripts/loop/run.mjs finish --slug ${SLUG} --run ${RUN_ID} --flow ${FLOW}`, 'finish')
  for (const p of result.teardown.leftRunning || []) log(`Teardown: ${p}`)
  result.stopped = stopped
}

// --- Retro ------------------------------------------------------------------------------
// The retro writes lessons as prose and returns each proposed change typed (a
// kind of check, the file, the problem, the evidence, the check). The loop
// appends them to docs/build-loop/proposals.json, where the preflight warns
// about a problem that comes back and the loop-maintain skill, in the build
// loop's own repo, turns them into checks. Five retros returned 37 proposals as
// sentences in this result and none became a check (Minerva, first slice).
// A run paused for usage looks back when it finishes, not now.
if (has('retro') && !result.waitingOnOwner && !result.paused) {
  phase('Retro')
  const earlier = (pre.openProposals || []).map((p) => `- ${p.id} (${p.kind}, ${p.target}): ${p.problem}`).join('\n')
  result.retro = await run(
    'retro',
    `Look back at this run. Its cost report is ${RUN_DIR}/cost.md and its report ${RUN_DIR}/report.md; both name each agent by its label (gate:copy, recheck:ui, fix:r1-2). Checks: ${result.checks ? (result.checks.ok ? 'pass' : 'fail') : 'not run'}; CI: ${result.ci ? result.ci.state : 'not run'}; gates: ${result.gates.map((g) => `${g.gate} ${g.pass ? 'pass' : 'fail'}`).join(', ') || 'none'}; fix rounds ${result.fixRounds}; tasks not done: ${(result.notDone || []).join(', ') || 'none'}; open follow-ups ${result.followUpsOpen.length}; decisions sent to the lead: ${result.decisions.join('; ') || 'none'}; approval: ${approval ? `${approval.outcome}${approval.concerns.length ? ` (${approval.concerns.join('; ')})` : ''}` : 'did not run'}.

Append dated lessons to docs/build-loop/lessons.md (one line each, starting "- ", only what a future run should do differently). A lesson already there that a check in the loop now covers gets its line started "- [done] " instead, so agents stop reading it.

Return every change to the loop you propose as a typed proposal, never only advice: kind (dry-run-case, script-check, guard-rule, setting or prompt; a prompt change only when no check can hold it), target (the loop file it goes in: .claude/workflows/dry-run.mjs, a script in scripts/loop/, scripts/loop/guard.mjs, .claude/workflows/loop.config.json, an agent or skill file), problem (how the loop behaved and why it matters, not the product bug), evidence (the agent's label and the words of its result that show it), check (what fails while the fault is there and passes once it is fixed), and lesson (the lesson line it turns into a check, if one). Product bugs are follow-ups, not proposals.${earlier ? `\n\nOpen proposals from earlier runs. When yours is the same problem, set repeats to its id:\n${earlier}` : ''}`,
    { label: 'retro', phase: 'Retro', schema: RETRO },
  ).catch((e) => {
    log(`The retro failed: ${(e && e.message) || e}`)
    return null
  })
  const proposals = (result.retro && result.retro.proposals) || []
  if (proposals.length) {
    const saved = await control(
      `node scripts/loop/run.mjs save --slug ${SLUG} --run ${RUN_ID} --proposals --json-file .loop/proposals.json --commit`,
      'save-proposals',
      'Retro',
      2,
      { path: '.loop/proposals.json', json: JSON.stringify({ proposals }) },
    )
    result.retro.saved = saved.ok ? saved.ids || [] : []
    log(
      saved.ok
        ? `Saved ${proposals.length} proposals to ${saved.path} (${(saved.ids || []).join(', ')}).`
        : `The proposals were not saved: ${saved.reason || 'no reason given'}. They are in result.retro.proposals.`,
    )
  }
}

return result
