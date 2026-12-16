import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {
  allocateWorktreeAttempt,
  lastWorktreeAttempt,
  peekWorktreeAttempt,
  worktreeAttemptsPath,
} from '../src/lib/worktree-attempts'
import {ErrorCodes} from '../src/errors/error-codes'

// CYAU-281 — the attempt numbers of a ticket's folders only grow, and an unreadable record stops the work.
let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-wt-attempts-'))
})

afterEach(() => {
  fs.rmSync(dir, {recursive: true, force: true})
})

const none = (): boolean => false
const write = (content: string): void => {
  fs.writeFileSync(worktreeAttemptsPath('CYAU', 'CYAU-11', dir), content)
}

describe('worktree attempt registry', () => {
  it('one file per ticket, with an identity safe as a file name', () => {
    expect(worktreeAttemptsPath('CYAU', 'CYAU-11', dir)).toBe(path.join(dir, 'CYAU__CYAU-11.json'))
    expect(worktreeAttemptsPath('CY/AU', '../x', dir)).toBe(path.join(dir, 'CY_AU_____x.json'))
    expect(() => worktreeAttemptsPath(' ', 'CYAU-11', dir)).toThrow(/identity/)
  })

  it('does not hand out the same attempt to overlapping callers', () => {
    const overlap = (): boolean => {
      expect(() => allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir))
        .toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.busy}))
      return false
    }

    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', overlap, dir)).toBe(1)
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toBe(2)
  })

  it('no record yet → 0, and the first attempt is 1', () => {
    expect(lastWorktreeAttempt('CYAU', 'CYAU-11', dir)).toBe(0)
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toBe(1)
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toBe(2)
    expect(lastWorktreeAttempt('CYAU', 'CYAU-11', dir)).toBe(2)
  })

  it('numbers whose folder is on disk are skipped, and the record jumps past them', () => {
    const taken = (attempt: number): boolean => attempt <= 3
    expect(peekWorktreeAttempt('CYAU', 'CYAU-11', taken, dir)).toBe(4)
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', taken, dir, new Date('2026-11-05T10:00:00.000Z'))).toBe(4)
    expect(JSON.parse(fs.readFileSync(worktreeAttemptsPath('CYAU', 'CYAU-11', dir), 'utf8'))).toEqual({
      project: 'CYAU', ticket: 'CYAU-11', last: 4, updated_at: '2026-11-05T10:00:00.000Z',
    })
  })

  it('peeking reserves nothing', () => {
    expect(peekWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toBe(1)
    expect(peekWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('tickets do not share numbers', () => {
    allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)
    allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-12', none, dir)).toBe(1)
  })

  it.each([
    ['not JSON', '{rovinato'],
    ['not an object', '[1]'],
    ['null', 'null'],
    ['another project', JSON.stringify({project: 'CYRA', ticket: 'CYAU-11', last: 3, updated_at: 'x'})],
    ['another ticket', JSON.stringify({project: 'CYAU', ticket: 'CYAU-12', last: 3, updated_at: 'x'})],
    ['a negative number', JSON.stringify({project: 'CYAU', ticket: 'CYAU-11', last: -1, updated_at: 'x'})],
    ['a fraction', JSON.stringify({project: 'CYAU', ticket: 'CYAU-11', last: 1.5, updated_at: 'x'})],
    ['a string number', JSON.stringify({project: 'CYAU', ticket: 'CYAU-11', last: '3', updated_at: 'x'})],
  ])('a record that is %s stops the attempt instead of restarting from 1', (_name, content) => {
    write(content)
    expect(() => allocateWorktreeAttempt('CYAU', 'CYAU-11', none, dir)).toThrowError(expect.objectContaining({
      code: ErrorCodes.Workspace.attemptsUnreadable,
    }))
    // Nothing rewritten: the damaged record stays for whoever looks into it.
    expect(fs.readFileSync(worktreeAttemptsPath('CYAU', 'CYAU-11', dir), 'utf8')).toBe(content)
  })

  it('a record that cannot be read at all stops the attempt too', () => {
    fs.mkdirSync(worktreeAttemptsPath('CYAU', 'CYAU-11', dir))
    expect(() => lastWorktreeAttempt('CYAU', 'CYAU-11', dir)).toThrowError(expect.objectContaining({
      code: ErrorCodes.Workspace.attemptsUnreadable,
    }))
  })

  it('the ticket code is compared without regard to case', () => {
    write(JSON.stringify({project: 'CYAU', ticket: 'cyau-11', last: 7, updated_at: 'x'}))
    expect(lastWorktreeAttempt('CYAU', 'CYAU-11', dir)).toBe(7)
  })

  it('creates the registry directory when it is missing', () => {
    expect(allocateWorktreeAttempt('CYAU', 'CYAU-11', none, path.join(dir, 'nested', 'registry'))).toBe(1)
  })

  // Root ignores directory permissions: the failed write cannot be staged that way.
  it.skipIf(process.getuid?.() === 0)('a failed write throws and leaves no temporary file behind', () => {
    const locked = path.join(dir, 'locked')
    fs.mkdirSync(locked, {mode: 0o500})
    try {
      expect(() => allocateWorktreeAttempt('CYAU', 'CYAU-11', none, locked)).toThrow()
      expect(fs.readdirSync(locked)).toEqual([])
    } finally {
      fs.chmodSync(locked, 0o700)
    }
  })
})
