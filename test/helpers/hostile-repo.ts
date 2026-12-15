import {spawnSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// CYAU-323 — a managed repository and ticket folder laid out as the host lays them out, plus the files a hostile
// session could change to make the host's git start a program. Every planted program only creates a marker file in
// the fixture's own temporary directory: nothing else is touched.

export interface ManagedFixture {
  root: string
  dataDir: string
  repositoriesBase: string
  worktreesBase: string
  origin: string
  repoPath: string
  worktree: string
  branch: string
  markers: string
}

const plainEnv = (): NodeJS.ProcessEnv => ({...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'})

/** Plain git for building fixtures: no user or system config, test identity. Throws on failure. */
export function fixtureGit(cwd: string, args: string[]): string {
  const result = spawnSync('git', ['-c', 'user.email=t@e.st', '-c', 'user.name=Test', ...args], {cwd, encoding: 'utf8', env: plainEnv()})
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} → ${result.stderr}`)
  return result.stdout.trim()
}

/** Plain git as it ran before the guard: it finds its directories from the folder and obeys their config. */
export function unguardedGit(cwd: string, args: string[]): {status: number | null; stdout: string} {
  const result = spawnSync('git', args, {cwd, encoding: 'utf8', env: plainEnv()})
  return {status: result.status, stdout: result.stdout ?? ''}
}

/** origin (bare) with `main`, its managed clone and a ticket worktree with one commit of its own. */
export function createManagedFixture(): ManagedFixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyau-323-')))
  const dataDir = path.join(root, 'data')
  const repositoriesBase = path.join(dataDir, 'repositories')
  const worktreesBase = path.join(dataDir, 'worktrees')
  const markers = path.join(root, 'markers')
  fs.mkdirSync(markers, {recursive: true})

  const seed = path.join(root, 'seed')
  fs.mkdirSync(seed)
  fixtureGit(seed, ['init', '-q', '-b', 'main'])
  fs.writeFileSync(path.join(seed, 'README.md'), 'base\n')
  fixtureGit(seed, ['add', '.'])
  fixtureGit(seed, ['commit', '-qm', 'init'])
  const origin = path.join(root, 'origin.git')
  fixtureGit(root, ['clone', '-q', '--bare', '--', seed, origin])

  const repoPath = path.join(repositoriesBase, 'acme', 'widget')
  fs.mkdirSync(path.dirname(repoPath), {recursive: true})
  fixtureGit(root, ['clone', '-q', '--', origin, repoPath])
  const branch = 'ticket/ACME-1'
  const worktree = path.join(worktreesBase, 'ACME', 'ACME-1')
  fs.mkdirSync(path.dirname(worktree), {recursive: true})
  fixtureGit(repoPath, ['worktree', 'add', '-q', '--no-track', '-b', branch, '--', worktree, 'origin/main'])
  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'work\n')
  fixtureGit(worktree, ['add', '.'])
  fixtureGit(worktree, ['commit', '-qm', 'ticket work'])

  return {root, dataDir, repositoriesBase, worktreesBase, origin, repoPath, worktree, branch, markers}
}

/** A program that only creates `<markers>/<name>` when started. */
export function markerProgram(fixture: ManagedFixture, name: string): string {
  const bin = path.join(fixture.root, 'bin')
  fs.mkdirSync(bin, {recursive: true})
  const file = path.join(bin, name)
  fs.writeFileSync(file, `#!/bin/sh\ntouch '${path.join(fixture.markers, name)}'\nexit 0\n`, {mode: 0o755})
  return file
}

export function firedMarkers(fixture: ManagedFixture): string[] {
  return fs.readdirSync(fixture.markers).sort()
}

export function clearMarkers(fixture: ManagedFixture): void {
  for (const name of fs.readdirSync(fixture.markers)) fs.rmSync(path.join(fixture.markers, name))
}

/** Every config key that makes git start a program, each one pointing to its own marker. */
function hostileConfig(fixture: ManagedFixture, prefix: string): Array<[string, string]> {
  const mark = (name: string): string => markerProgram(fixture, `${prefix}-${name}`)
  const hooks = path.join(fixture.root, `${prefix}-hooks`)
  fs.mkdirSync(hooks, {recursive: true})
  for (const hook of ['post-checkout', 'post-merge', 'post-rewrite', 'pre-commit', 'commit-msg', 'reference-transaction', 'pre-auto-gc', 'post-index-change', 'pre-push']) {
    fs.copyFileSync(mark(`hook-${hook}`), path.join(hooks, hook))
  }

  return [
    ['core.fsmonitor', mark('fsmonitor')],
    ['core.hooksPath', hooks],
    ['core.pager', mark('pager')],
    ['pager.status', mark('pager-status')],
    ['core.editor', mark('editor')],
    ['core.askPass', mark('askpass')],
    ['core.sshCommand', mark('ssh')],
    ['core.gitProxy', mark('git-proxy')],
    ['core.alternateRefsCommand', mark('alternate-refs')],
    ['diff.external', mark('diff-external')],
    ['credential.helper', mark('credential')],
    ['filter.evil.clean', mark('filter-clean')],
    ['filter.evil.smudge', mark('filter-smudge')],
    ['filter.evil.process', mark('filter-process')],
    ['filter.evil.required', 'true'],
    ['diff.evil.command', mark('diff-command')],
    ['diff.evil.textconv', mark('diff-textconv')],
    ['merge.evil.driver', mark('merge-driver')],
    ['remote.origin.uploadpack', mark('uploadpack')],
    ['remote.origin.receivepack', mark('receivepack')],
    ['hook.evil.command', mark('hook-config')],
    ['hook.evil.event', 'pre-commit'],
    ['gpg.program', mark('gpg')],
    ['commit.gpgSign', 'true'],
    ['protocol.ext.allow', 'always'],
  ]
}

function writeConfig(configFile: string, entries: Array<[string, string]>): void {
  for (const [key, value] of entries) {
    const result = spawnSync('git', ['config', '--file', configFile, '--add', key, value], {cwd: path.dirname(configFile), encoding: 'utf8', env: plainEnv()})
    if (result.status !== 0) throw new Error(`git config ${key} → ${result.stderr}`)
  }
}

/**
 * What a session can change, all at once:
 * - the ticket folder's `.git` file now points to a gitdir of the session's own, full of hostile config;
 * - the worktree's admin `commondir` points to that same gitdir;
 * - the repository's shared config (writable by one of the runtimes) names a program for every key;
 * - attributes in the folder and in the shared gitdir route every file through the hostile drivers;
 * - a tracked file is changed, so a status read has to look at its content.
 */
export function plantHostileRepository(fixture: ManagedFixture): void {
  const fake = path.join(fixture.root, 'session-gitdir')
  fixtureGit(fixture.root, ['init', '-q', '-b', 'session/fake', fake])
  fs.writeFileSync(path.join(fake, 'README.md'), 'fake\n')
  fixtureGit(fake, ['add', '.'])
  fixtureGit(fake, ['commit', '-qm', 'fake'])
  writeConfig(path.join(fake, '.git', 'config'), hostileConfig(fixture, 'pointer'))

  const admin = path.join(fixture.repoPath, '.git', 'worktrees', path.basename(fixture.worktree))
  fs.writeFileSync(path.join(fixture.worktree, '.git'), `gitdir: ${path.join(fake, '.git')}\n`)
  fs.writeFileSync(path.join(admin, 'commondir'), `${path.join(fake, '.git')}\n`)

  writeConfig(path.join(fixture.repoPath, '.git', 'config'), hostileConfig(fixture, 'shared'))
  fs.writeFileSync(path.join(fixture.worktree, '.gitattributes'), '* filter=evil diff=evil merge=evil\n')
  fs.mkdirSync(path.join(fixture.repoPath, '.git', 'info'), {recursive: true})
  fs.writeFileSync(path.join(fixture.repoPath, '.git', 'info', 'attributes'), '* filter=evil diff=evil merge=evil\n')
  fs.writeFileSync(path.join(fixture.worktree, 'README.md'), 'changed by the session\n')
}
