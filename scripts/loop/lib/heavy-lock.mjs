// One heavy process on the machine at a time. checks.mjs and shoot.mjs take
// this lock, and a project can take it in its own e2e runner (see the README),
// so test suites, screenshots and builds never run beside each other, whoever
// starts them. A second one refuses to start and says who holds the lock,
// instead of piling another server on the machine.
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { HEAVY_LOCK, alive } from './loop-config.mjs'

// A process started by the lock's holder (an e2e runner the check script
// starts) runs under its parent's lock instead of refusing.
const PARENT = Number(process.env.LOOP_HEAVY_LOCK_PARENT) || null

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// A holder is { what, pid, since }; anything else in the file is garbage.
const holderIn = (text) => {
  try {
    const holder = JSON.parse(text)
    return Number.isInteger(holder?.pid) && holder.pid > 0 ? holder : null
  } catch {
    return null
  }
}

// Writes the whole entry to a file of this taker's own, then links it in as
// the lock. A link fails with EEXIST when the lock is there, so two takers
// that try together never both hold it, and the lock never appears half
// written (an empty file would read as garbage and be cleared).
function create(file, entry) {
  const mine = `${file}.${entry.pid}.new`
  writeFileSync(mine, JSON.stringify(entry))
  try {
    linkSync(mine, file)
    return true
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  } finally {
    rmSync(mine, { force: true })
  }
}

// A taker that crashed while clearing leaves its guard behind; after this
// long the guard is taken to be left over and removed.
export const CLEARING_STALE_MS = 30_000

// Deletes a dead holder's lock, only while holding the clearing guard and
// only when the lock still holds the text this taker read. Only the guard's
// holder deletes, and a new lock can't replace one that is there, so the lock
// it deletes is the dead one and never one another taker has just made. A
// taker that finds the guard held leaves the clearing to its holder.
function clearDead(file, seen, pid) {
  const guard = `${file}.clearing`
  try {
    if (Date.now() - statSync(guard).mtimeMs > CLEARING_STALE_MS) rmSync(guard, { force: true })
  } catch {
    // no guard
  }
  if (!create(guard, { pid })) return
  try {
    if (readText(file) === seen) rmSync(file, { force: true })
  } finally {
    rmSync(guard, { force: true })
  }
}

/**
 * One try at the lock file `file` for `entry` ({ what, pid, since }). Answers
 * null when `entry.pid` holds it now, or the holder that keeps it. A lock
 * whose holder is dead, or that holds garbage, is cleared and the create
 * tried once more.
 */
export function claimLock(file, entry, { isAlive = alive } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  for (let tries = 0; tries < 2; tries++) {
    if (create(file, entry)) return null
    const seen = readText(file)
    if (seen === null) continue
    const holder = holderIn(seen)
    if (holder?.pid === entry.pid) return null
    if (holder && isAlive(holder.pid)) return holder
    clearDead(file, seen, entry.pid)
  }
  // Another taker is clearing the lock or has just taken it.
  return holderIn(readText(file)) ?? { what: 'Another heavy process', pid: 'unknown', since: 'just now' }
}

/** Removes the lock file `file` only when process `pid` holds it. */
export function releaseLock(file, pid = process.pid) {
  if (holderIn(readText(file))?.pid === pid) rmSync(file, { force: true })
}

/**
 * Takes the lock for `what`. While a live process holds it, waits up to
 * `waitMs` (default none), then exits with code 2 and says who holds it. With
 * `onBusy`, that is called with the holder instead, and must end the process.
 */
export function takeHeavyLock(what, { waitMs = 0, onBusy = null } = {}) {
  if (PARENT && alive(PARENT)) return
  const until = Date.now() + waitMs
  let holder
  while (
    (holder = claimLock(HEAVY_LOCK, { what, pid: process.pid, since: new Date().toISOString() })) &&
    Date.now() < until
  )
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)
  if (holder) {
    if (onBusy) return onBusy(holder)
    console.error(
      `${holder.what} (process ${holder.pid}) is using the machine since ${holder.since}. Wait for it to finish; don't start ${what} beside it.`,
    )
    process.exit(2)
  }
  process.env.LOOP_HEAVY_LOCK_PARENT = String(process.pid)
  process.on('exit', releaseHeavyLock)
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
}

/** Gives the lock back if this process holds it. */
export function releaseHeavyLock() {
  releaseLock(HEAVY_LOCK)
}
