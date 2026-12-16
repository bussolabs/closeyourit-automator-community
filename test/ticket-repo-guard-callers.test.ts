import * as fs from 'node:fs'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {AutomatorError, ErrorCodes} from '../src/errors/error-codes'
import {defaultCheckpointGit} from '../src/lib/checkpoint'
import {refreshReadOnlyCheckout} from '../src/lib/checkout-refresh'
import {defaultDeliveryProbe} from '../src/lib/deliver'
import {type EmulatorIo} from '../src/lib/emulator-test'
import {defaultPublishRepo} from '../src/lib/publish'
import {defaultRecoveryGit} from '../src/lib/recovery'
import {defaultRemoteGateProbe} from '../src/lib/remote-quality-gate'
import {defaultTesterIo} from '../src/lib/tester'
import {loadQualityGateAtRef} from '../src/lib/ticket-cycle'
import {
  changedFilesSinceBase,
  conflictsWithBase,
  defaultTicketDeliveryGit,
  observedHeadSha,
  uncommittedFiles,
} from '../src/lib/ticket-delivery'
import {defaultWorkspaceGit, prepareWorkspace} from '../src/lib/workspace'
import {
  createManagedFixture,
  firedMarkers,
  fixtureGit,
  plantHostileRepository,
  type ManagedFixture,
} from './helpers/hostile-repo'

// CYAU-323 — the host's own reads on a real ticket folder (managed layout under AUTOMATOR_DATA_DIR), before and after
// a session changed where git reads its rules. Every planted program only creates a marker in the fixture.
describe('host git reads on a ticket folder go through the guard', () => {
  let fixture: ManagedFixture

  beforeEach(() => {
    fixture = createManagedFixture()
    vi.stubEnv('AUTOMATOR_DATA_DIR', fixture.dataDir)
    vi.stubEnv('AUTOMATOR_STATE_DIR', path.join(fixture.root, 'state'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(fixture.root, {recursive: true, force: true})
  })

  const pushToMain = (file: string, content: string): string => {
    const seed = path.join(fixture.root, 'seed')
    fs.writeFileSync(path.join(seed, file), content)
    fixtureGit(seed, ['add', '.'])
    fixtureGit(seed, ['commit', '-qm', file])
    fixtureGit(seed, ['push', '-q', fixture.origin, 'HEAD:main'])
    return fixtureGit(seed, ['rev-parse', 'HEAD'])
  }

  it('checkpoint, work snapshot and conflict reads see the real folder and start no planted program', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)

    const checkpoint = defaultCheckpointGit()
    expect(checkpoint.currentBranch(fixture.worktree)).toBe(fixture.branch)
    expect(checkpoint.headCommit(fixture.worktree)).toBe(head)
    expect(checkpoint.isDirty(fixture.worktree)).toBe(true)

    expect(observedHeadSha(fixture.worktree)).toBe(head)
    expect(uncommittedFiles(fixture.worktree)).toEqual([' M README.md', '?? .gitattributes'])
    expect(changedFilesSinceBase(fixture.worktree, 'origin/HEAD')).toEqual(['feature.txt'])
    expect(conflictsWithBase(fixture.worktree, 'origin/HEAD')).toBe(false)

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the recovery fetch still reaches origin and says whether the commit was pushed, with no planted program', () => {
    const pushed = pushToMain('next.txt', 'next\n')
    const local = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)

    const recovery = defaultRecoveryGit({credentialHelper: () => null})
    expect(recovery.remoteContains(fixture.worktree, pushed)).toBe(true)
    expect(recovery.remoteContains(fixture.worktree, local)).toBe(false)
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('fresh checkpoint and recovery probes reject a symlink substitution without accepting the replacement checkout', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    fs.renameSync(fixture.worktree, `${fixture.worktree}.saved`)
    fs.symlinkSync(path.join(fixture.root, 'seed'), fixture.worktree)

    // Construct new probes as after a restart: no in-memory layout cache may legitimize the replacement.
    const checkpoint = defaultCheckpointGit()
    expect(checkpoint.currentBranch(fixture.worktree)).toBeNull()
    expect(checkpoint.headCommit(fixture.worktree)).toBeNull()
    expect(checkpoint.isDirty(fixture.worktree)).toBeNull()
    expect(defaultRecoveryGit({credentialHelper: () => null}).remoteContains(fixture.worktree, head)).toBeNull()
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('resuming the same attempt reuses it, aligns it and starts no planted program', () => {
    plantHostileRepository(fixture)
    const git = defaultWorkspaceGit(undefined, undefined, () => null)

    const prepared = prepareWorkspace({fullName: 'acme/widget', projectKey: 'ACME', ticket: 'ACME-1', url: fixture.origin, worktree: fixture.worktree}, git)
    expect(prepared).toMatchObject({repoPath: fixture.repoPath, worktreePath: fixture.worktree, repoAction: 'reuse', worktreeAction: 'reuse'})
    expect(git.currentBranch(fixture.worktree)).toBe(fixture.branch)
    expect(git.defaultRemoteBranch(fixture.repoPath)).toBe('origin/main')
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('a fresh attempt leaves the previous worktree detached and starts no planted program', () => {
    plantHostileRepository(fixture)
    const git = defaultWorkspaceGit(undefined, undefined, () => null)

    const prepared = prepareWorkspace({fullName: 'acme/widget', projectKey: 'ACME', ticket: 'ACME-1', url: fixture.origin}, git)
    expect(prepared).toMatchObject({repoPath: fixture.repoPath, worktreePath: fixture.worktree + '-1', repoAction: 'reuse', worktreeAction: 'add'})
    expect(git.currentBranch(fixture.worktree)).toBeNull()
    expect(git.currentBranch(prepared.worktreePath)).toBe(fixture.branch)
    expect(git.defaultRemoteBranch(fixture.repoPath)).toBe('origin/main')
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the Tester reads, diffs and restores the real folder and starts no planted program', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)
    const io = defaultTesterIo({} as EmulatorIo)

    expect(io.headCommit(fixture.worktree)).toBe(head)
    expect(io.changedFiles(fixture.worktree)).toEqual(['README.md', '.gitattributes'])
    const context = io.context(fixture.worktree)
    expect(context).toContain('Base branch: origin/main')
    expect(context).toContain('+work')
    io.restore(fixture.worktree)
    expect(io.changedFiles(fixture.worktree)).toEqual([])
    expect(fs.readFileSync(path.join(fixture.worktree, 'README.md'), 'utf8')).toBe('base\n')

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the gate of the base ref, the local HEAD and the published files are read from the real folder', async () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)

    expect(loadQualityGateAtRef(fixture.worktree, 'origin/main')).toBeNull()
    expect(await defaultRemoteGateProbe().localHead(fixture.worktree)).toBe(head)
    const publish = defaultPublishRepo()
    expect(publish.headCommit(fixture.worktree)).toBe(head)
    expect(publish.read({cwd: fixture.worktree, file: 'feature.txt', commit: head})).toBe('work\n')

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the delivery push reaches origin with the ticket branch and starts no planted program', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)

    defaultDeliveryProbe({project: 'ACME', credentialHelper: () => null}).push({cwd: fixture.worktree, branch: fixture.branch, remote: 'origin'})
    expect(fixtureGit(fixture.origin, ['rev-parse', `refs/heads/${fixture.branch}`])).toBe(head)

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the read-only checkout moves forward to origin and starts no planted program', () => {
    const pushed = pushToMain('next.txt', 'next\n')
    plantHostileRepository(fixture)

    expect(refreshReadOnlyCheckout(fixture.repoPath).outcome).toBe('fast-forwarded')
    expect(fixtureGit(fixture.repoPath, ['rev-parse', 'HEAD'])).toBe(pushed)

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('the delivery commits the approved tree in a real ticket folder, and refuses one with planted filters', () => {
    const base = fixtureGit(fixture.worktree, ['rev-parse', 'origin/main'])
    fs.writeFileSync(path.join(fixture.worktree, 'delivered.txt'), 'delivered\n')
    fixtureGit(fixture.worktree, ['add', '.'])
    const snapshotTree = fixtureGit(fixture.worktree, ['write-tree'])
    fixtureGit(fixture.worktree, ['reset', '-q'])

    const commit = defaultTicketDeliveryGit().commitApproved({
      cwd: fixture.worktree, branch: fixture.branch, baseCommit: base, snapshotTree, message: 'ACME-1: delivery',
    })
    expect(fixtureGit(fixture.worktree, ['rev-parse', `${commit}^{tree}`])).toBe(snapshotTree)

    plantHostileRepository(fixture)
    let refused: unknown
    try {
      defaultTicketDeliveryGit().commitApproved({
        cwd: fixture.worktree, branch: fixture.branch, baseCommit: base, snapshotTree, message: 'again',
      })
    } catch (error) {
      refused = error
    }
    // Refused for the planted filters, read through the host's layout — not for any other reason.
    expect(refused).toBeInstanceOf(AutomatorError)
    expect((refused as AutomatorError).code).toBe(ErrorCodes.Deliver.invalidInput)
    expect((refused as AutomatorError).message).toBe('Git clean filter locale non consentito in delivery')
    expect(firedMarkers(fixture)).toEqual([])
  })
})
