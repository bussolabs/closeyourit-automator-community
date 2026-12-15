import {createHash} from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  directoryLockOwnerName, lockProcessIdentity, parseDirectoryLockOwner, prepareDirectoryLockClaim,
  releaseDirectoryLock, type ProcessIdentity,
} from './directory-lock'

export interface LockInfo {
  pid: number
  startedAt: string
  label: string
}

export type IsAlive = (pid: number) => boolean

/** A pid is alive if `kill(pid, 0)` does not throw; EPERM = exists but without permission → alive. */
export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

type Owner = LockInfo & {generation?: string; identity?: string}

function inspect(file: string): Owner | null {
  try {
    const stat = fs.lstatSync(file)
    if (stat.isFile()) {
      // Legacy pidfiles have no process identity. Only a dead PID proves abandonment.
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (!Number.isSafeInteger(data?.pid) || data.pid <= 0) throw new Error('Invalid legacy cycle lock')
      return {pid: data.pid, label: data.label, startedAt: data.startedAt}
    }
    if (!stat.isDirectory()) throw new Error('Unexpected cycle lock type')
    const names = fs.readdirSync(file)
    // A previous release may have stopped between removing its marker and the empty parent.
    if (!names.length) return null
    const generation = names[0]
    const owner = parseDirectoryLockOwner(generation)
    const [key, timestamp, encoded, extra] = generation.split('.')
    const uuid = key.split('~')[2] ?? ''
    if (extra !== undefined || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid)) {
      throw new Error('Unknown cycle lock generation')
    }
    if (names.length !== 1 || !owner || !timestamp || encoded === undefined) throw new Error('Invalid cycle lock')
    return {...owner, generation, startedAt: new Date(Number(timestamp)).toISOString(), label: Buffer.from(encoded, 'base64url').toString()}
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function readLock(file: string): LockInfo | null {
  try {
    const owner = inspect(file)
    return owner && {pid: owner.pid, label: owner.label, startedAt: owner.startedAt}
  } catch { return null }
}

export interface LockHold {release(): void}

// Linux start ticks are relative to boot and can repeat after a restart.
function currentBoot(): string {
  if (process.platform !== 'linux') return process.platform
  return createHash('sha256').update(fs.readFileSync('/proc/sys/kernel/random/boot_id')).digest('hex').slice(0, 24)
}

/** Only an atomic publication grants ownership, even if several contenders see a stale marker. */
export function acquire(
  file: string, label: string, isAlive: IsAlive = defaultIsAlive, identify: ProcessIdentity = lockProcessIdentity,
  boot = currentBoot(),
): LockHold | false {
  const previous = inspect(file)
  if (previous && isAlive(previous.pid)) {
    if (!previous.identity) return false
    const actual = identify(previous.pid)
    if (!actual) throw new Error('Cannot verify cycle lock owner')
    if (boot + ':' + actual === previous.identity) return false
  }
  const identity = identify(process.pid)
  if (!identity) throw new Error('Cannot establish cycle lock identity')
  const generation = [directoryLockOwnerName(process.pid, boot + ':' + identity), Date.now(), Buffer.from(label).toString('base64url')].join('.')
  if (previous?.generation) releaseDirectoryLock(file, previous.generation)
  else if (previous) {
    // unlink cannot remove another contender's newly published directory.
    try { fs.unlinkSync(file) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
  }
  if (!prepareDirectoryLockClaim(file, generation).publish()) return false
  return {release: () => releaseDirectoryLock(file, generation)}
}
