#!/usr/bin/env node
// Checks the loop itself, before and after any change to it: every loop
// script parses, the dry run passes (the real workflow with stub agents, no
// tokens), and every test file beside the scripts passes (the guard's, and the
// scripts' own tests on throwaway repositories).
//
//   node scripts/loop/self-check.mjs
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from './lib/loop-config.mjs'

const step = (label, cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) {
    console.error(`FAIL  ${label}\n${`${r.stdout}${r.stderr}`.slice(-3000)}`)
    process.exit(1)
  }
  console.info(`pass  ${label}`)
}

for (const dir of ['scripts/loop', 'scripts/loop/lib'])
  for (const file of readdirSync(join(ROOT, dir)).filter((f) => f.endsWith('.mjs')))
    step(`${dir}/${file} parses`, 'node', ['--check', join(dir, file)])
step('the dry run', 'node', ['.claude/workflows/dry-run.mjs'])
// Each test file works on throwaway repositories of its own, so four run at once.
const tests = readdirSync(join(ROOT, 'scripts/loop')).filter((f) => f.endsWith('.test.mjs')).sort()
const failed = []
const lane = async () => {
  for (let file; (file = tests.shift()); ) {
    const label = `the ${file.replace('.test.mjs', '')} tests`
    const { code, output } = await new Promise((done) => {
      const child = spawn('node', ['--test', `scripts/loop/${file}`], { cwd: ROOT })
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (output += chunk))
      child.on('close', (code) => done({ code, output }))
    })
    if (code === 0) console.info(`pass  ${label}`)
    else {
      failed.push(label)
      console.error(`FAIL  ${label}\n${output.slice(-3000)}`)
    }
  }
}
await Promise.all([lane(), lane(), lane(), lane()])
if (failed.length) process.exit(1)
console.info('The loop is sound.')
