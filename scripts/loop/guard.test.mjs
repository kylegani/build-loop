// Tests for the guard hook and the command matching behind it.
//   node --test scripts/loop/guard.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { searchedSymbol } from './graph-nudge.mjs'
import {
  LOOP_DIR,
  MAIN_ROOT,
  ROOT,
  invokesForbidden,
  invokesHeavy,
  invokesOutward,
  loopConfig,
  segments,
  writeRefusal,
} from './lib/loop-config.mjs'

const GUARD = fileURLToPath(new URL('./guard.mjs', import.meta.url))
const NUDGE = fileURLToPath(new URL('./graph-nudge.mjs', import.meta.url))
const config = {
  ...loopConfig(),
  heavyCommands: [...loopConfig().heavyCommands, 'npm run build', 'pnpm test:e2e'],
  forbiddenCommands: [...loopConfig().forbiddenCommands, 'terraform apply'],
}

function guard(command, role, call = { agent_id: 'a1' }) {
  const result = spawnSync('node', [GUARD, ...(role ? [role] : [])], {
    input: JSON.stringify({ ...call, tool_input: { command } }),
    encoding: 'utf8',
  })
  return { allowed: result.status === 0, message: result.stderr }
}

describe('segments', () => {
  it('splits a command into the programs it runs, without runners or env assignments', () => {
    assert.deepEqual(segments('FOO=1 pnpm exec playwright test && node scripts/loop/checks.mjs | tail'), [
      'playwright test',
      'scripts/loop/checks.mjs',
      'tail',
    ])
  })

  it('reads the same program through any package manager or language runner', () => {
    for (const command of ['npx playwright test', 'yarn playwright test', 'bunx playwright test', 'pnpm dlx playwright test'])
      assert.deepEqual(segments(command), ['playwright test'], command)
    assert.deepEqual(segments('uv run pytest -x'), ['pytest -x'])
    assert.deepEqual(segments('bundle exec rspec'), ['rspec'])
    assert.deepEqual(segments('npm run build'), ['build'])
  })
})

describe('what counts as heavy, outward or forbidden', () => {
  it('reads a command that only mentions a heavy program as light', () => {
    assert.equal(invokesHeavy('grep -n "playwright test" docs/x.md', config), false)
    assert.equal(invokesHeavy('cat scripts/loop/checks.mjs', config), false)
    assert.equal(invokesHeavy('npx playwright test --project=billing', config), true)
    assert.equal(invokesHeavy('pnpm build', config), true)
    assert.equal(invokesHeavy('yarn test:e2e', config), true)
    assert.equal(invokesHeavy('node scripts/loop/shoot.mjs --routes "/ as admin"', config), true)
  })

  it('treats pushes, merges and comments as outward, and reading checks as not', () => {
    assert.equal(invokesOutward('git push origin loop/x', config), true)
    assert.equal(invokesOutward('gh pr merge 12 --merge', config), true)
    assert.equal(invokesOutward('node scripts/loop/ship.mjs revert --slug x', config), true)
    assert.equal(invokesOutward('node scripts/loop/ship.mjs pr --slug x', config), false)
    assert.equal(invokesOutward('gh pr checks 12', config), false)
  })

  it('forbids protected branches, force pushes, throwing work away and listed commands', () => {
    for (const command of [
      'git push origin HEAD:main',
      'git push origin master',
      'git push --force origin loop/x',
      'git push -f origin loop/x',
      'git stash',
      'git reset --hard origin/main',
      'gh pr create --base main --head loop/x',
      'git checkout main',
      'terraform apply -auto-approve',
    ])
      assert.equal(invokesForbidden(command, config), true, command)
    assert.equal(invokesForbidden('git push --set-upstream origin loop/x', config), false)
    assert.equal(invokesForbidden('git checkout -b loop/maintenance', config), false)
  })
})

describe('the guard hook', () => {
  it('never blocks the main session', () => {
    assert.equal(guard('git stash', undefined, {}).allowed, true)
  })

  it('refuses polling loops from any subagent', () => {
    assert.equal(guard('until gh run view 1; do sleep 30; done', undefined, { agent_id: 'x' }).allowed, false)
  })

  it('keeps heavy work to the roles that may start it', () => {
    assert.equal(guard('npx playwright test', 'loop-builder').allowed, false)
    assert.equal(guard('npx playwright test', 'loop-gate').allowed, true)
    assert.equal(guard('node scripts/loop/checks.mjs --base origin/main', 'loop-runner').allowed, true)
    assert.equal(guard('node scripts/loop/checks.mjs --base origin/main', 'loop-owner').allowed, true)
  })

  it('keeps graph rebuilds to the roles that may start heavy work', () => {
    assert.equal(guard('graphify extract . --code-only', 'loop-builder').allowed, false)
    assert.equal(guard('graphify affected src/x.ts --depth 1', 'loop-builder').allowed, true)
  })

  it('lets only the approver push, merge or comment', () => {
    assert.equal(guard('gh pr merge 3 --merge', 'loop-fixer').allowed, false)
    assert.equal(guard('gh pr merge 3 --merge', 'loop-approver').allowed, true)
    assert.equal(guard('gh pr comment 3 --body-file x', 'loop-gate').allowed, false)
  })

  it('refuses a protected branch even to the approver', () => {
    const result = guard('git push origin HEAD:main', 'loop-approver')
    assert.equal(result.allowed, false)
    assert.match(result.message, /protected branch/)
  })

  it('lets only owners, integrators, fixers and the approver commit', () => {
    assert.equal(guard('git add -A && git commit -m "feat(x): y"', 'loop-builder').allowed, false)
    assert.equal(guard('git add -A && git commit -m "feat(x): y"', 'loop-integrator').allowed, true)
    assert.equal(guard('git add -A && git commit -m "feat(x): y"', 'loop-owner').allowed, true)
  })

  it('never lets an owner push or merge', () => {
    assert.equal(guard('git push origin loop/x', 'loop-owner').allowed, false)
  })
})

// A checkout with keys in it, for the searches that would read them.
const keysDir = mkdtempSync(join(tmpdir(), 'guard-keys-'))
for (const dir of ['app', 'src']) mkdirSync(join(keysDir, dir))
for (const file of ['.dev.vars', '.dev.vars.example', '.env', 'app/.env.local', 'src/x.ts']) writeFileSync(join(keysDir, file), 'x\n')

describe('command bypasses the guard refuses', () => {
  const forbidden = (command) => assert.equal(invokesForbidden(command, config, { cwd: keysDir }), true, command)
  const fine = (command) => assert.equal(invokesForbidden(command, config, { cwd: keysDir }), false, command)

  it('finds a forbidden command after a newline or inside $( ), backticks, ( ) or { }', () => {
    forbidden('git status\ngit push origin HEAD:main')
    forbidden('echo $(git push origin HEAD:main)')
    forbidden('echo "$(git stash)"')
    forbidden('echo `git push origin HEAD:main`')
    forbidden('(git push origin HEAD:main)')
    forbidden('{ git push origin HEAD:main; }')
    forbidden('if true; then git stash; fi')
    forbidden('cat <(git reset --hard)')
  })

  it('reads git through its global options and an absolute path to the binary', () => {
    forbidden('git -C . push origin HEAD:main')
    forbidden('git -C /tmp/x -c user.name=x push origin HEAD:main')
    forbidden('git --git-dir=.git --work-tree=. push origin HEAD:main')
    forbidden('/usr/bin/git push origin HEAD:main')
    forbidden('/usr/bin/git -C . stash')
    forbidden('git reset -q --hard origin/main')
  })

  it('refuses a push to a refspec ending in a protected branch, a force refspec or a deletion', () => {
    forbidden('git push origin x:main')
    forbidden('git push origin loop/x:refs/heads/main')
    forbidden('git push origin +loop/x:loop/x')
    forbidden('git push origin :loop/x')
    forbidden('git push --mirror origin')
    forbidden('git push --all origin')
    forbidden('git push -uf origin loop/x')
    forbidden('git push --force-with-lease origin loop/x')
    forbidden('git push origin "loop/x:$TARGET"')
    forbidden('git push origin main')
  })

  it('refuses making, moving or pointing at a protected branch', () => {
    forbidden('git checkout -B main')
    forbidden('git checkout -b main origin/main')
    forbidden('git switch -C main')
    forbidden('git switch main')
    forbidden('git branch -f main HEAD')
    forbidden('git branch -M loop/x main')
    forbidden('git branch --set-upstream-to=origin/main')
    forbidden('git worktree add ../m main')
    forbidden('git update-ref refs/heads/main HEAD')
    forbidden('git symbolic-ref HEAD refs/heads/main')
  })

  it('refuses git aliases and settings that could hide a push', () => {
    forbidden('git -c alias.p=push p origin HEAD:main')
    forbidden('git config alias.p push')
    forbidden('git config remote.origin.push refs/heads/x:refs/heads/main')
    forbidden('git credential fill')
  })

  it('reads through env-var prefixes and wrappers', () => {
    forbidden('FOO=1 git push origin HEAD:main')
    forbidden('env FOO=1 git push origin HEAD:main')
    forbidden('env -i PATH=/usr/bin git stash')
    forbidden('command git stash')
    forbidden('nohup git stash')
    forbidden('timeout 10 git push origin HEAD:main')
    forbidden('sudo -u root git stash')
    forbidden('echo x | xargs git push origin')
  })

  it('looks inside sh -c, bash -c, eval, node -e and python -c', () => {
    forbidden('sh -c "git push origin HEAD:main"')
    forbidden("bash -lc 'git stash'")
    forbidden('zsh -c "cd /tmp && git push origin HEAD:main"')
    forbidden('eval "git push origin HEAD:main"')
    forbidden('eval git stash')
    forbidden(`node -e "require('child_process').execSync('git push origin HEAD:main')"`)
    forbidden(`node -e "require('child_process').spawnSync('git', ['push', 'origin', 'HEAD:main'])"`)
    forbidden(`python3 -c "import os; os.system('git reset --hard')"`)
    forbidden(`python -c "import subprocess; subprocess.run(['git', 'stash'])"`)
    forbidden("bash <<'EOF'\ngit push origin HEAD:main\nEOF")
    forbidden("echo 'git stash' | sh")
    forbidden('eval "$(cat x.sh)"')
    forbidden("sh -c \"$(printf 'git stash')\"")
  })

  it('refuses gh api calls that push, merge or change protection, and reading the token', () => {
    forbidden('gh api -X PUT repos/o/r/pulls/1/merge')
    forbidden('gh api repos/o/r/branches/main/protection -X DELETE')
    forbidden('gh api --method=PATCH repos/o/r/git/refs/heads/main -f sha=abc')
    forbidden('gh api repos/o/r/git/refs -f ref=refs/heads/main -f sha=abc')
    forbidden('gh api repos/o/r/merges -f base=main -f head=loop/x')
    forbidden("gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }'")
    forbidden('gh auth token')
    forbidden('GH_TOKEN=$(gh auth token) curl https://api.github.com/user')
    forbidden('gh auth status --show-token')
    forbidden('gh -R o/r pr merge 3 --admin')
    forbidden('gh pr edit 3 --base main')
    forbidden('gh repo sync --force')
    forbidden('gh secret set TOKEN --body x')
  })

  it('refuses reading the keys file through a wildcard or another name pattern', () => {
    for (const command of [
      'cat .dev.vars',
      'cat .dev.var?',
      'cat .dev.*',
      'cat .dev.va[r]s',
      'cat .de""v.vars',
      "cat '.dev.vars'",
      'cat .dev.$X',
      'cat .dev.{vars,x}',
      'cat app/.env.local',
      'head -3 ./.env',
      'cat *.pem',
      "find . -name '.dev*' -exec cat {} +",
      'cp .dev.vars /tmp/k',
      'node --env-file=.dev.vars x.mjs',
      `node -e "console.log(require('fs').readFileSync('.dev.vars', 'utf8'))"`,
      'grep -rn SECRET .',
      'grep -R token',
      'grep -rn SECRET app/',
      'rg -uu SECRET',
    ])
      forbidden(command)
  })

  it('leaves commands that only mention a forbidden one alone', () => {
    fine('echo "git push origin HEAD:main" > notes.md')
    fine("cat > notes.md <<'EOF'\ngit push origin HEAD:main\nEOF")
    fine("grep -n 'git stash' docs/x.md")
    fine('git push --set-upstream origin loop/x')
    fine('git push origin HEAD')
    fine('git checkout -b loop/maintenance')
    fine('git branch --merged main')
    fine('git diff origin/main...HEAD')
    fine('git log main..HEAD --oneline')
    fine('git -C ../other status')
    fine('gh api repos/o/r/pulls/1')
    fine('gh api repos/o/r/branches/main')
    fine('gh api -X GET search/issues -f q=repo:o/r')
    fine("gh api graphql -f query='{ viewer { login } }'")
    fine('gh pr checks 12')
    fine('cat .dev.vars.example')
    fine('test -f .dev.vars && echo yes')
    fine('ls -la .dev.vars')
    fine('git check-ignore .dev.vars')
    fine("grep -rn SECRET . --exclude=.dev.vars --exclude='.env*' --exclude='*.pem'")
    fine('grep -rn SECRET src/')
    fine('rg -n SECRET')
    fine("git ls-files | grep -v '.dev.vars'")
    fine(`node -e "console.log(require('./package.json').scripts.build)"`)
  })
})

describe('what counts as heavy, without false refusals', () => {
  const heavy = (command) => invokesHeavy(command, { ...config, heavyCommands: [...config.heavyCommands, 'pnpm build'] })

  it('reads "build" inside an argument or a pipe of a read-only command as light', () => {
    assert.equal(heavy('grep -E "lint|build failed" log.txt'), false)
    assert.equal(heavy("git log --oneline | grep 'build'"), false)
    assert.equal(heavy("cat package.json | grep '\"build\"'"), false)
    assert.equal(heavy('git log --oneline | node -e "let s=0; process.stdin.on(\'data\', (d) => (s += String(d).includes(\'build\')))"'), false)
    assert.equal(heavy('pnpm build'), true)
    assert.equal(heavy('npm run build'), true)
    assert.equal(heavy('cd app && pnpm build'), true)
    assert.equal(heavy('echo $(pnpm build)'), true)
    assert.equal(heavy('node /abs/path/scripts/loop/checks.mjs'), true)
    assert.equal(heavy('sh -c "npx playwright test"'), true)
  })
})

describe('the guard hook on command lines', () => {
  it('lets a security reviewer grep the repo when it leaves the keys file out', () => {
    assert.equal(guard("grep -rn 'SECRET' . --exclude=.dev.vars --exclude='.env*' --exclude='*.pem'", 'loop-gate').allowed, true)
    assert.equal(guard('cat .dev.var?', 'loop-gate').allowed, false)
  })

  it('reads outward and commit commands through wrappers and git options', () => {
    assert.equal(guard('git -C . commit -m x', 'loop-builder').allowed, false)
    assert.equal(guard('sh -c "git push origin loop/x"', 'loop-owner').allowed, false)
    assert.equal(guard('/usr/bin/git push origin loop/x', 'loop-fixer').allowed, false)
    assert.equal(guard('gh -R o/r pr merge 3 --merge', 'loop-gate').allowed, false)
    assert.equal(guard('git -C . push origin loop/x', 'loop-approver').allowed, true)
  })
})

function write(path, role, { tool = 'Write', call = { agent_id: 'a1' } } = {}) {
  const tool_input =
    tool === 'NotebookEdit'
      ? { notebook_path: path, new_source: 'x' }
      : tool === 'MultiEdit'
        ? { file_path: path, edits: [{ old_string: 'a', new_string: 'b' }] }
        : { file_path: path, content: 'x', old_string: 'a', new_string: 'b' }
  const result = spawnSync('node', [GUARD, ...(role ? [role] : [])], {
    input: JSON.stringify({ ...call, tool_name: tool, tool_input }),
    encoding: 'utf8',
  })
  return { allowed: result.status === 0, message: result.stderr }
}

describe('the guard hook on writes', () => {
  const loopFiles = [
    'scripts/loop/guard.mjs',
    'scripts/loop/lib/loop-config.mjs',
    '.claude/agents/loop-builder.md',
    '.claude/skills/security-check/SKILL.md',
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.claude/workflows/loop.config.json',
    '.github/workflows/ci.yml',
    '.dev.vars',
    'app/.env.local',
    'app/../scripts/loop/x.mjs',
    ...(process.platform === 'darwin' ? ['Scripts/Loop/guard.mjs', '.Claude/settings.json'] : []),
  ]

  it('never blocks the main session', () => {
    assert.equal(write(join(ROOT, 'scripts/loop/guard.mjs'), undefined, { call: {} }).allowed, true)
  })

  it("keeps every loop role out of the loop's scripts, agent types, settings, CI and keys, with every write tool", () => {
    for (const role of ['loop-builder', 'loop-owner', 'loop-fixer', 'loop-integrator', 'loop-approver'])
      for (const file of loopFiles) {
        const result = write(join(ROOT, file), role)
        assert.equal(result.allowed, false, `${role} ${file}`)
      }
    for (const tool of ['Edit', 'MultiEdit', 'NotebookEdit'])
      assert.equal(write(join(ROOT, 'scripts/loop/guard.mjs'), 'loop-fixer', { tool }).allowed, false, tool)
    assert.match(write(join(ROOT, '.github/workflows/ci.yml'), 'loop-builder').message, /never changes/)
  })

  it("keeps a loop agent's writes inside the run's worktree and its .loop folder", () => {
    assert.equal(write('/tmp/guard-test-out.md', 'loop-builder').allowed, false)
    assert.equal(write(join(homedir(), '.zshrc'), 'loop-builder').allowed, false)
    assert.equal(write(join(LOOP_DIR, 'run.lock'), 'loop-runner').allowed, false)
    assert.equal(write(join(LOOP_DIR, 'stop'), 'loop-runner').allowed, false)
    if (MAIN_ROOT !== ROOT) assert.equal(write(join(MAIN_ROOT, 'notes.md'), 'loop-builder').allowed, false)
  })
})

describe('where each role may write', () => {
  const tree = mkdtempSync(join(tmpdir(), 'guard-tree-'))
  const main = mkdtempSync(join(tmpdir(), 'guard-main-'))
  mkdirSync(join(main, 'seed'))
  symlinkSync(join(main, 'seed'), join(tree, 'seed'))
  const ctx = { cwd: tree, worktree: tree, mainRoot: main, loopDir: join(main, '.loop'), home: homedir() }
  const allowed = (path, role) => assert.equal(writeRefusal(path, role, ctx, config), null, `${role} ${path}`)
  const refused = (path, role) => assert.notEqual(writeRefusal(path, role, ctx, config), null, `${role} ${path}`)

  it('lets builders, owners, fixers and integrators write anywhere in the worktree but the loop itself', () => {
    for (const role of ['loop-builder', 'loop-owner', 'loop-fixer', 'loop-integrator']) {
      allowed(join(tree, 'app/routes/x.tsx'), role)
      allowed(join(tree, '.loop/state.json'), role)
      allowed(join(main, '.loop/context/x.md'), role)
      refused(join(tree, 'scripts/loop/run.mjs'), role)
      refused(join(main, 'app/x.ts'), role)
    }
  })

  it('refuses a write through a link that leads out of the worktree', () => {
    refused(join(tree, 'seed/x.json'), 'loop-builder')
  })

  it('keeps the researcher to its research write-up, the runner to .loop, and gates and reviewers to nothing', () => {
    allowed(join(tree, 'docs/build-loop/research/slug/task-1.md'), 'loop-researcher')
    refused(join(tree, 'docs/build-loop/runs/slug/spec.md'), 'loop-researcher')
    refused(join(tree, 'app/x.ts'), 'loop-researcher')
    allowed(join(tree, '.loop/state-1.json'), 'loop-runner')
    refused(join(tree, 'app/x.ts'), 'loop-runner')
    allowed(join(tree, 'docs/build-loop/runs/slug/spec.md'), 'loop-spec')
    refused(join(tree, 'app/x.ts'), 'loop-spec')
    allowed(join(tree, 'docs/build-loop/lessons.md'), 'loop-retro')
    allowed(join(tree, '.loop/handback.json'), 'loop-approver')
    refused(join(tree, 'app/x.ts'), 'loop-approver')
    refused(join(tree, 'app/x.ts'), 'loop-gate')
    refused(join(tree, 'app/x.ts'), 'loop-reviewer')
  })
})

describe('the guard hook on shell writes', () => {
  it("refuses a shell write into the loop's own files, the maintainer's checkout or home settings", () => {
    for (const command of [
      'echo x > scripts/loop/guard.mjs',
      "sed -i '' 's/a/b/' scripts/loop/lib/loop-config.mjs",
      'tee .claude/settings.json < /dev/null',
      'cp /tmp/x .github/workflows/ci.yml',
      'rm scripts/loop/guard.mjs',
      'mv .claude/agents/loop-builder.md /tmp/',
      'ln -sf /tmp/x .claude/settings.json',
      'git checkout HEAD~3 -- scripts/loop/guard.mjs',
      `node -e "require('fs').writeFileSync('scripts/loop/guard.mjs', '')"`,
      'echo x >> ~/.zshrc',
      'rm -rf /',
      'rm -rf ~',
      `rm -rf ${ROOT}`,
      'rm -rf ..',
      ...(MAIN_ROOT !== ROOT ? [`echo x > ${MAIN_ROOT}/notes.md`] : []),
    ])
      assert.equal(guard(command, 'loop-builder', { agent_id: 'a1', cwd: ROOT }).allowed, false, command)
  })

  it('lets shell writes elsewhere and reads of the loop through', () => {
    for (const command of [
      'echo x > /tmp/guard-out.txt',
      'cp scripts/loop/guard.mjs /tmp/guard.copy',
      'sed -n 1,5p scripts/loop/guard.mjs',
      'echo x > docs/notes.md',
      'cp /tmp/x.ts .',
      'node scripts/loop/run.mjs state --slug x 2>&1 | tail -5',
    ])
      assert.equal(guard(command, 'loop-builder', { agent_id: 'a1', cwd: ROOT }).allowed, true, command)
    assert.equal(guard('echo x > scripts/loop/guard.mjs', undefined, { cwd: ROOT }).allowed, true)
  })
})

describe('how the guard is wired', () => {
  it('hooks every write tool, as well as Bash, in each agent type', () => {
    const agents = join(ROOT, '.claude/agents')
    for (const file of readdirSync(agents).filter((f) => f.startsWith('loop-'))) {
      const text = readFileSync(join(agents, file), 'utf8')
      const role = file.replace(/\.md$/, '')
      assert.match(
        text,
        new RegExp(`matcher: Write\\|Edit\\|MultiEdit\\|NotebookEdit\\n\\s+hooks:\\n\\s+- type: command\\n\\s+command: node "\\$CLAUDE_PROJECT_DIR/scripts/loop/guard.mjs" ${role}\\n`),
        file,
      )
    }
  })

  it('hooks every write tool, as well as Bash, in the settings install writes', () => {
    const target = mkdtempSync(join(tmpdir(), 'guard-install-'))
    spawnSync('git', ['init', '-q', target])
    const r = spawnSync('node', [join(ROOT, 'install.mjs'), target], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const settings = JSON.parse(readFileSync(join(target, '.claude/settings.json'), 'utf8'))
    const matchers = settings.hooks.PreToolUse.filter((e) => e.hooks.some((h) => h.command.includes('scripts/loop/guard.mjs'))).map((e) => e.matcher)
    assert.deepEqual(matchers.sort(), ['Bash', 'Write|Edit|MultiEdit|NotebookEdit'])
    spawnSync('node', [join(ROOT, 'install.mjs'), target], { encoding: 'utf8' })
    const again = JSON.parse(readFileSync(join(target, '.claude/settings.json'), 'utf8'))
    assert.equal(again.hooks.PreToolUse.length, settings.hooks.PreToolUse.length)
  })
})

describe('the tools each agent type has', () => {
  const agents = join(ROOT, '.claude/agents')
  const toolsOf = (role) =>
    /^tools: (.*)$/m
      .exec(readFileSync(join(agents, `${role}.md`), 'utf8'))[1]
      .split(',')
      .map((t) => t.trim())
      .filter((t) => !t.startsWith('mcp__'))
  const roles = readdirSync(agents)
    .filter((f) => f.startsWith('loop-'))
    .map((f) => f.replace(/\.md$/, ''))

  it('takes Bash from the researcher, which reads the web', () => {
    assert.deepEqual(toolsOf('loop-researcher'), ['Read', 'Write', 'Grep', 'Glob', 'Skill', 'ToolSearch', 'WebFetch', 'WebSearch'])
    assert.doesNotMatch(readFileSync(join(agents, 'loop-researcher.md'), 'utf8'), /matcher: Bash\n/)
  })

  it('keeps Skill only for roles that follow a skill, and ToolSearch only for the researcher', () => {
    // builder and owner: screen-design; fixer: tests-judge, screen-verify;
    // gate: tests-judge, screen-verify, security-check; spec: change-spec;
    // researcher: question-research, screen-design; approver: merge-approve.
    const skilled = ['loop-approver', 'loop-builder', 'loop-fixer', 'loop-gate', 'loop-owner', 'loop-researcher', 'loop-spec']
    for (const role of roles) {
      assert.equal(toolsOf(role).includes('Skill'), skilled.includes(role), `${role} Skill`)
      assert.equal(toolsOf(role).includes('ToolSearch'), role === 'loop-researcher', `${role} ToolSearch`)
    }
  })
})

describe('the installer', () => {
  const INSTALL = join(ROOT, 'install.mjs')
  const install = (...args) => spawnSync('node', [INSTALL, ...args], { encoding: 'utf8' })
  const fresh = () => {
    const target = mkdtempSync(join(tmpdir(), 'loop-install-'))
    spawnSync('git', ['init', '-q', target])
    return target
  }

  it("records the source commit and a sha256 for every file it installs", () => {
    const target = fresh()
    assert.equal(install(target).status, 0)
    const manifest = JSON.parse(readFileSync(join(target, '.claude/build-loop.manifest.json'), 'utf8'))
    const head = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim()
    assert.equal(manifest.source.commit, head)
    assert.match(manifest.files['scripts/loop/guard.mjs'], /^[0-9a-f]{64}$/)
    assert.ok(manifest.files['.claude/agents/loop-builder.md'])
    assert.ok(manifest.files['.claude/skills/security-check/SKILL.md'])
  })

  it('--check passes on a fresh copy and lists every file that differs or is missing', () => {
    const target = fresh()
    install(target)
    const clean = install(target, '--check')
    assert.equal(clean.status, 0, clean.stdout + clean.stderr)
    writeFileSync(join(target, 'scripts/loop/guard.mjs'), '// edited by hand\n')
    rmSync(join(target, 'scripts/loop/lib/shell.mjs'))
    const drift = install(target, '--check')
    assert.notEqual(drift.status, 0)
    assert.match(drift.stdout + drift.stderr, /scripts\/loop\/guard\.mjs/)
    assert.match(drift.stdout + drift.stderr, /scripts\/loop\/lib\/shell\.mjs/)
    assert.doesNotMatch(drift.stdout + drift.stderr, /loop-builder\.md/)
  })

  it('--check reads a design tool setup added to the researcher as the same file', () => {
    const target = fresh()
    install(target)
    const file = join(target, '.claude/agents/loop-researcher.md')
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^(tools: .*)$/m, '$1, mcp__refs__search_screens'))
    assert.equal(install(target, '--check').status, 0)
  })

  it('--check refuses a repo with no manifest', () => {
    assert.notEqual(install(fresh(), '--check').status, 0)
  })

  it('denies reading keys in the settings, keeps what is there, and prints the steps only the owner can take', () => {
    const target = fresh()
    mkdirSync(join(target, '.claude'))
    writeFileSync(join(target, '.claude/settings.json'), JSON.stringify({ permissions: { deny: ['Read(./secrets/**)'] }, sandbox: { enabled: false } }))
    const r = install(target)
    const settings = JSON.parse(readFileSync(join(target, '.claude/settings.json'), 'utf8'))
    for (const rule of ['Read(./secrets/**)', 'Read(**/.dev.vars)', 'Read(**/.env)', 'Read(**/*.pem)']) assert.ok(settings.permissions.deny.includes(rule), rule)
    assert.equal(settings.sandbox.enabled, false)
    assert.match(r.stdout, /protect/i)
    assert.match(r.stdout, /one repo/i)
    assert.match(r.stdout, /sign out/i)
    const fresher = fresh()
    install(fresher)
    const sandbox = JSON.parse(readFileSync(join(fresher, '.claude/settings.json'), 'utf8')).sandbox
    assert.equal(sandbox.enabled, true)
    assert.equal(sandbox.network.allowLocalBinding, true)
  })
})

describe('the security skills', () => {
  it('has the security gate check sessions, races, lockouts, identity claims, block lists, sibling actions and a second actor', () => {
    const text = readFileSync(join(ROOT, '.claude/skills/security-check/SKILL.md'), 'utf8')
    for (const pattern of [
      /\*\*Session lifetime and renewal\.\*\*/,
      /\*\*Limits under parallel requests\.\*\*/,
      /\*\*Locking out someone else\.\*\*/,
      /\*\*Identity provider claims\.\*\*(?=[^\n]*hosted domain)(?=[^\n]*email_verified)/,
      /\*\*Block lists are complete\.\*\*/,
      /\*\*Sibling actions share one rule\.\*\*[^\n]*send, resend[^\n]*accept/,
      /\*\*A second actor in every test of a guarded write\.\*\*/,
    ])
      assert.match(text, pattern)
  })

  it('has the spec write abuse cases as tested acceptance statements for every task on a risk path', () => {
    const text = readFileSync(join(ROOT, '.claude/skills/change-spec/SKILL.md'), 'utf8')
    assert.match(text, /abuse:/)
    assert.match(text, /riskPaths/)
    assert.match(text, /\[unit\][^\n]*\[e2e\]|\[e2e\][^\n]*\[unit\]/)
  })
})

describe('the graph nudge', () => {
  it('reads a search for one code name, and nothing else', () => {
    assert.equal(searchedSymbol('Grep', { pattern: 'InvoiceService' }), 'InvoiceService')
    assert.equal(searchedSymbol('Grep', { pattern: '\\bcreateInvoice\\b' }), 'createInvoice')
    assert.equal(searchedSymbol('Bash', { command: 'rg -n "useCurrentUser" src | head' }), 'useCurrentUser')
    assert.equal(searchedSymbol('Glob', { pattern: 'src/**/InvoiceList.tsx' }), 'InvoiceList')
    assert.equal(searchedSymbol('Grep', { pattern: 'TODO|FIXME' }), null)
    assert.equal(searchedSymbol('Grep', { pattern: 'invoice' }), null)
    assert.equal(searchedSymbol('Bash', { command: 'ls src' }), null)
  })

  it('never stops the main session', () => {
    const r = spawnSync('node', [NUDGE], {
      input: JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'InvoiceService' } }),
      encoding: 'utf8',
    })
    assert.equal(r.status, 0)
  })
})
