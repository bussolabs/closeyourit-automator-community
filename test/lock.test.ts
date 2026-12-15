import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterAll, describe, expect, it} from 'vitest'
import {acquire, defaultIsAlive, readLock} from '../src/lib/lock'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-lock-'))
let counter = 0
const tmp = (): string => path.join(dir, `lock-${counter++}.lock`)

afterAll(() => fs.rmSync(dir, {recursive: true, force: true}))

describe('acquire / release', () => {
  it('acquires a free lock and writes the pidfile', () => {
    const file = tmp()
    expect(acquire(file, 'test')).toBeTruthy()
    expect(readLock(file)?.pid).toBe(process.pid)
  })

  it('fails if the lock is held by a live process', () => {
    const file = tmp()
    acquire(file, 'test')
    expect(acquire(file, 'test', () => true)).toBe(false)
  })

  it('steals a stale lock (dead pid)', () => {
    const file = tmp()
    fs.writeFileSync(file, JSON.stringify({pid: 999_999, startedAt: 'x', label: 'old'}))
    expect(acquire(file, 'test', () => false)).toBeTruthy()
    expect(readLock(file)?.pid).toBe(process.pid)
  })

  it('recovers a reused PID and ignores late releases from a previous generation', () => {
    const file = tmp()
    const first = acquire(file, 'old', () => true, () => 'start:1')
    if (!first) throw new Error('Missing initial hold')
    const second = acquire(file, 'new', () => true, () => 'start:2')
    if (!second) throw new Error('Stale PID prevented recovery')
    first.release()
    first.release()
    expect(readLock(file)?.label).toBe('new')
    second.release()
    second.release()
    expect(fs.existsSync(file)).toBe(false)
  })

  it('never replaces an unverifiable live owner or malformed legacy data', () => {
    const file = tmp()
    fs.writeFileSync(file, '{')
    expect(() => acquire(file, 'test')).toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{')
    const busy = tmp()
    acquire(busy, 'other')
    expect(() => acquire(busy, 'test', () => true, () => null)).toThrow()
    expect(readLock(busy)?.label).toBe('other')
  })

  it('rejects unknown owner formats instead of reclaiming them as stale', () => {
    const file = tmp()
    fs.mkdirSync(file)
    fs.mkdirSync(path.join(file, '1~eA~invalid.1.YQ'))
    expect(() => acquire(file, 'update', () => false)).toThrow()
    expect(fs.readdirSync(file)).toEqual(['1~eA~invalid.1.YQ'])
  })

  it('identifies different boots even when the PID and kernel start tick coincide', () => {
    const file = tmp()
    const first = acquire(file, 'old', () => true, () => 'linux:44', 'previous-boot')
    expect(first).toBeTruthy()
    expect(acquire(file, 'new', () => true, () => 'linux:44', 'current-boot')).toBeTruthy()
    expect(readLock(file)?.label).toBe('new')
  })

  it('allows only one publisher even when both observed a stale owner', () => {
    const file = tmp()
    acquire(file, 'stale')
    const losing = acquire(file, 'late', () => {
      expect(acquire(file, 'winner', () => false)).toBeTruthy()
      return false
    })
    expect(losing).toBe(false)
    expect(readLock(file)?.label).toBe('winner')
  })
})

describe('readLock', () => {
  it('corrupted file → null', () => {
    const file = tmp()
    fs.writeFileSync(file, 'non json')
    expect(readLock(file)).toBeNull()
  })

  it('without a numeric pid field → null', () => {
    const file = tmp()
    fs.writeFileSync(file, JSON.stringify({label: 'x'}))
    expect(readLock(file)).toBeNull()
  })
})

describe('defaultIsAlive', () => {
  it('the current process is alive', () => {
    expect(defaultIsAlive(process.pid)).toBe(true)
  })

  it('a non-existent pid is dead', () => {
    expect(defaultIsAlive(2_147_483_646)).toBe(false)
  })
})
