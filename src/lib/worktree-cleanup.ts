import {spawnSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {readBusyMarker} from './busy-marker'
import {readLease} from './lease'
import {worktreesDir} from './paths'
import {redactSecrets} from './secret-redaction'
import {resolveGitLayout, runGuardedGit} from './ticket-repo-guard'
import {testSlotFor} from './ticket-cycle'
import {type LocalDatabase, probeLocalDatabase, testerDatabaseEnvironment} from './tester'
import {defaultTicketCliProbe, ticketSettledReason, type TicketReadOutcome} from './ticket-preflight'
import {isSafeSegment} from './workspace'

/**
 * Cleanup of concluded tickets (CYAU-365).
 *
 * The preparation never deletes anything (`prepareWorkspace`), so the working folder of every ticket ever worked
 * stayed on disk, with its test databases. The daemon now removes them itself, one pass per round after supporter and
 * council, holding the cycle lock: no ticket round runs meanwhile, so nothing in use can disappear.
 *
 * A folder is removed only when ALL of these hold, checked in this order:
 * - no local lease on the ticket and no live busy marker on the folder;
 * - the server says the ticket is concluded (`ticketSettledReason`, the same check that stops concluded tickets); an
 *   unreadable status counts as open and the folder is retried at the next round;
 * - every commit of the folder's HEAD is on a remote ref (pushed or merged): local-only commits are never lost;
 * - its test databases were listed and dropped. A failed list or drop keeps the folder, so the next round retries.
 * The ticket branch stays: a reopened ticket gets its folder back from the preparation, as today.
 *
 * Only the databases whose name ends EXACTLY with `_test` plus the ticket's slot (`testSlotFor`) are dropped: base
 * and development databases carry no slot, and ticket 350's slot does not end with ticket 35's. The databases of
 * parallel test workers (`…_test_cyau_35-0`) do not match and stay: whether to include them is an open decision.
 *
 * `AUTOMATOR_CLEANUP=dry-run` only logs what would be removed; `AUTOMATOR_CLEANUP=off` turns the pass off.
 */

/** Tickets checked per round: each one costs a status read on the server; the rest waits for the next rounds. */
export const CLEANUP_TICKETS_PER_ROUND = 20

const GIT_TIMEOUT_MS = 30_000
const DATABASE_TIMEOUT_MS = 30_000

export type CleanupMode = 'on' | 'dry-run' | 'off'

/** The cleanup mode from `AUTOMATOR_CLEANUP` (`off`, `dry-run`); anything else is the default, `on`. */
export function cleanupMode(env: NodeJS.ProcessEnv = process.env): CleanupMode {
  const value = env.AUTOMATOR_CLEANUP?.trim().toLowerCase()
  if (value === 'off' || value === 'dry-run') return value
  return 'on'
}

export interface TicketWorktree {
  project: string
  ticket: string
  path: string
}

function directories(dir: string): string[] {
  try {
    return fs.readdirSync(dir, {withFileTypes: true}).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

/**
 * The ticket folders on disk, sorted: `worktrees/<project>/<ticket>-<attempt>` (CYAU-281) and the single
 * `worktrees/<project>/<ticket>` of the older releases. Anything not shaped like that is ignored.
 */
export function listTicketWorktrees(base: string = worktreesDir()): TicketWorktree[] {
  const found: TicketWorktree[] = []
  for (const project of directories(base).sort()) {
    if (!isSafeSegment(project)) continue
    for (const ticket of directories(path.join(base, project)).sort()) {
      if (!isSafeSegment(ticket) || !ticket.startsWith(`${project}-`)) continue
      const number = /^(\d+)(?:-[1-9]\d*)?$/u.exec(ticket.slice(project.length + 1))
      if (!number) continue
      found.push({project, ticket: `${project}-${number[1]}`, path: path.join(base, project, ticket)})
    }
  }
  return found
}

/**
 * The test databases of ONE ticket among `names`: the name ends exactly with `_test` plus the ticket's slot, with a
 * plain identifier before it. Nothing else matches — base (`app_test`) and development (`app_development`) databases,
 * another ticket's (`app_test_cyau_350` for ticket 35), parallel workers (`app_test_cyau_35-0`).
 */
export function ticketTestDatabases(ticket: string, names: readonly string[]): string[] {
  const suffix = `_test${testSlotFor(ticket)}`
  // The slot only carries `[a-z0-9_]`: no regex escaping needed.
  const pattern = new RegExp(`^[A-Za-z0-9_]*[A-Za-z0-9]${suffix}$`, 'u')
  return names.filter((name) => pattern.test(name))
}

export interface WorktreeCleanupIo {
  readTicket(project: string, code: string, cwd: string): Promise<TicketReadOutcome>
  /** true when this machine holds a lease on the ticket (an unreadable lease counts as held). */
  leaseHeld(ticket: string): boolean
  /** true when a live process declared the folder in use. */
  busy(dir: string): boolean
  /** true when every commit of the folder's HEAD is on a remote ref; false when unknown. */
  pushed(dir: string): boolean
  /** Removes the folder (with its unsaved files) and prunes the repository's worktree list; true when it is gone. */
  removeWorktree(dir: string): boolean
  /** The local database names, [] without a local server, null when the list could not be read. */
  databases(): Promise<string[] | null>
  dropDatabase(name: string): Promise<boolean>
}

export interface CleanupRoundInput {
  io: WorktreeCleanupIo
  base?: string
  mode?: CleanupMode
  limit?: number
  /** Key (`<project>/<ticket>`) of the last folder checked in the previous round: this round starts after it. */
  after?: string
  log: (message: string) => void
  signal?: AbortSignal
}

export interface CleanupRoundResult {
  removed: string[]
  droppedDatabases: string[]
  /** Key of the last folder checked: the next round starts after it. */
  last?: string
}

function keyOf(worktree: TicketWorktree): string {
  return `${worktree.project}/${worktree.ticket}`
}

/** At most `limit` folders, starting after `after` and wrapping around, so every folder gets its turn. */
function roundSlice(all: TicketWorktree[], after: string | undefined, limit: number): TicketWorktree[] {
  const start = after === undefined ? 0 : all.findIndex((worktree) => keyOf(worktree) > after)
  const rotated = start <= 0 ? all : [...all.slice(start), ...all.slice(0, start)]
  return rotated.slice(0, limit)
}

function errorText(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error))
}

/** One cleanup round. Never throws: every failure is logged and leaves the folder for a later round. */
export async function runCleanupRound(input: CleanupRoundInput): Promise<CleanupRoundResult> {
  const {io, log} = input
  const mode = input.mode ?? 'on'
  const result: CleanupRoundResult = {removed: [], droppedDatabases: []}
  if (mode === 'off') return result
  const slice = roundSlice(listTicketWorktrees(input.base), input.after, input.limit ?? CLEANUP_TICKETS_PER_ROUND)
  let databases: string[] | null | undefined
  for (const worktree of slice) {
    if (input.signal?.aborted) break
    result.last = keyOf(worktree)
    const {project, ticket, path: dir} = worktree
    try {
      const inUse = (): string | null => {
        if (io.leaseHeld(ticket)) return 'presa attiva sul ticket'
        if (io.busy(dir)) return 'cartella in uso'
        return null
      }
      if (inUse()) continue
      const read = await io.readTicket(project, ticket, dir)
      if (!('ticket' in read)) {
        log(`pulizia: stato di ${ticket} non leggibile, riprovo al giro dopo (${read.failure.detail})`)
        continue
      }
      if (ticketSettledReason(read.ticket) === null) continue
      // The status read takes time: check again right before touching anything.
      const busy = inUse()
      if (busy) {
        log(`pulizia: ${ticket} concluso ma ${busy}, salto`)
        continue
      }
      if (!io.pushed(dir)) {
        log(`pulizia: ${ticket} concluso ma ha commit non pubblicati (o non verificabili): la cartella resta`)
        continue
      }
      databases ??= await io.databases()
      if (databases === null) {
        log(`pulizia: elenco dei database non leggibile, ${ticket} resta per il giro dopo`)
        continue
      }
      const owned = ticketTestDatabases(ticket, databases)
      if (mode === 'dry-run') {
        log(`pulizia (prova): toglierei ${dir}${owned.length > 0 ? ` e i database ${owned.join(', ')}` : ''}`)
        continue
      }
      let dropped = true
      for (const name of owned) {
        if (await io.dropDatabase(name)) {
          result.droppedDatabases.push(name)
          databases = databases.filter((existing) => existing !== name)
          log(`pulizia: database ${name} di ${ticket} cancellato`)
        } else {
          dropped = false
          log(`pulizia: database ${name} di ${ticket} non cancellato, la cartella resta per il giro dopo`)
        }
      }
      if (!dropped) continue
      if (io.removeWorktree(dir)) {
        result.removed.push(dir)
        log(`pulizia: cartella di ${ticket} tolta (${dir})`)
      } else {
        log(`pulizia: cartella di ${ticket} non tolta (${dir}), riprovo al giro dopo`)
      }
    } catch (error) {
      log(`pulizia: errore su ${ticket} (continuo): ${errorText(error)}`)
    }
  }
  return result
}

/** Git on a ticket folder or a managed checkout goes through the host's guard (CYAU-323), never a plain spawn. */
function git(workTree: string, args: string[]): {ok: boolean; stdout: string} {
  const result = runGuardedGit(args, workTree, {timeoutMs: GIT_TIMEOUT_MS})
  return {ok: result.status === 0, stdout: result.stdout}
}

/** The checkout a linked worktree belongs to, as the host resolves it; null when it is not a linked worktree. */
function owningRepository(dir: string): string | null {
  const layout = resolveGitLayout(dir)
  // A checkout's own folder (gitDir = commonDir) is never a ticket worktree.
  if (layout === null || layout.gitDir === layout.commonDir || path.basename(layout.commonDir) !== '.git') return null
  return path.dirname(layout.commonDir)
}

export function defaultWorktreeCleanupIo(): WorktreeCleanupIo {
  const cli = defaultTicketCliProbe()
  let database: LocalDatabase | undefined
  const psqlEnv = (): NodeJS.ProcessEnv => testerDatabaseEnvironment(process.env, database)
  return {
    readTicket: cli.readTicket,
    leaseHeld(ticket) {
      try {
        return readLease(ticket) !== null
      } catch {
        return true
      }
    },
    busy: (dir) => readBusyMarker(dir) !== null,
    pushed(dir) {
      const unpushed = git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])
      return unpushed.ok && unpushed.stdout.trim() === '0'
    },
    removeWorktree(dir) {
      const repo = owningRepository(dir)
      if (repo === null) return false
      git(repo, ['worktree', 'remove', '--force', dir])
      git(repo, ['worktree', 'prune'])
      return !fs.existsSync(dir)
    },
    async databases() {
      database = await probeLocalDatabase()
      if (!database.available) return []
      const listed = spawnSync('psql', ['-X', '-A', '-t', '-d', 'postgres', '-c', 'SELECT datname FROM pg_database WHERE NOT datistemplate'], {
        encoding: 'utf8', timeout: DATABASE_TIMEOUT_MS, env: psqlEnv(), stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (listed.status !== 0 || listed.error) return null
      return listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
    },
    async dropDatabase(name) {
      if (!database?.available) return false
      const dropped = spawnSync('dropdb', ['--if-exists', name], {
        encoding: 'utf8', timeout: DATABASE_TIMEOUT_MS, env: psqlEnv(), stdio: ['ignore', 'pipe', 'pipe'],
      })
      return dropped.status === 0 && !dropped.error
    },
  }
}

export interface WorktreeCleanupPassOptions {
  io?: WorktreeCleanupIo
  base?: string
  mode?: CleanupMode
  log: (message: string) => void
}

/** The daemon's cleanup pass; it remembers where the previous round stopped. `undefined` when the mode is `off`. */
export function makeWorktreeCleanupPass(opts: WorktreeCleanupPassOptions): ((signal: AbortSignal) => Promise<void>) | undefined {
  const mode = opts.mode ?? cleanupMode()
  if (mode === 'off') return undefined
  let io = opts.io
  let after: string | undefined
  return async (signal) => {
    const used = io ??= defaultWorktreeCleanupIo()
    const round = await runCleanupRound({io: used, base: opts.base, mode, after, log: opts.log, signal})
    after = round.last
  }
}
