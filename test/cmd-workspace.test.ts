import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {spawnSync} from 'node:child_process'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import Workspace from '../src/commands/workspace'
import {saveSecrets} from '../src/lib/config'
import {runCaptured, runExpectingExit} from './helpers/command'

let configDir: string
let dataDir: string
let stateDir: string
let origin: string
const savedEnv = {...process.env}

interface RemoteTarget {
  key: string
  repo: string | null
}

// Envelope as sent by /api/v1/agent_host/workspace_manifest: the repositories that belong to THIS host.
// A project without a GitHub repo does not appear in the manifest — the server excludes it upstream (CYAU-87).
function stubManifest(targets: RemoteTarget[]): void {
  const manifest = {
    version: 1,
    digest: 'd1',
    workspace_root_hint: 'Lavoro/Github/Personale',
    repositories: targets
      .filter((t) => Boolean(t.repo))
      .map((t) => ({project_key: t.key, path: String(t.repo).split('/').pop(), repo: t.repo, default_branch: 'main'})),
  }
  vi.stubGlobal('fetch', vi.fn(async () => ({ok: true, json: async () => ({data: manifest})}) as unknown as Response))
}

function stubFetchFailed(): void {
  vi.stubGlobal('fetch', vi.fn(async () => ({ok: false, json: async () => ({})}) as unknown as Response))
}

function git(args: string[]): void {
  const res = spawnSync('git', args, {encoding: 'utf8'})
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} → ${res.stderr}`)
}

function branchOf(dir: string): string {
  return spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {encoding: 'utf8'}).stdout.trim()
}

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-cfg-'))
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-data-'))
  // CYAU-281 — the attempt number registry lives in the state directory: never the operator's.
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-state-'))
  origin = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-origin-'))
  process.env.AUTOMATOR_CONFIG_DIR = configDir
  process.env.AUTOMATOR_DATA_DIR = dataDir
  process.env.AUTOMATOR_STATE_DIR = stateDir
  // Local origin with one commit: offline clone source (passed via --url).
  git(['-C', origin, 'init', '-q', '-b', 'main'])
  fs.writeFileSync(path.join(origin, 'README.md'), '# widget\n')
  git(['-C', origin, 'add', '.'])
  git(['-C', origin, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', 'init'])
})

afterEach(() => {
  process.env = {...savedEnv}
  vi.unstubAllGlobals()
  fs.rmSync(configDir, {recursive: true, force: true})
  fs.rmSync(dataDir, {recursive: true, force: true})
  fs.rmSync(stateDir, {recursive: true, force: true})
  fs.rmSync(origin, {recursive: true, force: true})
})

// Every case here REALLY runs git (clone + worktree + fetch, some twice): in isolation it stays under 2.5s,
// but in the full suite it runs together with about ten files and nearly hits the 5s default. A wider timeout
// hides nothing — these tests verify git's behaviour, not its speed.
describe('workspace command', {timeout: 30_000}, () => {
  it('sync not configured → exit 2', async () => {
    saveSecrets({})
    await runExpectingExit(Workspace, ['CYAU', 'CYAU-11'], 2)
  })

  it('pre-registration → exit 2 without contacting the server', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}})
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await runExpectingExit(Workspace, ['CYAU', 'CYAU-11'], 2)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('failed agents fetch → exit 1', async () => {
    saveSecrets({sync: {}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubFetchFailed()
    await runExpectingExit(Workspace, ['CYAU', 'CYAU-11'], 1)
  })

  it('project without a GitHub repository → exit 1 (nothing to clone)', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: null}])
    const {stderr} = await runExpectingExit(Workspace, ['CYAU', 'CYAU-11'], 1)
    expect(stderr).toContain('C404-WORKSPACE-005')
  })

  it('missing checkout → clones the managed repo and creates the ticket isolated worktree', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    const {result, stdout} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin])

    const repoPath = path.join(dataDir, 'repositories', 'acme', 'widget')
    const wtPath = path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1')
    expect((result as {repoAction: string}).repoAction).toBe('clone')
    expect((result as {worktreeAction: string}).worktreeAction).toBe('add')
    expect((result as {worktreePath: string}).worktreePath).toBe(wtPath)
    expect(fs.existsSync(path.join(repoPath, '.git'))).toBe(true)
    expect(fs.existsSync(path.join(wtPath, 'README.md'))).toBe(true)
    expect(branchOf(wtPath)).toBe('ticket/CYAU-11')
    expect(stdout).toContain('worktree add')
  })

  // CYAU-281 — a rerun is a new attempt: a new folder, while the previous one keeps its work untouched.
  it('rerun: a new attempt folder from the ticket branch, the previous folder keeps its work', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin])
    const firstPath = path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1')
    fs.writeFileSync(path.join(firstPath, 'wip.txt'), 'work in progress\n')

    const {result} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin])

    expect((result as {repoAction: string}).repoAction).toBe('reuse')
    expect((result as {worktreeAction: string}).worktreeAction).toBe('add')
    expect((result as {worktreePath: string}).worktreePath).toBe(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-2'))
    expect(branchOf(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-2'))).toBe('ticket/CYAU-11')
    expect(fs.readFileSync(path.join(firstPath, 'wip.txt'), 'utf8')).toBe('work in progress\n')
    expect(branchOf(firstPath)).toBe('HEAD')
  })

  it('--dry-run names the next attempt folder without reserving it or touching the existing ones', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])
    await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin])
    const firstPath = path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1')
    fs.writeFileSync(path.join(firstPath, 'wip.txt'), 'preserva\n')

    const {result} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin, '--dry-run'])

    expect((result as {worktreePath: string}).worktreePath).toBe(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-2'))
    expect((result as {worktreeAction: string}).worktreeAction).toBe('add')
    expect(fs.existsSync(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-2'))).toBe(false)
    expect(branchOf(firstPath)).toBe('ticket/CYAU-11')
    expect(fs.readFileSync(path.join(firstPath, 'wip.txt'), 'utf8')).toBe('preserva\n')
    // Nothing reserved: the real run that follows still gets number 2.
    const {result: real} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin])
    expect((real as {worktreePath: string}).worktreePath).toBe(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-2'))
  })

  it('an unreadable attempt registry stops the command with its reason', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])
    fs.mkdirSync(path.join(stateDir, 'worktree-attempts'), {recursive: true})
    fs.writeFileSync(path.join(stateDir, 'worktree-attempts', 'CYAU__CYAU-11.json'), 'invalid json')

    const {stderr} = await runExpectingExit(Workspace, ['CYAU', 'CYAU-11', '--url', origin], 1)

    expect(stderr).toContain('C409-WORKSPACE-008')
    expect(fs.existsSync(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1'))).toBe(false)
  })

  it('--dry-run shows the plan without cloning or creating the worktree', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    const {result, stdout} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin, '--dry-run'])

    expect((result as {dryRun: boolean}).dryRun).toBe(true)
    expect((result as {repoAction: string}).repoAction).toBe('clone')
    expect(fs.existsSync(path.join(dataDir, 'repositories'))).toBe(false)
    expect(fs.existsSync(path.join(dataDir, 'worktrees'))).toBe(false)
    expect(stdout).toContain('(dry-run)')
  })

  it('--branch customizes the worktree branch', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    const {result} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin, '--branch', 'ticket/custom'])

    expect((result as {branch: string}).branch).toBe('ticket/custom')
    expect(branchOf(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1'))).toBe('ticket/custom')
  })

  it('--json does not print the human-readable lines (prepares and returns the result)', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    const {result, stdout} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin, '--json'])

    expect((result as {repoAction: string}).repoAction).toBe('clone')
    expect(stdout).not.toContain('repository clone:')
    expect(fs.existsSync(path.join(dataDir, 'worktrees', 'CYAU', 'CYAU-11-1'))).toBe(true)
  })

  it('--dry-run --json returns the plan without human-readable lines or writes', async () => {
    saveSecrets({sync: {orgToken: 'cyi_a_x'}, host: {id: 'h1', token: 'cyi_ah_host'}})
    stubManifest([{key: 'CYAU', repo: 'acme/widget'}])

    const {result, stdout} = await runCaptured(Workspace, ['CYAU', 'CYAU-11', '--url', origin, '--dry-run', '--json'])

    expect((result as {dryRun: boolean; repoAction: string}).dryRun).toBe(true)
    expect((result as {repoAction: string}).repoAction).toBe('clone')
    expect(stdout).not.toContain('(dry-run) repository')
    expect(fs.existsSync(path.join(dataDir, 'repositories'))).toBe(false)
  })
})
