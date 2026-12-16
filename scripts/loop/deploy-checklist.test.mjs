// Tests for scripts/loop/deploy-checklist.mjs on throwaway repositories.
//   node --test scripts/loop/deploy-checklist.test.mjs
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { makeRepo } from './lib/test-repo.mjs'

const repos = []
const repo = (options) => {
  const r = makeRepo(options)
  repos.push(r)
  return r
}
after(() => repos.forEach((r) => r.remove()))

const pick = (items, kind) => items.filter((i) => i.kind === kind)
const brief = (item) => `${item.change ?? ''} ${item.name ?? item.path ?? item.file}${item.env ? ` (${item.env})` : ''}`.trim()

describe('deploy-checklist.mjs', () => {
  it('lists new migrations, secret and var changes, new env names and new callback or webhook routes', () => {
    const r = repo({
      config: { migrations: '^drizzle/.*\\.sql$' },
      files: {
        'wrangler.jsonc': `{
  // Comments with "quotes", // slashes and a trailing comma must not break it.
  "name": "app",
  "routes": [{ "pattern": "https://example.com/*" }],
  "vars": { "APP_URL": "https://example.com", "MODE": "prod" },
  "secrets": { "required": ["AUTH_SECRET"] },
  "env": { "staging": { "vars": { "APP_URL": "https://staging.example.com" } } },
}
`,
        '.dev.vars.example': 'APP_URL=\nAUTH_SECRET=\n# a comment\n',
        'app/routes.ts': "export default [route('/', 'routes/home.tsx')]\n",
        'drizzle/0000_init.sql': 'CREATE TABLE a (id integer);\n',
      },
    })
    const base = r.git('rev-parse', 'HEAD')
    r.write('drizzle/0001_users.sql', 'CREATE TABLE users (id integer);\n')
    r.write('drizzle/0000_init.sql', 'CREATE TABLE a (id integer, b text);\n')
    r.write('docs/drizzle/notes.md', 'Not a migration.\n')
    r.write(
      'wrangler.jsonc',
      `{
  // Comments with "quotes", // slashes and a trailing comma must not break it.
  "name": "app",
  "routes": [{ "pattern": "https://example.com/*" }],
  "vars": { "APP_URL": "https://example.com", "MODE": "beta", "FEATURE_X": "on" },
  "secrets": { "required": ["AUTH_SECRET", "GOOGLE_CLIENT_SECRET"] },
  "env": { "staging": { "vars": { "APP_URL": "https://staging.example.com", "MODE": "beta" }, "secrets": { "required": ["STAGING_KEY"] } } },
}
`,
    )
    r.write('.dev.vars.example', 'APP_URL=\nAUTH_SECRET=\nGOOGLE_CLIENT_ID=abc-real-looking-value\nexport RESEND_KEY="re_123"\n# a comment\n')
    r.write(
      'app/routes.ts',
      "import { x } from './callback/helpers'\nexport default [\n  route('/', 'routes/home.tsx'),\n  route('auth/callback/google', 'routes/auth-callback.tsx'),\n  route('/api/webhooks/stripe', 'routes/stripe.ts'),\n]\nexport const stripeHook = '/api/webhooks/stripe'\n",
    )
    r.write('app/routes/auth.oauth.microsoft.tsx', 'export default function Page() {}\n')
    r.write('e2e/callback.spec.ts', "test('x', () => page.goto('/auth/callback/x'))\n")
    r.commit('change')

    const result = r.run('deploy-checklist.mjs', ['--base', base])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    const { items } = result.json
    assert.doesNotMatch(result.stdout, /abc-real-looking-value|re_123|example\.com\/\*|beta/)

    assert.deepEqual(pick(items, 'migration').map((i) => i.file), ['drizzle/0001_users.sql'])
    assert.deepEqual(pick(items, 'secret').map(brief).sort(), ['added GOOGLE_CLIENT_SECRET', 'added STAGING_KEY (staging)'])
    assert.deepEqual(pick(items, 'var').map(brief).sort(), ['added FEATURE_X', 'added MODE (staging)', 'changed MODE'])
    assert.deepEqual(pick(items, 'env').map(brief).sort(), ['added GOOGLE_CLIENT_ID', 'added RESEND_KEY'])
    assert.deepEqual(
      pick(items, 'route').map((i) => `${i.why}: ${i.path ?? i.file}`).sort(),
      ['sign-in callback: app/routes/auth.oauth.microsoft.tsx', 'sign-in callback: auth/callback/google', 'webhook: /api/webhooks/stripe'],
    )
    for (const item of items) assert.ok(item.action, `${item.kind} ${brief(item)} says what to do`)
  })

  it('reads wrangler.toml too', () => {
    const r = repo({ files: { 'wrangler.toml': 'name = "app"\n\n[vars]\nA = "1"\n' } })
    const base = r.git('rev-parse', 'HEAD')
    r.write(
      'wrangler.toml',
      'name = "app"\n\n[vars]\nA = "1"\nB = "2" # a comment\n\n[secrets]\nrequired = [\n  "S1",\n  "S2",\n]\n\n[env.production.vars]\nC = "3"\n',
    )
    r.commit('change')
    const result = r.run('deploy-checklist.mjs', ['--base', base])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.deepEqual(pick(result.json.items, 'secret').map(brief).sort(), ['added S1', 'added S2'])
    assert.deepEqual(pick(result.json.items, 'var').map(brief).sort(), ['added B', 'added C (production)'])
  })

  it('prints an empty list when nothing in the change needs anything at deploy', () => {
    const r = repo({ files: { 'README.md': '# App\n' } })
    const base = r.git('rev-parse', 'HEAD')
    r.write('README.md', '# App\n\nMore words.\n')
    r.write('src/index.js', "console.log('hello')\n")
    r.commit('change')
    const result = r.run('deploy-checklist.mjs', ['--base', base])
    assert.equal(result.json?.ok, true, result.stdout + result.stderr)
    assert.deepEqual(result.json.items, [])
  })

  it('fails with a reason when the base does not exist', () => {
    const r = repo()
    const result = r.run('deploy-checklist.mjs', ['--base', 'no-such-ref'])
    assert.equal(result.json?.ok, false, result.stdout + result.stderr)
    assert.match(result.json.reason, /no-such-ref/)
  })
})
