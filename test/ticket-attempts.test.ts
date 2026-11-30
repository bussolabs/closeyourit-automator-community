import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {
  addTicketAttemptCost,
  confirmStagingSendBack,
  DEFAULT_MAX_TICKET_ATTEMPTS,
  evaluateTicketAttempts,
  listTicketAttempts,
  markStagingSendBack,
  maxTicketAttempts,
  ownedByThisUser,
  readTicketAttempts,
  recordTicketAttempt,
  resetTicketAttempts,
  restartedByPerson,
  scanTicketAttempts,
  setAsideCorruptTicketAttempts,
  settleQuotaPause,
  STAGING_SEND_BACK_CLOCK_MARGIN_MS,
  STAGING_SEND_BACK_UNCONFIRMED_MS,
  syncDirectoryStrict,
  ticketAttemptsPath,
  type TicketAttemptsWriteIo,
  writeTicketAttemptsFile,
} from '../src/lib/ticket-attempts'

// CYAU-155: the per-ticket counter is the only memory surviving between one tick and the next. Without it, a
// ticket that always fails the same way restarts forever (31 attempts, 5 dollars, real case).

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attempts-'))
  dirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, {recursive: true, force: true})
})

const at = (iso: string) => new Date(iso)

describe('ticketAttemptsPath', () => {
  it('one file per ticket, with project and code sanitized in the name', () => {
    const file = ticketAttemptsPath('CYAU', 'CYAU-155', '/state/ticket-attempts')
    expect(file).toBe('/state/ticket-attempts/CYAU__CYAU-155.json')
  })

  it('a hostile code does not escape the store directory', () => {
    const file = ticketAttemptsPath('CYAU', '../../etc/passwd', '/state/ticket-attempts')
    expect(path.dirname(file)).toBe('/state/ticket-attempts')
    expect(file).not.toContain('..')
  })

  it('empty project or code → error, never a file shared between different tickets', () => {
    expect(() => ticketAttemptsPath('', 'CYAU-155', '/state')).toThrow()
    expect(() => ticketAttemptsPath('CYAU', '   ', '/state')).toThrow()
  })
})

describe('recordTicketAttempt', () => {
  it('first attempt: creates the record with the counters at one', () => {
    const dir = tempDir()
    const record = recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)

    expect(record).toMatchObject({
      project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot',
      attempts: 1, total_attempts: 1, cost: 0, total_cost: 0,
      first_at: '2026-08-15T10:00:00.000Z', updated_at: '2026-08-15T10:00:00.000Z',
    })
    expect(readTicketAttempts('CYAU', 'CYAU-155', dir)).toEqual({record, corrupt: false})
  })

  it('same phase: the attempts accumulate between one tick and the next', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    const second = recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T11:00:00Z')}, dir)

    expect(second.attempts).toBe(2)
    expect(second.total_attempts).toBe(2)
    expect(second.first_at).toBe('2026-08-15T10:00:00.000Z')
    expect(second.updated_at).toBe('2026-08-15T11:00:00.000Z')
  })

  it('advanced phase: the consecutive count restarts, the ticket total does not', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'triage', now: at('2026-08-15T10:00:00Z')}, dir)
    addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 1.5, now: at('2026-08-15T10:30:00Z')}, dir)
    const advanced = recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'planner', now: at('2026-08-15T11:00:00Z')}, dir)

    expect(advanced).toMatchObject({phase: 'planner', attempts: 1, total_attempts: 2, cost: 0, total_cost: 1.5})
  })

  it('tickets of different projects do not share the counter', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    const other = recordTicketAttempt({project: 'CYRA', ticket: 'CYRA-298', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)

    expect(other.attempts).toBe(1)
    expect(readTicketAttempts('CYAU', 'CYAU-155', dir).record?.attempts).toBe(1)
  })

  it('unreadable record: throws instead of restarting from zero (never lose the count)', () => {
    const dir = tempDir()
    fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-155', dir), '{ non json')

    expect(() => recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot'}, dir)).toThrow()
  })
})

describe('addTicketAttemptCost', () => {
  it('accumulates the real session spend on the phase and on the ticket', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 0.25, now: at('2026-08-15T10:10:00Z')}, dir)
    const updated = addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 0.75, now: at('2026-08-15T10:20:00Z')}, dir)

    expect(updated).toMatchObject({cost: 1, total_cost: 1, updated_at: '2026-08-15T10:20:00.000Z'})
  })

  it('no recorded attempt or unrepresentable cost: no made-up write', () => {
    const dir = tempDir()
    expect(addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 1}, dir)).toBeNull()

    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot'}, dir)
    expect(addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: -1}, dir)).toBeNull()
    expect(addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: Number.NaN}, dir)).toBeNull()
    expect(readTicketAttempts('CYAU', 'CYAU-155', dir).record?.total_cost).toBe(0)
  })
})

describe('readTicketAttempts', () => {
  it('missing file: no record, no corruption (first round of the ticket)', () => {
    expect(readTicketAttempts('CYAU', 'CYAU-155', tempDir())).toEqual({record: null, corrupt: false})
  })

  it('unreadable or malformed file: corrupt, never a count inferred as zero', () => {
    const dir = tempDir()
    fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-155', dir), '{"project":"CYAU","attempts":"molti"}')

    expect(readTicketAttempts('CYAU', 'CYAU-155', dir)).toEqual({record: null, corrupt: true})
  })

  it('record of another ticket in the same file: corrupt (identity not attestable)', () => {
    const dir = tempDir()
    fs.mkdirSync(dir, {recursive: true})
    fs.writeFileSync(
      ticketAttemptsPath('CYAU', 'CYAU-155', dir),
      JSON.stringify({project: 'CYAU', ticket: 'CYAU-999', phase: null, attempts: 1, total_attempts: 1, cost: 0, total_cost: 0, first_at: 'x', updated_at: 'x'}),
    )

    expect(readTicketAttempts('CYAU', 'CYAU-155', dir).corrupt).toBe(true)
  })
})

describe('evaluateTicketAttempts', () => {
  const record = (attempts: number, phase: string | null = 'autopilot') => ({
    project: 'CYAU', ticket: 'CYAU-155', phase, attempts,
    total_attempts: attempts, cost: 0, total_cost: 0, first_at: 'x', updated_at: 'x',
  })

  it('no record: first attempt admitted', () => {
    expect(evaluateTicketAttempts(null, 3, 'autopilot')).toEqual({outcome: 'admit', attempts: 0, limit: 3})
  })

  it('below the threshold: admitted; threshold reached: exhausted', () => {
    expect(evaluateTicketAttempts(record(2), 3, 'autopilot')).toEqual({outcome: 'admit', attempts: 2, limit: 3})
    expect(evaluateTicketAttempts(record(3), 3, 'autopilot')).toEqual({outcome: 'exhausted', attempts: 3, limit: 3})
    expect(evaluateTicketAttempts(record(31), 3, 'autopilot')).toEqual({outcome: 'exhausted', attempts: 31, limit: 3})
  })

  // The count applies to the phase in which it accumulated: if the flow advanced the ticket made real
  // progress and cannot stay blocked by the attempts of a phase that is no longer being worked on.
  it('phase different from the counted one: the ticket restarts admitted', () => {
    expect(evaluateTicketAttempts(record(31), 3, 'closer_staging')).toEqual({outcome: 'admit', attempts: 0, limit: 3})
    expect(evaluateTicketAttempts(record(31, null), 3, 'triage')).toEqual({outcome: 'admit', attempts: 0, limit: 3})
    expect(evaluateTicketAttempts(record(31, null), 3, null)).toEqual({outcome: 'exhausted', attempts: 31, limit: 3})
  })

  it('invalid threshold: falls back to the default instead of working without a limit', () => {
    expect(evaluateTicketAttempts(record(DEFAULT_MAX_TICKET_ATTEMPTS), 0, 'autopilot').outcome).toBe('exhausted')
    expect(evaluateTicketAttempts(record(DEFAULT_MAX_TICKET_ATTEMPTS), Number.NaN, 'autopilot').outcome).toBe('exhausted')
  })
})

describe('maxTicketAttempts', () => {
  it('default when the environment imposes nothing', () => {
    expect(maxTicketAttempts({})).toBe(DEFAULT_MAX_TICKET_ATTEMPTS)
  })

  it('valid configured value', () => {
    expect(maxTicketAttempts({AUTOMATOR_MAX_TICKET_ATTEMPTS: '2'})).toBe(2)
  })

  it('absurd value (zero, negative, non-numeric): default, never no limit', () => {
    expect(maxTicketAttempts({AUTOMATOR_MAX_TICKET_ATTEMPTS: '0'})).toBe(DEFAULT_MAX_TICKET_ATTEMPTS)
    expect(maxTicketAttempts({AUTOMATOR_MAX_TICKET_ATTEMPTS: '-3'})).toBe(DEFAULT_MAX_TICKET_ATTEMPTS)
    expect(maxTicketAttempts({AUTOMATOR_MAX_TICKET_ATTEMPTS: 'tanti'})).toBe(DEFAULT_MAX_TICKET_ATTEMPTS)
  })
})

describe('resetTicketAttempts e listTicketAttempts', () => {
  it('the concluded ticket resets the attempts but keeps the historical spend', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 5.02, now: at('2026-08-15T10:30:00Z')}, dir)

    const reset = resetTicketAttempts('CYAU', 'CYAU-155', dir, at('2026-08-15T11:00:00Z'))

    // Reopened, the ticket restarts clean on the threshold; what it already cost stays visible.
    expect(reset).toMatchObject({attempts: 0, cost: 0, phase: null, total_attempts: 1, total_cost: 5.02})
    expect(readTicketAttempts('CYAU', 'CYAU-155', dir).record).toMatchObject({attempts: 0, total_cost: 5.02})
  })

  it('resetting a non-existent or unreadable counter is not an error nor makes up a record', () => {
    const dir = tempDir()
    expect(resetTicketAttempts('CYAU', 'CYAU-155', dir)).toBeNull()
    expect(readTicketAttempts('CYAU', 'CYAU-155', dir).record).toBeNull()

    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-156', dir), '{ rotto')
    expect(resetTicketAttempts('CYAU', 'CYAU-156', dir)).toBeNull()
  })

  it('lists the per-ticket spend in deterministic order, skipping unreadable files', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-156', phase: 'triage', now: at('2026-08-15T10:00:00Z')}, dir)
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-155', cost: 5.02, now: at('2026-08-15T10:30:00Z')}, dir)
    fs.writeFileSync(path.join(dir, 'rotto.json'), 'non json')

    expect(listTicketAttempts(dir).map((entry) => [entry.ticket, entry.total_cost])).toEqual([
      ['CYAU-155', 5.02],
      ['CYAU-156', 0],
    ])
  })

  it('missing directory: no spend to show, no error', () => {
    expect(listTicketAttempts(path.join(tempDir(), 'mai-creata'))).toEqual([])
    expect(scanTicketAttempts(path.join(tempDir(), 'mai-creata'))).toEqual({records: [], unreadable: []})
  })

  // CYAU-324: an unreadable file must not hide the others, but must not vanish either — its ticket is stopped on it.
  it('scan: 2 readable counts and 1 unreadable, each one listed', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-156', phase: 'triage', now: at('2026-08-15T10:00:00Z')}, dir)
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-155', phase: 'autopilot', now: at('2026-08-15T10:00:00Z')}, dir)
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-324', dir), '')
    fs.writeFileSync(path.join(dir, 'rotto.json'), '{"project":"CYAU","ticket":"CYAU-9","attempts":"molti"}')
    fs.writeFileSync(`${ticketAttemptsPath('CYAU', 'CYAU-1', dir)}.corrupt-2026-11-10`, '')

    const scan = scanTicketAttempts(dir)

    expect(scan.records.map((entry) => entry.ticket)).toEqual(['CYAU-155', 'CYAU-156'])
    expect(scan.unreadable).toEqual([
      {project: null, ticket: 'rotto', file: path.join(dir, 'rotto.json')},
      {project: 'CYAU', ticket: 'CYAU-324', file: ticketAttemptsPath('CYAU', 'CYAU-324', dir)},
    ])
  })
})

// CYAU-324: ext4 with default options protects the rename that replaces a file, not the first creation: without an
// fsync the first attempt of a ticket could come back as an empty file after a power loss.
describe('writeTicketAttemptsFile', () => {
  const record = {
    project: 'CYAU', ticket: 'CYAU-324', phase: 'autopilot', attempts: 1, cost: 0,
    total_attempts: 1, total_cost: 0, first_at: 'x', updated_at: 'x',
  }

  function tracingIo(calls: string[], over: Partial<TicketAttemptsWriteIo> = {}): TicketAttemptsWriteIo {
    return {
      makeDirectory: (directory) => {
        const created = fs.mkdirSync(directory, {recursive: true})
        calls.push(`makeDirectory:${created ?? 'none'}`)
        return created
      },
      open: (file) => { calls.push('open'); return fs.openSync(file, 'wx', 0o600) },
      write: (fd, data) => { calls.push('write'); fs.writeFileSync(fd, data, 'utf8') },
      sync: (fd) => { calls.push('sync'); fs.fsyncSync(fd) },
      close: (fd) => { calls.push('close'); fs.closeSync(fd) },
      rename: (from, to) => { calls.push('rename'); fs.renameSync(from, to) },
      syncDirectory: (directory) => { calls.push(`syncDirectory:${directory}`) },
      ownsDirectory: () => false,
      ...over,
    }
  }

  /** Ownership boundary of a test: everything strictly below `root` counts as created by this machine. */
  function ownedBelow(root: string): (directory: string) => boolean {
    return (directory) => directory.startsWith(`${root}${path.sep}`)
  }

  it('first creation: content flushed before the rename, directory flushed after it', () => {
    const dir = tempDir()
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []

    writeTicketAttemptsFile(file, record, tracingIo(calls))

    expect(calls).toEqual(['makeDirectory:none', 'open', 'write', 'sync', 'close', 'rename', `syncDirectory:${dir}`])
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
  })

  it('directories created by the write are flushed in their parents before the file is published', () => {
    const root = tempDir()
    const dir = path.join(root, 'state', 'ticket-attempts')
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []

    writeTicketAttemptsFile(file, record, tracingIo(calls, {ownsDirectory: ownedBelow(root)}))

    expect(calls).toEqual([
      `makeDirectory:${path.join(root, 'state')}`,
      `syncDirectory:${path.join(root, 'state')}`,
      `syncDirectory:${root}`,
      'open', 'write', 'sync', 'close', 'rename',
      `syncDirectory:${dir}`,
    ])
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
  })

  it('only the counters directory is new: its parent is flushed before the temp is opened', () => {
    const root = tempDir()
    const dir = path.join(root, 'ticket-attempts')
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []

    writeTicketAttemptsFile(file, record, tracingIo(calls, {ownsDirectory: ownedBelow(root)}))

    expect(calls.slice(0, 3)).toEqual([`makeDirectory:${dir}`, `syncDirectory:${root}`, 'open'])
  })

  it('a failed flush never publishes the file: the old count stays, no temp left behind', () => {
    const dir = tempDir()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-324', phase: 'autopilot'}, dir)
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []
    const io = tracingIo(calls, {sync: () => { throw new Error('EIO') }})

    expect(() => writeTicketAttemptsFile(file, {...record, attempts: 2}, io)).toThrow('EIO')

    expect(calls).not.toContain('rename')
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
    expect(fs.readdirSync(dir)).toEqual(['CYAU__CYAU-324.json'])
  })

  it('directory already there: its parent is still flushed before the file is published', () => {
    const root = tempDir()
    const dir = path.join(root, 'ticket-attempts')
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-324', phase: 'autopilot'}, dir)
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []

    writeTicketAttemptsFile(file, {...record, attempts: 2}, tracingIo(calls, {ownsDirectory: ownedBelow(root)}))

    expect(calls).toEqual([
      'makeDirectory:none', `syncDirectory:${root}`,
      'open', 'write', 'sync', 'close', 'rename',
      `syncDirectory:${dir}`,
    ])
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 2})
  })

  it('retry after a failed parent flush: the directory left behind is flushed in its parent again', () => {
    const root = tempDir()
    const dir = path.join(root, 'state', 'ticket-attempts')
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const failing: string[] = []
    const failingIo = tracingIo(failing, {
      ownsDirectory: ownedBelow(root),
      syncDirectory: (directory) => {
        failing.push(`syncDirectory:${directory}`)
        if (directory === root) throw new Error('EIO')
      },
    })

    expect(() => writeTicketAttemptsFile(file, record, failingIo)).toThrow('EIO')
    expect(fs.readdirSync(dir)).toEqual([])

    const calls: string[] = []
    writeTicketAttemptsFile(file, record, tracingIo(calls, {ownsDirectory: ownedBelow(root)}))

    expect(calls).toEqual([
      'makeDirectory:none',
      `syncDirectory:${path.join(root, 'state')}`,
      `syncDirectory:${root}`,
      'open', 'write', 'sync', 'close', 'rename',
      `syncDirectory:${dir}`,
    ])
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
  })

  it('a failed flush of a just created directory stops the write before the file exists', () => {
    const root = tempDir()
    const dir = path.join(root, 'ticket-attempts')
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []
    const io = tracingIo(calls, {ownsDirectory: ownedBelow(root), syncDirectory: (directory) => {
      calls.push(`syncDirectory:${directory}`)
      throw new Error('EIO')
    }})

    expect(() => writeTicketAttemptsFile(file, record, io)).toThrow('EIO')

    expect(calls).toEqual([`makeDirectory:${dir}`, `syncDirectory:${root}`])
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('a failed flush after the rename is reported, never taken as a durable write', () => {
    const dir = tempDir()
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    const calls: string[] = []
    const io = tracingIo(calls, {syncDirectory: (directory) => {
      calls.push(`syncDirectory:${directory}`)
      throw new Error('EIO')
    }})

    expect(() => writeTicketAttemptsFile(file, record, io)).toThrow('EIO')

    expect(calls).toEqual(['makeDirectory:none', 'open', 'write', 'sync', 'close', 'rename', `syncDirectory:${dir}`])
  })

  it('the default directory flush propagates its error instead of swallowing it', () => {
    const missing = path.join(tempDir(), 'missing')

    expect(() => syncDirectoryStrict(missing)).toThrow(/ENOENT/)
    expect(() => syncDirectoryStrict(tempDir())).not.toThrow()
  })

  it('the default ownership stops at the home directory and the filesystem root', () => {
    expect(ownedByThisUser(tempDir())).toBe(true)
    expect(ownedByThisUser(os.homedir())).toBe(false)
    expect(ownedByThisUser(path.parse(os.tmpdir()).root)).toBe(false)
  })

  it('the default io flushes the parents of an existing directory too', () => {
    const root = tempDir()
    const dir = path.join(root, 'ticket-attempts')
    fs.mkdirSync(dir)

    writeTicketAttemptsFile(ticketAttemptsPath('CYAU', 'CYAU-324', dir), record)

    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
  })
})

// CYAU-324: only a person's Retry gets a ticket out of an unreadable count; the machine never resets it by itself.
describe('setAsideCorruptTicketAttempts', () => {
  function corrupt(dir: string, writtenAt: string): string {
    const file = ticketAttemptsPath('CYAU', 'CYAU-324', dir)
    fs.writeFileSync(file, '')
    const when = new Date(writtenAt)
    fs.utimesSync(file, when, when)
    return file
  }

  it('Retry after the damage: the file is set aside, not deleted, and the series restarts from one', () => {
    const dir = tempDir()
    const file = corrupt(dir, '2026-11-10T10:00:00Z')

    const quarantined = setAsideCorruptTicketAttempts('CYAU', 'CYAU-324', '2026-11-10T11:00:00Z', dir, at('2026-11-10T11:05:00Z'))

    expect(quarantined).not.toBeNull()
    expect(quarantined!.startsWith(`${file}.corrupt-2026-11-10T11-05-00-000Z-`)).toBe(true)
    expect(fs.existsSync(quarantined!)).toBe(true)
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir)).toEqual({record: null, corrupt: false})
    expect(recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-324', phase: 'autopilot'}, dir)).toMatchObject({attempts: 1, total_attempts: 1})
    // The set-aside file is not a count: it does not come back as unreadable in the activity view.
    expect(scanTicketAttempts(dir).unreadable).toEqual([])
  })

  it('no Retry, an unreadable one or one older than the damage: the file stays and the ticket stays stopped', () => {
    const dir = tempDir()
    corrupt(dir, '2026-11-10T10:00:00Z')

    for (const budgetFrom of [undefined, null, 'non una data', '2026-11-10T09:00:00Z', '2026-11-10T10:00:00Z']) {
      expect(setAsideCorruptTicketAttempts('CYAU', 'CYAU-324', budgetFrom, dir)).toBeNull()
    }
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).corrupt).toBe(true)
  })

  it('readable or missing count: nothing to set aside', () => {
    const dir = tempDir()
    expect(setAsideCorruptTicketAttempts('CYAU', 'CYAU-324', '2099-01-01T00:00:00Z', dir)).toBeNull()
    recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-324', phase: 'autopilot'}, dir)
    expect(setAsideCorruptTicketAttempts('CYAU', 'CYAU-324', '2099-01-01T00:00:00Z', dir)).toBeNull()
    expect(readTicketAttempts('CYAU', 'CYAU-324', dir).record).toMatchObject({attempts: 1})
  })
})

// CYAU-275: a quota limit is a pause, not a failed attempt — but only up to a cap of consecutive pauses (R-1).
describe('settleQuotaPause', () => {
  const claim = (dir: string) => recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-275', phase: 'autopilot', now: at('2026-11-03T10:00:00Z')}, dir)
  const settle = (dir: string, quotaHit: boolean) =>
    settleQuotaPause({project: 'CYAU', ticket: 'CYAU-275', quotaHit, maxPauses: 2, now: at('2026-11-03T11:00:00Z')}, dir)

  it('a quota pause gives the attempt back and keeps what the ticket cost in total', () => {
    const dir = tempDir()
    claim(dir)
    claim(dir)

    expect(settle(dir, true)).toBe('refunded')
    expect(readTicketAttempts('CYAU', 'CYAU-275', dir).record).toMatchObject({attempts: 1, total_attempts: 2, quota_pauses: 1})
  })

  it('past the cap of consecutive pauses the attempt stays counted', () => {
    const dir = tempDir()
    for (let round = 0; round < 2; round++) {
      claim(dir)
      expect(settle(dir, true)).toBe('refunded')
    }
    claim(dir)

    expect(settle(dir, true)).toBe('cap_reached')
    expect(readTicketAttempts('CYAU', 'CYAU-275', dir).record).toMatchObject({attempts: 1, quota_pauses: 2})
  })

  it('a session ended for another reason keeps its attempt and restarts the pause count', () => {
    const dir = tempDir()
    claim(dir)
    settle(dir, true)
    claim(dir)

    expect(settle(dir, false)).toBe('counted')
    const record = readTicketAttempts('CYAU', 'CYAU-275', dir).record
    expect(record?.attempts).toBe(1)
    expect(record?.quota_pauses).toBeUndefined()
  })

  it('the pause count survives the next claim of the same phase and restarts on a new phase', () => {
    const dir = tempDir()
    claim(dir)
    settle(dir, true)
    expect(claim(dir).quota_pauses).toBe(1)
    expect(recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-275', phase: 'closer_staging'}, dir).quota_pauses).toBeUndefined()
  })

  it('no record or an unreadable one: nothing is given back', () => {
    const dir = tempDir()
    expect(settle(dir, true)).toBe('counted')
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-275', dir), '{broken')
    expect(settle(dir, true)).toBe('counted')
  })

  it('an invalid pause count makes the record unreadable', () => {
    const dir = tempDir()
    const record = claim(dir)
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-275', dir), JSON.stringify({...record, quota_pauses: -1}))
    expect(readTicketAttempts('CYAU', 'CYAU-275', dir).corrupt).toBe(true)
  })
})

// CYAU-306 — a ticket stopped at the round limit stays stopped until a person unblocks it, then starts again with
// the full budget. Nothing in the restart logic changes: this proves the existing path covers the new block.
describe('restartedByPerson — after a round-limit block', () => {
  it('stays exhausted without a person, starts again once a person moved the budget after the last attempt', () => {
    const dir = tempDir()
    for (const minute of ['10', '11', '12']) {
      recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-306', phase: 'autopilot', now: at(`2026-11-09T10:${minute}:00.000Z`)}, dir)
    }
    const stopped = readTicketAttempts('CYAU', 'CYAU-306', dir).record
    expect(evaluateTicketAttempts(stopped, 3, 'autopilot').outcome).toBe('exhausted')
    // The server's budget dates from before our last attempt: nobody unblocked it, the ticket is not taken again.
    expect(restartedByPerson(stopped, '2026-11-09T10:00:00.000Z')).toBe(false)

    // A person unblocks it: the server's budget restarts after our last attempt.
    expect(restartedByPerson(stopped, '2026-11-09T12:00:00.000Z')).toBe(true)
    resetTicketAttempts('CYAU', 'CYAU-306', dir, at('2026-11-09T12:01:00.000Z'))
    const restarted = readTicketAttempts('CYAU', 'CYAU-306', dir).record
    expect(evaluateTicketAttempts(restarted, 3, 'autopilot')).toMatchObject({outcome: 'admit', attempts: 0})
  })
})

// CYAU-360 — the staging release is sent back to the writing phase at most once per work. The mark lives in the same
// durable record, survives the round trip through the writing phase, and only a person's Retry clears it. The
// corrections travel next to it, for the writing round only.
describe('staging send-back mark (CYAU-360)', () => {
  const T0 = '2026-11-30T09:00:00.000Z'
  const SENT = '2026-11-30T10:00:01.000Z'
  // The server moves `budget_from` while it registers the send-back (its rework clears the block): before the answer.
  const AFTER_SEND_BACK = '2026-11-30T10:00:01.500Z'
  const CONFIRMED = '2026-11-30T10:00:02.000Z'
  const RETRY = '2026-11-30T12:00:00.000Z'
  const FINDINGS = ['Manca il test del caso vuoto', 'Nome sbagliato']

  function stagingClaim(dir: string, budgetFrom: unknown = T0, now = '2026-11-30T10:00:00.000Z') {
    return recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-360', phase: 'closer_staging', budgetFrom, now: at(now)}, dir)
  }

  function writingClaim(dir: string, budgetFrom: unknown = AFTER_SEND_BACK, now = '2026-11-30T11:00:00.000Z') {
    return recordTicketAttempt({project: 'CYAU', ticket: 'CYAU-360', phase: 'autopilot', budgetFrom, now: at(now)}, dir)
  }

  it('is written durably next to the count, with the corrections, without touching the count', () => {
    const dir = tempDir()
    stagingClaim(dir)
    const marked = markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir, at('2026-11-30T10:00:01.000Z'))
    expect(marked).toMatchObject({
      phase: 'closer_staging', attempts: 1, staging_send_back: {at: '2026-11-30T10:00:01.000Z'}, staging_findings: FINDINGS,
    })
    expect(readTicketAttempts('CYAU', 'CYAU-360', dir).record).toEqual(marked)
  })

  // Mark written, delivery accepted: the server's own move (AFTER_SEND_BACK) falls between the two.
  function sendBack(dir: string) {
    markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir, at(SENT))
    return confirmStagingSendBack('CYAU', 'CYAU-360', dir, at(CONFIRMED))
  }

  it('survives the phase changes and the reset the send-back itself causes', () => {
    const dir = tempDir()
    stagingClaim(dir)
    expect(sendBack(dir).staging_send_back).toEqual({at: SENT, delivered_at: CONFIRMED})
    // Next claim: the writing phase. The send-back moved `budget_from`, which reads like a Retry to the count.
    let record = readTicketAttempts('CYAU', 'CYAU-360', dir).record
    expect(restartedByPerson(record, AFTER_SEND_BACK)).toBe(true)
    resetTicketAttempts('CYAU', 'CYAU-360', dir, at('2026-11-30T11:00:00.000Z'))
    writingClaim(dir)
    record = readTicketAttempts('CYAU', 'CYAU-360', dir).record
    expect(record).toMatchObject({phase: 'autopilot', attempts: 1, staging_send_back: {at: SENT, delivered_at: CONFIRMED}})
    // Back to staging with the same budget: the mark is still there.
    record = stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:30:00.000Z')
    expect(record.staging_send_back).toEqual({at: SENT, delivered_at: CONFIRMED})
    // Quota refunds and spend keep it too.
    settleQuotaPause({project: 'CYAU', ticket: 'CYAU-360', quotaHit: true}, dir)
    addTicketAttemptCost({project: 'CYAU', ticket: 'CYAU-360', cost: 0.5}, dir)
    expect(readTicketAttempts('CYAU', 'CYAU-360', dir).record?.staging_send_back).toBeDefined()
  })

  it('AC-7: the corrections stay through the writing rounds and go at the first claim of another phase', () => {
    const dir = tempDir()
    stagingClaim(dir)
    sendBack(dir)
    resetTicketAttempts('CYAU', 'CYAU-360', dir, at('2026-11-30T11:00:00.000Z'))
    expect(readTicketAttempts('CYAU', 'CYAU-360', dir).record?.staging_findings).toEqual(FINDINGS)
    expect(writingClaim(dir).staging_findings).toEqual(FINDINGS)
    // A second writing round (its review refused the first) still reads them.
    expect(writingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:20:00.000Z').staging_findings).toEqual(FINDINGS)
    const back = stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:30:00.000Z')
    expect(back).not.toHaveProperty('staging_findings')
    expect(back.staging_send_back).toBeDefined()
  })

  it('AC-5: a person\'s Retry clears the mark but not the corrections the writing round still needs', () => {
    const dir = tempDir()
    stagingClaim(dir)
    sendBack(dir)
    writingClaim(dir)
    const retried = writingClaim(dir, RETRY, '2026-11-30T12:01:00.000Z')
    expect(retried).not.toHaveProperty('staging_send_back')
    expect(retried.staging_findings).toEqual(FINDINGS)
  })

  it('a person\'s Retry seen at a later staging claim clears it', () => {
    const dir = tempDir()
    stagingClaim(dir)
    sendBack(dir)
    stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:00:00.000Z')
    const restarted = stagingClaim(dir, RETRY, '2026-11-30T12:01:00.000Z')
    expect(restarted).not.toHaveProperty('staging_send_back')
  })

  it('AC-5: a restart before the first claim after the send-back clears it at that claim', () => {
    const dir = tempDir()
    stagingClaim(dir)
    sendBack(dir)
    // Nobody claimed the work since the send-back: the first claim already sees the person's later budget.
    expect(writingClaim(dir, RETRY, '2026-11-30T12:01:00.000Z')).not.toHaveProperty('staging_send_back')
  })

  it('AC-2: a first claim without a readable budget_from leaves no reference that a later claim could beat', () => {
    for (const first of [undefined, null, 'not a date']) {
      const dir = tempDir()
      stagingClaim(dir)
      sendBack(dir)
      // Called directly: `writingClaim` would turn an `undefined` budget into its default.
      recordTicketAttempt({
        project: 'CYAU', ticket: 'CYAU-360', phase: 'autopilot', budgetFrom: first, now: at('2026-11-30T11:00:00.000Z'),
      }, dir)
      // The server's own send-back move, read afterwards, is still not a restart.
      expect(writingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:10:00.000Z').staging_send_back).toBeDefined()
      expect(stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:30:00.000Z').staging_send_back).toBeDefined()
    }
  })

  it('a server clock up to two minutes ahead does not read as a restart', () => {
    const dir = tempDir()
    stagingClaim(dir)
    sendBack(dir)
    const ahead = new Date(Date.parse(CONFIRMED) + STAGING_SEND_BACK_CLOCK_MARGIN_MS).toISOString()
    expect(writingClaim(dir, ahead).staging_send_back).toBeDefined()
    const past = new Date(Date.parse(CONFIRMED) + STAGING_SEND_BACK_CLOCK_MARGIN_MS + 1).toISOString()
    expect(writingClaim(dir, past, '2026-11-30T11:10:00.000Z')).not.toHaveProperty('staging_send_back')
  })

  it('an unconfirmed delivery reads the send-back time with the request margin', () => {
    const dir = tempDir()
    stagingClaim(dir)
    markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir, at(SENT))
    const within = new Date(Date.parse(SENT) + STAGING_SEND_BACK_UNCONFIRMED_MS).toISOString()
    expect(stagingClaim(dir, within, '2026-11-30T11:00:00.000Z').staging_send_back).toEqual({at: SENT})
    expect(stagingClaim(dir, RETRY, '2026-11-30T12:01:00.000Z')).not.toHaveProperty('staging_send_back')
  })

  it('an unreadable or missing budget_from never clears it', () => {
    for (const later of [undefined, null, 'not a date']) {
      const dir = tempDir()
      stagingClaim(dir)
      sendBack(dir)
      stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:00:00.000Z')
      expect(stagingClaim(dir, later, '2026-11-30T12:00:00.000Z').staging_send_back).toBeDefined()
    }
  })

  it('confirming needs a readable mark', () => {
    const dir = tempDir()
    stagingClaim(dir)
    expect(() => confirmStagingSendBack('CYAU', 'CYAU-360', dir)).toThrow()
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-360', dir), '{rotto')
    expect(() => confirmStagingSendBack('CYAU', 'CYAU-360', dir)).toThrow()
  })

  it('AC-6: a damaged mark reads as one already used, and the record stays readable', () => {
    const dir = tempDir()
    const record = stagingClaim(dir)
    for (const mark of [true, null, {}, {at: 'ieri'}, {at: SENT, delivered_at: 3}, {at: SENT, delivered_at: 'ieri'}]) {
      fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-360', dir), JSON.stringify({...record, staging_send_back: mark}))
      const read = readTicketAttempts('CYAU', 'CYAU-360', dir)
      expect(read.corrupt).toBe(false)
      expect(read.record?.staging_send_back).toBeDefined()
      expect(read.record?.staging_send_back).not.toHaveProperty('delivered_at')
      // The next claim keeps it: still used.
      expect(stagingClaim(dir, AFTER_SEND_BACK, '2026-11-30T11:00:00.000Z').staging_send_back).toBeDefined()
    }
  })

  it('damaged corrections are dropped, never the record', () => {
    const dir = tempDir()
    const record = stagingClaim(dir)
    for (const findings of [true, 'una', [1, 2], {}]) {
      fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-360', dir), JSON.stringify({...record, staging_findings: findings}))
      const read = readTicketAttempts('CYAU', 'CYAU-360', dir)
      expect(read.corrupt).toBe(false)
      expect(read.record).not.toHaveProperty('staging_findings')
    }
  })

  it('the corrections are capped like the server\'s findings, and empty lines are dropped', () => {
    const dir = tempDir()
    stagingClaim(dir)
    const many = ['', ...Array.from({length: 15}, (_, index) => `correzione ${index}`)]
    const marked = markStagingSendBack('CYAU', 'CYAU-360', many, dir, at('2026-11-30T10:00:01.000Z'))
    expect(marked.staging_findings).toHaveLength(10)
    expect(marked.staging_findings?.[0]).toBe('correzione 0')
  })

  it('a failed flush throws and publishes nothing: the old record stays', () => {
    const dir = tempDir()
    const before = stagingClaim(dir)
    const failing: TicketAttemptsWriteIo = {
      makeDirectory: (directory) => { fs.mkdirSync(directory, {recursive: true}) },
      ownsDirectory: () => false,
      open: (file) => fs.openSync(file, 'wx', 0o600),
      write: (fd, data) => fs.writeFileSync(fd, data, 'utf8'),
      sync: () => { throw new Error('EIO') },
      close: (fd) => fs.closeSync(fd),
      rename: (from, to) => fs.renameSync(from, to),
      syncDirectory: () => undefined,
    }
    expect(() => markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir, at('2026-11-30T10:00:01.000Z'), failing))
      .toThrow('EIO')
    expect(readTicketAttempts('CYAU', 'CYAU-360', dir).record).toEqual(before)
  })

  it('no readable count: nothing to mark, it throws', () => {
    const dir = tempDir()
    expect(() => markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir)).toThrow()
    fs.writeFileSync(ticketAttemptsPath('CYAU', 'CYAU-360', dir), '{rotto')
    expect(() => markStagingSendBack('CYAU', 'CYAU-360', FINDINGS, dir)).toThrow()
  })
})
