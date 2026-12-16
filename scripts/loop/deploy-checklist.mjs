#!/usr/bin/env node
// What a deploy of this change needs, read from the diff against a base, never
// from memory. The first deploy of a feature once waited on a person finding a
// new migration, new secrets and a new sign-in return address by hand.
//
//   node scripts/loop/deploy-checklist.mjs --base origin/main
//
// Reads the committed change (<base>...HEAD) and lists:
//   migration  a new file matching the settings' `migrations` pattern (a common
//              migrations folder when it isn't set)
//   secret     a name added to or removed from the required secrets in
//              wrangler.jsonc, wrangler.json or wrangler.toml (secrets.required,
//              top level or per env)
//   var        a var added, removed or changed there (names only)
//   env        a name added, removed or changed in .dev.vars.example or
//              .env.example (names only, never values)
//   route      a new route whose path reads like a sign-in callback or a
//              webhook: a new file whose path says so, or a new path string
//              in the code
// Works in any repository, and prints an empty list when nothing applies:
//   { ok: true, base, migrations: <pattern>, items: [
//       { kind: "migration", file, action },
//       { kind: "secret" | "var", name, change: "added" | "removed" | "changed", file, env?, action },
//       { kind: "env", name, change, file, action },
//       { kind: "route", why: "sign-in callback" | "webhook", file, path?, action } ] }
// or { ok: false, reason }.
import { spawnSync } from 'node:child_process'
import { ROOT, loopConfig } from './lib/loop-config.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const out = (value) => {
  console.info(JSON.stringify(value, null, 2))
  process.exit(0)
}
process.on('uncaughtException', (error) => out({ ok: false, reason: String(error?.message ?? error).slice(0, 500) }))

const config = loopConfig()
const base = arg('base') ?? `origin/${config.baseBranch}`
const git = (args) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: (r.stderr ?? '').trim() }
}
if (!git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]).ok)
  out({ ok: false, reason: `The base ${base} isn't a commit in this repository. Pass --base with a branch, tag or commit.` })
const range = `${base}...HEAD`
const mergeBase = git(['merge-base', base, 'HEAD']).stdout.trim()
/** A file's text at the base and at HEAD; empty when it doesn't exist there. */
const before = (file) => {
  const r = git(['show', `${mergeBase}:${file}`])
  return r.ok ? r.stdout : ''
}
const now = (file) => {
  const r = git(['show', `HEAD:${file}`])
  return r.ok ? r.stdout : ''
}
const lines = (text) => text.split('\n').filter(Boolean)
const added = lines(git(['diff', '--name-only', '--diff-filter=A', range]).stdout)
const changed = lines(git(['diff', '--name-only', range]).stdout)
const items = []

// Docs and tests deploy nothing.
const ignored = (f) =>
  /^(docs|\.claude|\.github)\//.test(f) ||
  /(^|\/)(__tests__|tests?|spec|e2e|fixtures?)\//.test(f) ||
  /\.(test|spec)\.\w+$/.test(f) ||
  /\.(md|mdx|txt)$/.test(f)

// Migrations: new files only. An edited migration that already ran is a
// different problem, and the risk check reads what migrations change.
const migrations = config.migrations ?? '(^|/)(migrations?|migrate|drizzle)/[^/]+\\.(sql|js|ts|py|rb)$'
for (const file of added.filter((f) => !ignored(f) && new RegExp(migrations).test(f)))
  items.push({ kind: 'migration', file, action: 'Apply it to the production database before or with the deploy.' })

// wrangler.jsonc / wrangler.json: comments and trailing commas taken out,
// strings left alone.
function parseJsonc(text) {
  let clean = ''
  for (let i = 0, inString = false; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      clean += ch
      if (ch === '\\') clean += text[++i] ?? ''
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
      clean += ch
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      clean += '\n'
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2)
      if (i === -1) break
      i++
    } else clean += ch
  }
  return JSON.parse(clean.replace(/,(\s*[}\]])/g, '$1') || '{}')
}

/** Vars (name -> value) and required secrets of one parsed wrangler setup, keyed "env|name". */
function wranglerNames(parsed) {
  const vars = new Map()
  const secrets = new Set()
  const take = (part, env) => {
    for (const [name, value] of Object.entries(part?.vars ?? {})) vars.set(`${env}|${name}`, JSON.stringify(value))
    for (const name of part?.secrets?.required ?? []) secrets.add(`${env}|${name}`)
  }
  take(parsed, '')
  for (const [env, part] of Object.entries(parsed?.env ?? {})) take(part, env)
  return { vars, secrets }
}

// wrangler.toml: only what this needs, [vars], [secrets] required = [...],
// and their [env.<name>.*] forms, plus inline `vars = { ... }`.
function parseToml(text) {
  const parsed = {}
  const at = (path) => path.reduce((node, key) => (node[key] ??= {}), parsed)
  const unquote = (s) => s.trim().replace(/^["']|["']$/g, '')
  const uncomment = (line) => line.replace(/\s+#[^"']*$/, '').replace(/^\s*#.*$/, '')
  let table = []
  const all = text.split('\n')
  for (let i = 0; i < all.length; i++) {
    const line = uncomment(all[i]).trim()
    if (!line) continue
    if (line.startsWith('[[')) {
      table = ['[[array]]']
      continue
    }
    const header = line.match(/^\[([^\]]+)\]$/)
    if (header) {
      table = header[1].split('.').map(unquote)
      continue
    }
    const pair = line.match(/^("[^"]+"|[\w-]+)\s*=\s*(.*)$/)
    if (!pair || table[0] === '[[array]]') continue
    const key = unquote(pair[1])
    let value = pair[2]
    if (value.startsWith('[') && !value.includes(']'))
      while (i + 1 < all.length && !value.includes(']')) value += uncomment(all[++i])
    const last = table.at(-1)
    if (last === 'vars') at(table)[key] = value.trim()
    else if (last === 'secrets' && key === 'required')
      at(table).required = [...value.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2])
    else if (key === 'vars' && value.startsWith('{'))
      for (const m of value.matchAll(/("[^"]+"|[\w-]+)\s*=\s*("[^"]*"|'[^']*'|[^,}]+)/g)) at([...table, 'vars'])[unquote(m[1])] = m[2].trim()
  }
  return parsed
}

for (const file of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].filter((f) => changed.includes(f))) {
  const parse = file.endsWith('.toml') ? parseToml : parseJsonc
  const was = wranglerNames(parse(before(file)))
  const is = wranglerNames(parse(now(file)))
  const split = (key) => {
    const [env, name] = key.split('|')
    return { name, ...(env ? { env } : {}) }
  }
  const put = ({ name, env }) => `wrangler secret put ${name}${env ? ` --env ${env}` : ''}`
  for (const key of is.secrets)
    if (!was.secrets.has(key))
      items.push({ kind: 'secret', ...split(key), change: 'added', file, action: `Set it in production before deploying (${put(split(key))}).` })
  for (const key of was.secrets)
    if (!is.secrets.has(key))
      items.push({ kind: 'secret', ...split(key), change: 'removed', file, action: 'No longer required; delete it from production after the deploy.' })
  for (const [key, value] of is.vars) {
    const change = !was.vars.has(key) ? 'added' : was.vars.get(key) !== value ? 'changed' : null
    if (change)
      items.push({ kind: 'var', ...split(key), change, file, action: 'Deployed with the Worker; check its value is right for production.' })
  }
  for (const key of was.vars.keys())
    if (!is.vars.has(key))
      items.push({ kind: 'var', ...split(key), change: 'removed', file, action: 'Removed by the deploy; check nothing in production still reads it.' })
}

// Example env files: names only. A value is never read past its line's "=".
const envNames = (text) => {
  const names = new Map()
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=(.*)$/)
    if (m) names.set(m[1], m[2].trim())
  }
  return names
}
for (const file of ['.dev.vars.example', '.env.example'].filter((f) => changed.includes(f))) {
  const was = envNames(before(file))
  const is = envNames(now(file))
  const action = {
    added: 'A new setting: make sure production has it, as a secret or a var.',
    changed: 'Its example changed; check the value production has.',
    removed: 'No longer used; remove it from production after the deploy.',
  }
  for (const [name, value] of is) {
    const change = !was.has(name) ? 'added' : was.get(name) !== value ? 'changed' : null
    if (change) items.push({ kind: 'env', name, change, file, action: action[change] })
  }
  for (const name of was.keys()) if (!is.has(name)) items.push({ kind: 'env', name, change: 'removed', file, action: action.removed })
}

// Routes. A sign-in callback must be registered with the provider as a return
// address, and a webhook with its sender, on the production domain.
const ROUTE_WORD = /callback|webhook|oauth/i
const why = (text) => (/webhook/i.test(text) ? 'webhook' : 'sign-in callback')
const routeAction = (kind) =>
  kind === 'webhook'
    ? 'Register its address on the production domain with the service that sends to it.'
    : "Register its address on the production domain as a return address (redirect URI) in the provider's settings."
const CODE = /\.(m?[jt]sx?|cjs|py|rb|go|php|java|kts?|rs|cs|exs?|swift|vue|svelte|astro)$/
const seen = new Set()
for (const file of added.filter((f) => !ignored(f) && CODE.test(f) && ROUTE_WORD.test(f))) {
  const kind = why(file)
  seen.add(file)
  items.push({ kind: 'route', why: kind, file, action: routeAction(kind) })
}
const diff = git(['diff', '--unified=0', '--no-color', range]).stdout
let file = null
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ ')) {
    file = line.slice(4).replace(/^b\//, '')
    continue
  }
  if (!line.startsWith('+') || !file || seen.has(file) || ignored(file) || !CODE.test(file)) continue
  const code = line.slice(1)
  if (/^\s*(import\b|export\s.*\bfrom\b)|\brequire\(/.test(code)) continue
  for (const m of code.matchAll(/(['"`])([^'"`\s]*\/[^'"`\s]*)\1/g)) {
    const path = m[2]
    // A path string naming the route's word, never a module file.
    if (!ROUTE_WORD.test(path) || /\.\w{1,4}$/.test(path) || /^\.\.?\//.test(path) || /:\/\//.test(path)) continue
    if (seen.has(`${file}|${path}`)) continue
    seen.add(`${file}|${path}`)
    const kind = why(path)
    items.push({ kind: 'route', why: kind, path, file, action: routeAction(kind) })
  }
}

out({ ok: true, base, migrations, items })
