import * as fs from 'node:fs'
import * as path from 'node:path'
import {randomUUID} from 'node:crypto'
import {acquire} from './lock'
import {worktreeAttemptsDir} from './paths'
import {AutomatorError, ErrorCodes} from '../errors/error-codes'

// Worktree attempt numbers PER TICKET (CYAU-281). Every attempt on a ticket works in a folder of its own,
// `<ticket>-<n>`, and the folder of the previous attempt stays as it was. The number only grows: here lives the
// highest one already given out, so it never comes back even after its folder is deleted by hand.
//
// One file per ticket under `worktree-attempts/<project>__<code>.json`, the same pattern as `ticket-attempts/`.
// Like that counter, the record is touched only by whoever holds the ticket's lease, and the write is atomic.
//
// FAIL-CLOSED: an unreadable record does NOT become "no attempt yet" — the attempt stops with the reason, because
// restarting from 1 is exactly what this record exists to prevent.

export interface WorktreeAttemptRecord {
  project: string
  ticket: string
  /** Highest attempt number already given to a folder of this ticket. */
  last: number
  updated_at: string
}

function safeSegment(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_-]/g, '_')
}

/** Path of a ticket's record: `<dir>/<project>__<code>.json`. Empty identity → error (never a shared file). */
export function worktreeAttemptsPath(project: string, ticket: string, dir: string = worktreeAttemptsDir()): string {
  const safeProject = safeSegment(project)
  const safeTicket = safeSegment(ticket)
  if (safeProject === '' || safeTicket === '') {
    throw new Error(`Ticket identity cannot be used as a file name: "${project}"/"${ticket}"`)
  }
  return path.join(dir, `${safeProject}__${safeTicket}.json`)
}

function unreadable(ticket: string): AutomatorError {
  return new AutomatorError(
    ErrorCodes.Workspace.attemptsUnreadable,
    `Attempt ledger for ticket ${ticket} is unreadable. Refusing to reuse an attempt number`,
    1,
  )
}

/** The highest number already used for the ticket: 0 when none yet. Unreadable or foreign record → throws. */
export function lastWorktreeAttempt(project: string, ticket: string, dir: string = worktreeAttemptsDir()): number {
  let raw: string
  try {
    raw = fs.readFileSync(worktreeAttemptsPath(project, ticket, dir), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw unreadable(ticket)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw unreadable(ticket)
  }
  const value = parsed as Partial<WorktreeAttemptRecord> | null
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
    value.project !== project || typeof value.ticket !== 'string' || value.ticket.toLowerCase() !== ticket.toLowerCase() ||
    typeof value.last !== 'number' || !Number.isSafeInteger(value.last) || value.last < 0) {
    throw unreadable(ticket)
  }
  return value.last
}

/** The number the next attempt would get, without reserving it: past the record and past every folder already there. */
export function peekWorktreeAttempt(
  project: string,
  ticket: string,
  taken: (attempt: number) => boolean,
  dir: string = worktreeAttemptsDir(),
): number {
  let attempt = lastWorktreeAttempt(project, ticket, dir) + 1
  while (taken(attempt)) attempt += 1
  return attempt
}

/**
 * Reserves the next attempt number and records it BEFORE its folder is created: an attempt that crashes halfway
 * still burns its number, so the next one never lands in what it left behind. `taken` says whether a folder with
 * that number already exists on disk — such a number is skipped, never reused.
 */
export function allocateWorktreeAttempt(
  project: string,
  ticket: string,
  taken: (attempt: number) => boolean,
  dir: string = worktreeAttemptsDir(),
  now: Date = new Date(),
): number {
  const file = worktreeAttemptsPath(project, ticket, dir)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  // Manual workspace commands can overlap the daemon despite the ticket lease.
  const lock = acquire(file + '.lock', ticket)
  if (!lock) throw new AutomatorError(ErrorCodes.Workspace.busy, 'Another caller is reserving a worktree', 1)
  try {
    const attempt = peekWorktreeAttempt(project, ticket, taken, dir)
    if (!Number.isSafeInteger(attempt)) throw unreadable(ticket)
    return saveAttempt(project, ticket, attempt, file, now)
  } finally {
    lock.release()
  }
}

function saveAttempt(project: string, ticket: string, attempt: number, file: string, now: Date): number {
  const record: WorktreeAttemptRecord = {project, ticket, last: attempt, updated_at: now.toISOString()}
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {mode: 0o600})
    fs.renameSync(temporary, file)
  } catch (error) {
    try { fs.rmSync(temporary, {force: true}) } catch { /* the orphan temp is not the record: it stays ignorable */ }
    throw error
  }
  return attempt
}
