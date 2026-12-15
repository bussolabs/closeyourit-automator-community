import * as fs from 'node:fs'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {
  GUARDED_GIT_CONFIG_ARGS,
  guardedGitEnv,
  namedProgramOverrides,
  networkGitConfigArgs,
  resolveGitLayout,
  runGuardedGit,
  TRUSTED_UPLOAD_PACK,
  type GuardedGitOptions,
} from '../src/lib/ticket-repo-guard'
import {
  clearMarkers,
  createManagedFixture,
  firedMarkers,
  fixtureGit,
  plantHostileRepository,
  unguardedGit,
  type ManagedFixture,
} from './helpers/hostile-repo'

const configValue = (args: readonly string[], key: string): string | undefined =>
  args.filter((_, index) => args[index - 1] === '-c').find((entry) => entry.startsWith(`${key}=`))?.slice(key.length + 1)

describe('GUARDED_GIT_CONFIG_ARGS', () => {
  it('pins every config key that makes git start a program by itself', () => {
    expect(GUARDED_GIT_CONFIG_ARGS[0]).toBe('--no-pager')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'core.fsmonitor')).toBe('false')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'core.hooksPath')).toBe('/dev/null')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'core.sshCommand')).toBe('ssh')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'core.pager')).toBe('cat')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'diff.external')).toBe('')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'credential.helper')).toBe('')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'protocol.ext.allow')).toBe('never')
    expect(configValue(GUARDED_GIT_CONFIG_ARGS, 'protocol.allow')).toBe('never')
  })

  it('the upload program is an option of the command: git keeps the first config value of that key', () => {
    expect(TRUSTED_UPLOAD_PACK).toBe('--upload-pack=git-upload-pack')
  })

  it('a network command allows only https, ssh and file, and only the host credential helper', () => {
    const args = networkGitConfigArgs('!/opt/gh auth git-credential')
    expect(configValue(args, 'protocol.https.allow')).toBe('always')
    expect(configValue(args, 'protocol.ssh.allow')).toBe('always')
    expect(configValue(args, 'protocol.file.allow')).toBe('always')
    expect(args.join(' ')).not.toContain('protocol.ext')
    expect(configValue(args, 'credential.helper')).toBe('!/opt/gh auth git-credential')
    expect(networkGitConfigArgs(null).join(' ')).not.toContain('credential.helper')
  })
})

describe('namedProgramOverrides', () => {
  it('empties every named driver and pins the transport programs', () => {
    expect(namedProgramOverrides([
      'core.bare', 'filter.lfs.clean', 'filter.lfs.required', 'diff.evil.textconv', 'merge.x.y.driver',
      'remote.upstream.uploadpack', 'hook.audit.command', 'tar.tgz.command', 'user.name',
    ])).toEqual([
      '-c', 'filter.lfs.clean=',
      '-c', 'filter.lfs.required=false',
      '-c', 'diff.evil.textconv=',
      '-c', 'merge.x.y.driver=',
      '-c', 'hook.audit.command=',
      '-c', 'tar.tgz.command=',
    ])
  })

  it('a name that cannot be passed back on the command line stops the call', () => {
    expect(namedProgramOverrides(['filter.a=b.clean'])).toBeNull()
  })
})

describe('guardedGitEnv', () => {
  const source = {
    PATH: '/usr/bin', HOME: '/home/x', SSH_AUTH_SOCK: '/run/ssh', GH_TOKEN: 'secret', LD_PRELOAD: '/evil.so',
    GIT_DIR: '/evil', GIT_CONFIG_PARAMETERS: "'core.fsmonitor=/evil'", GIT_SSH_COMMAND: '/evil', LANG: 'C.UTF-8',
  }

  it('a local read gets the host directories and nothing of the service environment beyond PATH and locale', () => {
    const env = guardedGitEnv({gitDir: '/r/.git/worktrees/T', commonDir: '/r/.git', workTree: '/w/T'}, {source})
    expect(env).toEqual({
      PATH: '/usr/bin',
      LANG: 'C.UTF-8',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_DIR: '/r/.git/worktrees/T',
      GIT_COMMON_DIR: '/r/.git',
      GIT_WORK_TREE: '/w/T',
    })
  })

  it('a network command also keeps what fetch and push need: home, ssh agent, gh credentials', () => {
    const env = guardedGitEnv(null, {source, network: true})
    expect(env.HOME).toBe('/home/x')
    expect(env.SSH_AUTH_SOCK).toBe('/run/ssh')
    expect(env.GH_TOKEN).toBe('secret')
    expect(env.LD_PRELOAD).toBeUndefined()
    expect(env.GIT_SSH_COMMAND).toBeUndefined()
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined()
    expect(env.GIT_DIR).toBeUndefined()
  })

  it('the caller variables cannot turn the system or user config back on', () => {
    const env = guardedGitEnv(null, {source, env: {GIT_CONFIG_GLOBAL: '/home/x/.gitconfig', GIT_AUTHOR_NAME: 'Automator'}})
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(env.GIT_AUTHOR_NAME).toBe('Automator')
  })
})

describe('resolveGitLayout and runGuardedGit (real git, managed layout)', () => {
  let fixture: ManagedFixture
  let options: GuardedGitOptions

  beforeEach(() => {
    fixture = createManagedFixture()
    options = {repositoriesBase: fixture.repositoriesBase, worktreesBase: fixture.worktreesBase}
  })

  afterEach(() => {
    fs.rmSync(fixture.root, {recursive: true, force: true})
  })

  it('finds the ticket folder directories in the managed repository, not from the folder', () => {
    expect(resolveGitLayout(fixture.worktree, options)).toEqual({
      gitDir: path.join(fixture.repoPath, '.git', 'worktrees', 'ACME-1'),
      commonDir: path.join(fixture.repoPath, '.git'),
      workTree: fixture.worktree,
    })
    expect(resolveGitLayout(fixture.repoPath, options)).toEqual({
      gitDir: path.join(fixture.repoPath, '.git'),
      commonDir: path.join(fixture.repoPath, '.git'),
      workTree: fixture.repoPath,
    })
    expect(resolveGitLayout(fixture.worktree, {repository: fixture.repoPath})?.gitDir)
      .toBe(path.join(fixture.repoPath, '.git', 'worktrees', 'ACME-1'))
  })

  it('finds an admin directory git had to name differently by the one that points back to the folder', () => {
    const admin = path.join(fixture.repoPath, '.git', 'worktrees')
    fs.renameSync(path.join(admin, 'ACME-1'), path.join(admin, 'ACME-12'))
    expect(resolveGitLayout(fixture.worktree, options)?.gitDir).toBe(path.join(admin, 'ACME-12'))
    expect(runGuardedGit(['rev-parse', '--abbrev-ref', 'HEAD'], fixture.worktree, options).stdout.trim()).toBe(fixture.branch)
  })

  it('a ticket folder no managed repository claims is not vouched for, and git does not start', () => {
    const stray = path.join(fixture.worktreesBase, 'ACME', 'ACME-2')
    fixtureGit(fixture.root, ['init', '-q', stray])
    expect(resolveGitLayout(stray, options)).toBeNull()
    expect(runGuardedGit(['status'], stray, options).status).toBeNull()
  })

  it('outside the managed folders a plain checkout is its own gitdir', () => {
    const plain = path.join(fixture.root, 'seed')
    expect(resolveGitLayout(plain, options)?.gitDir).toBe(path.join(plain, '.git'))
  })

  it('reads branch, head and status of the real ticket folder', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    expect(runGuardedGit(['rev-parse', '--abbrev-ref', 'HEAD'], fixture.worktree, options).stdout.trim()).toBe(fixture.branch)
    expect(runGuardedGit(['rev-parse', 'HEAD'], fixture.worktree, options).stdout.trim()).toBe(head)
    expect(runGuardedGit(['status', '--porcelain'], fixture.worktree, options).stdout).toBe('')
  })

  // AC-3 / AC-4: the session redirected `.git` and `commondir` and filled the shared config with programs.
  it('after a session changed where git reads its rules, the host reads still run no program and see the real folder', () => {
    const head = fixtureGit(fixture.worktree, ['rev-parse', 'HEAD'])
    plantHostileRepository(fixture)

    // The attack is real: git as the host ran it before follows the session's pointer and starts its programs.
    const before = unguardedGit(fixture.worktree, ['status', '--porcelain'])
    expect(before.status).toBe(0)
    expect(firedMarkers(fixture).length).toBeGreaterThan(0)
    clearMarkers(fixture)

    const read = (args: string[]) => runGuardedGit(args, fixture.worktree, options)
    expect(read(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim()).toBe(fixture.branch)
    expect(read(['rev-parse', 'HEAD']).stdout.trim()).toBe(head)
    const status = read(['status', '--porcelain', '--untracked-files=all'])
    expect(status.status).toBe(0)
    expect(status.stdout).toContain('README.md')
    expect(status.stdout).toContain('.gitattributes')
    expect(read(['diff', '--name-only', 'origin/main...HEAD']).stdout.trim()).toBe('feature.txt')
    // A full diff meets the emptied drivers: it fails rather than run them, and works when it is told not to use them.
    expect(read(['diff', 'HEAD']).status).not.toBe(0)
    expect(read(['diff', '--no-ext-diff', '--no-textconv', 'HEAD']).status).toBe(0)
    expect(read(['merge-tree', '--write-tree', '--no-messages', 'origin/main', 'HEAD']).status).toBe(0)

    expect(firedMarkers(fixture)).toEqual([])
  })

  it('a conflict is still a conflict, and the hostile merge driver does not run', () => {
    const seed = path.join(fixture.root, 'seed')
    fs.writeFileSync(path.join(seed, 'feature.txt'), 'other\n')
    fixtureGit(seed, ['add', '.'])
    fixtureGit(seed, ['commit', '-qm', 'main side'])
    fixtureGit(seed, ['push', '-q', fixture.origin, 'HEAD:main'])
    plantHostileRepository(fixture)

    expect(runGuardedGit(['fetch', '--quiet', TRUSTED_UPLOAD_PACK, 'origin'], fixture.worktree, {...options, network: true}).status).toBe(0)
    const merge =runGuardedGit(['merge-tree', '--write-tree', '--no-messages', 'origin/main', 'HEAD'], fixture.worktree, options)
    expect(merge.status).not.toBe(0)
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('fetch from origin still works with a hostile shared config, without starting its programs', () => {
    const seed = path.join(fixture.root, 'seed')
    fs.writeFileSync(path.join(seed, 'next.txt'), 'next\n')
    fixtureGit(seed, ['add', '.'])
    fixtureGit(seed, ['commit', '-qm', 'next'])
    const pushed = fixtureGit(seed, ['rev-parse', 'HEAD'])
    fixtureGit(seed, ['push', '-q', fixture.origin, 'HEAD:main'])
    plantHostileRepository(fixture)

    const fetched = runGuardedGit(['fetch', '--quiet', TRUSTED_UPLOAD_PACK, 'origin'], fixture.worktree, {...options, network: true, credentialHelper: null})
    expect(fetched.status).toBe(0)
    const contains = runGuardedGit(['branch', '-r', `--contains=${pushed}`], fixture.worktree, options)
    expect(contains.stdout).toContain('origin/main')
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('without the upload option the first configured upload program would run: the option is what stops it', () => {
    plantHostileRepository(fixture)
    runGuardedGit(['fetch', '--quiet', 'origin'], fixture.worktree, {...options, network: true})
    expect(firedMarkers(fixture)).toEqual(['shared-uploadpack'])
  })

  it('the same holds for the receive program of a push', () => {
    plantHostileRepository(fixture)
    runGuardedGit(['push', '--quiet', 'origin', fixture.branch], fixture.worktree, {...options, network: true})
    expect(firedMarkers(fixture)).toEqual(['shared-receivepack'])
  })

  it('an origin rewritten to the ext transport, or to the ext helper, fails instead of running its command', () => {
    plantHostileRepository(fixture)
    const config = path.join(fixture.repoPath, '.git', 'config')
    const marker = path.join(fixture.markers, 'ext-transport')
    fixtureGit(fixture.root, ['config', '--file', config, 'remote.origin.url', `ext::sh -c touch% ${marker}`])
    expect(runGuardedGit(['fetch', '--quiet', TRUSTED_UPLOAD_PACK, 'origin'], fixture.worktree, {...options, network: true}).status).not.toBe(0)

    fixtureGit(fixture.root, ['config', '--file', config, 'remote.origin.url', `sh -c 'touch ${marker}'`])
    fixtureGit(fixture.root, ['config', '--file', config, 'remote.origin.vcs', 'ext'])
    expect(runGuardedGit(['fetch', '--quiet', TRUSTED_UPLOAD_PACK, 'origin'], fixture.worktree, {...options, network: true}).status).not.toBe(0)
    expect(firedMarkers(fixture)).toEqual([])
  })

  it('a rewritten commondir is put back, so refs come from the managed repository', () => {
    const admin = path.join(fixture.repoPath, '.git', 'worktrees', 'ACME-1')
    plantHostileRepository(fixture)
    expect(runGuardedGit(['rev-parse', '--abbrev-ref', 'HEAD'], fixture.worktree, options).stdout.trim()).toBe(fixture.branch)
    expect(fs.readFileSync(path.join(admin, 'commondir'), 'utf8')).toBe('../..\n')
  })

  it('a main gitdir that grew a commondir file is not vouched for', () => {
    fs.writeFileSync(path.join(fixture.repoPath, '.git', 'commondir'), `${path.join(fixture.root, 'elsewhere')}\n`)
    expect(runGuardedGit(['rev-parse', 'HEAD'], fixture.repoPath, options).status).toBeNull()
  })

  it.each(['worktree', 'parent', 'admin', 'admin-parent', 'gitdir', 'commondir'] as const)(
    'rejects a substituted %s symlink before starting git, including after a fresh resolution',
    (target) => {
      const admin = path.join(fixture.repoPath, '.git', 'worktrees', 'ACME-1')
      const candidate = {
        worktree: fixture.worktree,
        parent: path.dirname(fixture.worktree),
        admin,
        'admin-parent': path.dirname(admin),
        gitdir: path.join(admin, 'gitdir'),
        commondir: path.join(admin, 'commondir'),
      }[target]
      const saved = target === 'admin' ? path.join(fixture.root, 'saved-admin') : `${candidate}.saved`
      fs.renameSync(candidate, saved)
      fs.symlinkSync(saved, candidate)
      const spawn = vi.fn()
      for (let restart = 0; restart < 2; restart++) {
        const result = runGuardedGit(['status', '--porcelain'], fixture.worktree, {...options, spawn})
        expect(result.status).toBeNull()
        expect(result.stderr).toContain('not one the host can vouch for')
      }
      expect(spawn).not.toHaveBeenCalled()
      expect(firedMarkers(fixture)).toEqual([])
    },
  )

  it('caps both config discovery and the command, and does not continue after a failed discovery', () => {
    const spawn = vi.fn().mockReturnValue({status: 0, stdout: '', stderr: ''})
    expect(runGuardedGit(['status'], fixture.worktree, {...options, spawn, timeoutMs: 42}).status).toBe(0)
    expect(spawn).toHaveBeenCalledTimes(2)
    for (const call of spawn.mock.calls) {
      expect(call[2]).toMatchObject({timeout: 42, env: {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'}})
    }
    spawn.mockClear().mockReturnValue({status: null, stdout: '', stderr: 'unavailable'})
    expect(runGuardedGit(['status'], fixture.worktree, {...options, spawn}).status).toBeNull()
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})
