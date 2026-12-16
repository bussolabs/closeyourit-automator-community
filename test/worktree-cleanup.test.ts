import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {spawnSync} from 'node:child_process'
import {afterAll, afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {markBusy} from '../src/lib/busy-marker'
import {runDaemon} from '../src/lib/daemon'
import {type SpawnFn} from '../src/lib/executor'
import {saveLease} from '../src/lib/lease'
import {readLock} from '../src/lib/lock'
import {type TicketDetail} from '../src/lib/ticket-coordinator'
import {type TicketReadOutcome} from '../src/lib/ticket-preflight'
import {
  cleanupMode, CLEANUP_TICKETS_PER_ROUND, defaultWorktreeCleanupIo, listTicketWorktrees, makeWorktreeCleanupPass,
  runCleanupRound, ticketTestDatabases, type WorktreeCleanupIo,
} from '../src/lib/worktree-cleanup'

// Real path: the guard refuses folders reached through a symlink (macOS /var -> /private/var).
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'automator-cleanup-')))
let counter = 0
afterAll(() => fs.rmSync(root, {recursive: true, force: true}))

function fresh(): string {
  const dir = path.join(root, `c-${counter++}`)
  fs.mkdirSync(dir, {recursive: true})
  return dir
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

/** A managed checkout with a remote, and the worktrees folder next to it. */
function repository(): {repo: string; base: string} {
  const dir = fresh()
  const remote = path.join(dir, 'remote.git')
  const repo = path.join(dir, 'repo')
  git(dir, 'init', '--bare', remote)
  git(dir, 'clone', remote, repo)
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-m', 'init')
  git(repo, 'push', 'origin', 'HEAD:main')
  return {repo, base: path.join(dir, 'worktrees')}
}

/** A ticket worktree, its branch pushed unless `pushed: false`. */
function ticketWorktree(repo: string, base: string, ticket: string, pushed = true, attempt?: number, newBranch = true): string {
  const dir = path.join(base, ticket.split('-')[0], attempt === undefined ? ticket : `${ticket}-${attempt}`)
  git(repo, 'worktree', 'add', ...(newBranch ? ['-b', `ticket/${ticket}`, dir] : [dir, `ticket/${ticket}`]))
  fs.writeFileSync(path.join(dir, 'work.txt'), `${ticket}-${attempt ?? 0}`)
  git(dir, 'add', 'work.txt')
  git(dir, 'commit', '-m', ticket)
  if (pushed) git(dir, 'push', 'origin', `ticket/${ticket}`)
  // Unsaved work: it goes away with the folder, the branch keeps what was delivered.
  fs.writeFileSync(path.join(dir, 'scratch.txt'), 'unsaved')
  return dir
}

function ticket(code: string, statusCategory: string): TicketDetail {
  return {code, statusCategory, statusCode: statusCategory, status: statusCategory} as unknown as TicketDetail
}

function fakeIo(overrides: Partial<WorktreeCleanupIo> & {statuses?: Record<string, string>; names?: string[]} = {}): WorktreeCleanupIo & {
  dropped: string[]
  removed: string[]
} {
  const statuses = overrides.statuses ?? {}
  let names = [...(overrides.names ?? [])]
  const dropped: string[] = []
  const removed: string[] = []
  return {
    dropped,
    removed,
    async readTicket(_project, code): Promise<TicketReadOutcome> {
      const status = statuses[code]
      return status ? {ticket: ticket(code, status)} : {failure: {status: 1, detail: 'server non raggiungibile', retryable: true}}
    },
    leaseHeld: () => false,
    busy: () => false,
    pushed: () => true,
    removeWorktree(dir) {
      removed.push(dir)
      fs.rmSync(dir, {recursive: true, force: true})
      return true
    },
    async databases() {
      return names
    },
    async dropDatabase(name) {
      dropped.push(name)
      names = names.filter((existing) => existing !== name)
      return true
    },
    ...overrides,
  }
}

function folders(base: string, ...tickets: string[]): string[] {
  return tickets.map((code) => {
    const dir = path.join(base, code.split('-')[0], code)
    fs.mkdirSync(dir, {recursive: true})
    return dir
  })
}

const DATABASES = [
  'postgres',
  'app_development',
  'app_test',
  'app_test_cyau_35',
  'app_queue_test_cyau_35',
  'app_test_cyau_350',
  'app_test_cyau_35-0',
  'app_test_cyau_36',
  'app_development_cyau_35',
  '_test_cyau_35',
]

describe('ticketTestDatabases (CYAU-365)', () => {
  it('keeps base, development and other tickets\' databases; takes only the exact suffix after "test"', () => {
    expect(ticketTestDatabases('CYAU-35', DATABASES)).toEqual(['app_test_cyau_35', 'app_queue_test_cyau_35'])
    expect(ticketTestDatabases('CYAU-350', DATABASES)).toEqual(['app_test_cyau_350'])
    expect(ticketTestDatabases('CYAU-1', DATABASES)).toEqual([])
  })
})

describe('cleanupMode', () => {
  it('reads off and dry-run, anything else is on', () => {
    expect(cleanupMode({AUTOMATOR_CLEANUP: 'OFF'})).toBe('off')
    expect(cleanupMode({AUTOMATOR_CLEANUP: ' dry-run '})).toBe('dry-run')
    expect(cleanupMode({AUTOMATOR_CLEANUP: 'boh'})).toBe('on')
    expect(cleanupMode({})).toBe('on')
  })
})

describe('listTicketWorktrees', () => {
  it('lists project/ticket folders sorted and ignores anything else', () => {
    const base = fresh()
    folders(base, 'CYRA-2', 'CYAU-36', 'CYAU-35')
    fs.mkdirSync(path.join(base, 'CYAU', 'stray'))
    fs.writeFileSync(path.join(base, 'CYAU', 'CYAU-99'), 'a file, not a folder')
    expect(listTicketWorktrees(base).map((w) => w.ticket)).toEqual(['CYAU-35', 'CYAU-36', 'CYRA-2'])
    expect(listTicketWorktrees(path.join(base, 'missing'))).toEqual([])
  })

  it('CYAU-281: reads the ticket of every attempt folder, `<ticket>-<n>`, next to the old `<ticket>` one', () => {
    const base = fresh()
    folders(base, 'CYAU-35', 'CYAU-35-1', 'CYAU-35-12', 'CYAU-350-1', 'CYAU-35-0', 'CYAU-35-x', 'CYAU-35-1-2')
    expect(listTicketWorktrees(base).map((w) => [path.basename(w.path), w.ticket])).toEqual([
      ['CYAU-35', 'CYAU-35'],
      ['CYAU-35-1', 'CYAU-35'],
      ['CYAU-35-12', 'CYAU-35'],
      ['CYAU-350-1', 'CYAU-350'],
    ])
  })
})

describe('runCleanupRound (CYAU-365)', () => {
  it('AC-1: removes the worktrees of a resolved and a closed ticket and prunes them from Git\'s list', async () => {
    const {repo, base} = repository()
    const resolved = ticketWorktree(repo, base, 'CYAU-35')
    const closed = ticketWorktree(repo, base, 'CYAU-36')
    const open = ticketWorktree(repo, base, 'CYAU-37')
    const real = defaultWorktreeCleanupIo()
    const io = fakeIo({
      statuses: {'CYAU-35': 'resolved', 'CYAU-36': 'closed', 'CYAU-37': 'in_progress'},
      busy: real.busy, pushed: real.pushed, removeWorktree: real.removeWorktree,
    })
    const logs: string[] = []
    const round = await runCleanupRound({io, base, log: (m) => logs.push(m)})

    expect(round.removed).toEqual([resolved, closed])
    expect(fs.existsSync(resolved)).toBe(false)
    expect(fs.existsSync(closed)).toBe(false)
    expect(fs.existsSync(open)).toBe(true)
    const listed = git(repo, 'worktree', 'list', '--porcelain')
    expect(listed).not.toContain('CYAU-35')
    expect(listed).not.toContain('CYAU-36')
    expect(listed).toContain('CYAU-37')
    // The branch stays: a reopened ticket gets its folder back from the preparation.
    expect(git(repo, 'branch', '--list', 'ticket/CYAU-35')).toContain('ticket/CYAU-35')
    expect(logs).toContain(`pulizia: cartella di CYAU-35 tolta (${resolved})`)
  })

  it('CYAU-281: removes every attempt folder of a concluded ticket and keeps the open one with a similar number', async () => {
    const {repo, base} = repository()
    const first = ticketWorktree(repo, base, 'CYAU-35', true, 1)
    git(first, 'checkout', '--detach', '--quiet')
    const second = ticketWorktree(repo, base, 'CYAU-35', true, 2, false)
    const open = ticketWorktree(repo, base, 'CYAU-350', true, 1)
    const real = defaultWorktreeCleanupIo()
    const io = fakeIo({
      statuses: {'CYAU-35': 'resolved', 'CYAU-350': 'in_progress'}, names: DATABASES,
      busy: real.busy, pushed: real.pushed, removeWorktree: real.removeWorktree,
    })
    const round = await runCleanupRound({io, base, log: () => undefined})

    expect(round.removed).toEqual([first, second])
    expect(io.dropped).toEqual(['app_test_cyau_35', 'app_queue_test_cyau_35'])
    expect(fs.existsSync(open)).toBe(true)
    const listed = git(repo, 'worktree', 'list', '--porcelain')
    expect(listed).not.toContain(`${path.sep}CYAU-35-`)
    expect(listed).toContain('CYAU-350-1')
  })

  it('keeps a concluded worktree whose commits are not on any remote', async () => {
    const {repo, base} = repository()
    const local = ticketWorktree(repo, base, 'CYAU-40', false)
    const real = defaultWorktreeCleanupIo()
    const io = fakeIo({statuses: {'CYAU-40': 'resolved'}, pushed: real.pushed, removeWorktree: real.removeWorktree})
    const logs: string[] = []
    const round = await runCleanupRound({io, base, log: (m) => logs.push(m)})
    expect(round.removed).toEqual([])
    expect(fs.existsSync(local)).toBe(true)
    expect(logs.some((line) => line.includes('commit non pubblicati'))).toBe(true)
  })

  it('AC-2: drops only the concluded ticket\'s test databases', async () => {
    const base = fresh()
    folders(base, 'CYAU-35', 'CYAU-36')
    const io = fakeIo({statuses: {'CYAU-35': 'done', 'CYAU-36': 'in_progress'}, names: DATABASES})
    const round = await runCleanupRound({io, base, log: () => undefined})
    expect(io.dropped).toEqual(['app_test_cyau_35', 'app_queue_test_cyau_35'])
    expect(round.droppedDatabases).toEqual(io.dropped)
  })

  it('AC-3: touches nothing while a lease is held or the folder is in use', async () => {
    const base = fresh()
    const [leased, busy] = folders(base, 'CYAU-35', 'CYAU-36')
    const io = fakeIo({
      statuses: {'CYAU-35': 'resolved', 'CYAU-36': 'resolved'},
      names: DATABASES,
      leaseHeld: (code) => code === 'CYAU-35',
      busy: (dir) => dir === busy,
    })
    const round = await runCleanupRound({io, base, log: () => undefined})
    expect(round.removed).toEqual([])
    expect(io.dropped).toEqual([])
    expect(fs.existsSync(leased)).toBe(true)
    expect(fs.existsSync(busy)).toBe(true)
  })

  it('AC-3: a lease taken while the status was read still stops the removal', async () => {
    const base = fresh()
    const [dir] = folders(base, 'CYAU-35')
    let checks = 0
    const io = fakeIo({statuses: {'CYAU-35': 'resolved'}, names: DATABASES, leaseHeld: () => checks++ > 0})
    const logs: string[] = []
    await runCleanupRound({io, base, log: (m) => logs.push(m)})
    expect(fs.existsSync(dir)).toBe(true)
    expect(io.dropped).toEqual([])
    expect(logs).toContain('pulizia: CYAU-35 concluso ma presa attiva sul ticket, salto')
  })

  it('AC-3: the real busy marker of a live process keeps the folder', async () => {
    const {repo, base} = repository()
    const dir = ticketWorktree(repo, base, 'CYAU-35')
    expect(markBusy(dir, {label: 'quality-gate', ticket: 'CYAU-35'})).not.toBeNull()
    const real = defaultWorktreeCleanupIo()
    const io = fakeIo({statuses: {'CYAU-35': 'resolved'}, busy: real.busy, removeWorktree: real.removeWorktree})
    const round = await runCleanupRound({io, base, log: () => undefined})
    expect(round.removed).toEqual([])
    expect(fs.existsSync(dir)).toBe(true)
  })

  it('AC-4: an unreadable status keeps folder and databases, and logs the retry', async () => {
    const base = fresh()
    const [dir] = folders(base, 'CYAU-35')
    const io = fakeIo({statuses: {}, names: DATABASES})
    const logs: string[] = []
    const round = await runCleanupRound({io, base, log: (m) => logs.push(m)})
    expect(round.removed).toEqual([])
    expect(io.dropped).toEqual([])
    expect(fs.existsSync(dir)).toBe(true)
    expect(logs).toContain('pulizia: stato di CYAU-35 non leggibile, riprovo al giro dopo (server non raggiungibile)')
  })

  it('AC-5: ticket 35 concluded and 350 open: only 35\'s folder and databases go', async () => {
    const base = fresh()
    const [t35, t350] = folders(base, 'CYAU-35', 'CYAU-350')
    const io = fakeIo({statuses: {'CYAU-35': 'resolved', 'CYAU-350': 'in_progress'}, names: DATABASES})
    await runCleanupRound({io, base, log: () => undefined})
    expect(fs.existsSync(t35)).toBe(false)
    expect(fs.existsSync(t350)).toBe(true)
    expect(io.dropped).toEqual(['app_test_cyau_35', 'app_queue_test_cyau_35'])
    expect(io.dropped).not.toContain('app_test_cyau_350')
  })

  it('dry-run only logs what it would remove', async () => {
    const base = fresh()
    const [dir] = folders(base, 'CYAU-35')
    const io = fakeIo({statuses: {'CYAU-35': 'resolved'}, names: DATABASES})
    const logs: string[] = []
    await runCleanupRound({io, base, mode: 'dry-run', log: (m) => logs.push(m)})
    expect(fs.existsSync(dir)).toBe(true)
    expect(io.dropped).toEqual([])
    expect(logs).toContain(`pulizia (prova): toglierei ${dir} e i database app_test_cyau_35, app_queue_test_cyau_35`)
  })

  it('off does nothing at all', async () => {
    const base = fresh()
    folders(base, 'CYAU-35')
    const readTicket = vi.fn()
    const round = await runCleanupRound({io: fakeIo({readTicket}), base, mode: 'off', log: () => undefined})
    expect(readTicket).not.toHaveBeenCalled()
    expect(round.removed).toEqual([])
  })

  it('an unreadable database list or a failed drop keeps the folder for the next round', async () => {
    const base = fresh()
    const [a, b] = folders(base, 'CYAU-35', 'CYAU-36')
    const unreadable = fakeIo({statuses: {'CYAU-35': 'resolved'}, databases: async () => null})
    await runCleanupRound({io: unreadable, base, log: () => undefined})
    expect(fs.existsSync(a)).toBe(true)

    const failing = fakeIo({statuses: {'CYAU-36': 'resolved'}, names: ['app_test_cyau_36'], dropDatabase: async () => false})
    const logs: string[] = []
    await runCleanupRound({io: failing, base, log: (m) => logs.push(m)})
    expect(fs.existsSync(b)).toBe(true)
    expect(logs).toContain('pulizia: database app_test_cyau_36 di CYAU-36 non cancellato, la cartella resta per il giro dopo')
  })

  it('a failed removal or an error is logged and the round goes on', async () => {
    const base = fresh()
    const [a, b] = folders(base, 'CYAU-35', 'CYAU-36')
    const logs: string[] = []
    const io = fakeIo({
      statuses: {'CYAU-35': 'resolved', 'CYAU-36': 'resolved'},
      removeWorktree: (dir) => {
        if (dir === a) throw new Error('disco pieno')
        return false
      },
    })
    await runCleanupRound({io, base, log: (m) => logs.push(m)})
    expect(logs).toContain('pulizia: errore su CYAU-35 (continuo): disco pieno')
    expect(logs).toContain(`pulizia: cartella di CYAU-36 non tolta (${b}), riprovo al giro dopo`)
  })

  it('checks at most 20 tickets per round and resumes after the last one', async () => {
    const base = fresh()
    const codes = Array.from({length: 25}, (_, i) => `CYAU-${String(i + 100)}`)
    folders(base, ...codes)
    const io = fakeIo()
    const readTicket = vi.spyOn(io, 'readTicket')
    const pass = makeWorktreeCleanupPass({io, base, mode: 'on', log: () => undefined})
    await pass?.(new AbortController().signal)
    expect(readTicket).toHaveBeenCalledTimes(CLEANUP_TICKETS_PER_ROUND)
    readTicket.mockClear()
    await pass?.(new AbortController().signal)
    // The 5 left over first, then it wraps around.
    expect(readTicket.mock.calls.slice(0, 6).map((call) => call[1])).toEqual([
      'CYAU-120', 'CYAU-121', 'CYAU-122', 'CYAU-123', 'CYAU-124', 'CYAU-100',
    ])
  })

  it('an aborted signal stops the round', async () => {
    const base = fresh()
    folders(base, 'CYAU-35')
    const controller = new AbortController()
    controller.abort()
    const io = fakeIo()
    const readTicket = vi.spyOn(io, 'readTicket')
    await runCleanupRound({io, base, log: () => undefined, signal: controller.signal})
    expect(readTicket).not.toHaveBeenCalled()
  })

  it('the pass does not exist when the mode is off', () => {
    expect(makeWorktreeCleanupPass({mode: 'off', log: () => undefined})).toBeUndefined()
  })
})

describe('defaultWorktreeCleanupIo', () => {
  const previous = process.env.AUTOMATOR_STATE_DIR
  beforeEach(() => {
    process.env.AUTOMATOR_STATE_DIR = fresh()
  })
  afterEach(() => {
    if (previous === undefined) delete process.env.AUTOMATOR_STATE_DIR
    else process.env.AUTOMATOR_STATE_DIR = previous
  })

  it('sees this machine\'s lease on a ticket, and an unsafe name counts as held', () => {
    const io = defaultWorktreeCleanupIo()
    expect(io.leaseHeld('CYAU-35')).toBe(false)
    saveLease({
      ticket: 'CYAU-35', host_id: 'h', run_id: 'r', agent: 'a', ttl_seconds: 60, expires_at: null,
      acquired_at: '2026-12-03T10:00:00.000Z', updated_at: '2026-12-03T10:00:00.000Z',
    })
    expect(io.leaseHeld('CYAU-35')).toBe(true)
    expect(io.leaseHeld('../x')).toBe(true)
  })

  it('never removes a folder that is not a linked worktree', () => {
    const {repo} = repository()
    const io = defaultWorktreeCleanupIo()
    expect(io.removeWorktree(repo)).toBe(false)
    expect(io.removeWorktree(fresh())).toBe(false)
    expect(fs.existsSync(repo)).toBe(true)
    expect(io.pushed(fresh())).toBe(false)
  })

  it('does not drop anything before the local database was found', async () => {
    expect(await defaultWorktreeCleanupIo().dropDatabase('app_test_cyau_35')).toBe(false)
  })
})

const noopSpawn: SpawnFn = () => ({
  stdout: {on: () => undefined},
  stderr: {on: () => undefined},
  on: (ev, cb) => {
    if (ev === 'close') queueMicrotask(() => (cb as (c: number | null, s: null) => void)(0, null))
  },
  kill: () => true,
})

describe('runDaemon — cleanup pass (CYAU-365)', () => {
  function scenario() {
    const base = fresh()
    const playbookFile = path.join(base, 'playbook.yml')
    fs.writeFileSync(playbookFile, 'version: 1\nactions:\n  a:\n    schedule: "every 1m"\n    type: shell\n    run: "echo x"\n')
    return {
      playbookFile, stateFile: path.join(base, 'state.json'), logDir: path.join(base, 'logs'), lockFile: path.join(base, 'tick.lock'),
      spawn: noopSpawn, sleep: async () => undefined, registerSignals: false, maxIterations: 1,
      now: () => new Date('2026-12-03T10:00:00.000Z'),
    }
  }

  it('runs after the council, holding the cycle lock', async () => {
    const s = scenario()
    const calls: string[] = []
    const heldBy: (string | undefined)[] = []
    await runDaemon({
      ...s, label: 'automator',
      council: async () => {
        calls.push('council')
      },
      cleanup: async () => {
        calls.push('cleanup')
        heldBy.push(readLock(s.lockFile)?.label)
      },
    })
    expect(calls).toEqual(['council', 'cleanup'])
    expect(heldBy).toEqual(['automator-cleanup'])
    expect(fs.existsSync(s.lockFile)).toBe(false)
  })

  it('AC-3: skipped while the machine is busy, and while an update waits', async () => {
    const s = scenario()
    fs.writeFileSync(s.lockFile, JSON.stringify({pid: 999_999, startedAt: '2026-12-03T09:59:00.000Z', label: 'automator'}))
    const cleanup = vi.fn(async () => undefined)
    const logs: string[] = []
    await runDaemon({...s, cleanup, isAlive: () => true, log: (m) => logs.push(m)})
    expect(cleanup).not.toHaveBeenCalled()
    expect(logs).toContain('cleanup: machine busy, skipped this round')

    const free = scenario()
    await runDaemon({...free, cleanup, updatePending: () => true})
    expect(cleanup).not.toHaveBeenCalled()
  })

  it('an error in the cleanup never stops the round', async () => {
    const s = scenario()
    const logs: string[] = []
    let iterations = 0
    await runDaemon({
      ...s,
      cleanup: async () => {
        throw new Error('boom')
      },
      log: (m) => logs.push(m),
      onIteration: () => (iterations += 1),
    })
    expect(logs).toContain('cleanup: error (continuing): boom')
    expect(iterations).toBe(1)
  })
})
