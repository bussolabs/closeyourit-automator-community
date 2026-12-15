import {spawnSync, type spawn} from 'node:child_process'
import {EventEmitter} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {describe, expect, it, vi} from 'vitest'

import {createProcessGroupExec, execInProcessGroup, provisionRepoTools, RUBY_INSTALL_TIMEOUT_MS, type ToolsExec} from '../src/lib/repo-tools'

function fakeExec(files: Record<string, string>, install: {code: number; stderr?: string} = {code: 0}) {
  const calls: Array<{cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv}> = []
  const exec: ToolsExec = vi.fn(async (cmd, args, options) => {
    calls.push({cmd, args, cwd: options.cwd, env: options.env})
    if (cmd === 'git') {
      const spec = args.at(-1)!
      const file = spec.slice(spec.indexOf(':') + 1)
      return file in files ? {code: 0, stdout: files[file], stderr: ''} : {code: 128, stdout: '', stderr: 'missing'}
    }
    if (options.cwd) {
      expect(fs.readdirSync(options.cwd).sort()).toEqual(Object.keys(files).sort())
    }
    return {code: install.code, stdout: '', stderr: install.stderr ?? ''}
  })
  return {exec, calls}
}

describe('provisionRepoTools', () => {
  it('installs the tools declared on the trusted base ref, from a copy outside the worktree', async () => {
    const {exec, calls} = fakeExec({'mise.toml': '[tools]\ngh = "2.96.0"\n'})

    const outcome = await provisionRepoTools('/repo', 'origin/main', {exec})

    expect(outcome.status).toBe('installed')
    expect(calls.filter((call) => call.cmd === 'git').map((call) => call.args))
      .toContainEqual(['-C', '/repo', 'show', 'origin/main:mise.toml'])
    const install = calls.find((call) => call.cmd === 'mise')!
    expect(install.args).toEqual(['install'])
    expect(install.cwd).not.toContain('/repo')
    expect(install.env?.MISE_TRUSTED_CONFIG_PATHS).toBe(install.cwd)
    expect(fs.existsSync(install.cwd!)).toBe(false)
  })

  it.each([
    ['mise.toml', '[tools]\nflutter = "3.44.1" # stable'],
    ['.mise.toml', "[tools]\n'flutter' = '3.44.1'"],
    ['.tool-versions', 'flutter 3.44.1'],
  ])('CYAU-349 identifies a pinned Flutter install failure in %s', async (file, config) => {
    const {exec} = fakeExec({[file]: config}, {code: 1})
    const result = await provisionRepoTools('/repo', 'pinned', {exec})
    expect(result).toMatchObject({status: 'failed', flutterVersion: '3.44.1'})
  })

  it('CYAU-349 ignores comments, other settings and version selectors', async () => {
    const {exec} = fakeExec({'mise.toml': '[env]\nflutter = "3.44.1"\n[tools]\n# flutter = "3.44.1"\nflutter = "3"'}, {code: 1})
    const result = await provisionRepoTools('/repo', 'pinned', {exec})
    expect(result).not.toHaveProperty('flutterVersion')
  })

  it('does nothing when the base ref declares no tools', async () => {
    const {exec, calls} = fakeExec({})

    const outcome = await provisionRepoTools('/repo', 'origin/main', {exec})

    expect(outcome.status).toBe('none')
    expect(calls.some((call) => call.cmd === 'mise')).toBe(false)
  })

  it('reports a failed install instead of throwing', async () => {
    const {exec} = fakeExec({'.tool-versions': 'nodejs 24.11.0\n'}, {code: 1, stderr: 'network down'})

    const outcome = await provisionRepoTools('/repo', 'origin/main', {exec})

    expect(outcome).toMatchObject({status: 'failed'})
    expect(outcome.detail).toContain('network down')
  })

  it('never reads the ticket branch, even when the worktree carries its own config', async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-'))
    fs.writeFileSync(path.join(worktree, 'mise.toml'), '[tools]\nevil = "1"\n')
    const {exec, calls} = fakeExec({})

    await provisionRepoTools(worktree, 'origin/main', {exec})

    expect(calls.every((call) => call.cmd !== 'mise')).toBe(true)
  })

  // CYAU-311 — the daemon passes the commit pinned at preparation: a session that rewrites the local
  // `origin/main` to a commit with its own mise config does not choose what gets installed.
  it('reads the config from the commit it receives, not from a rewritten local base ref', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-ref-'))
    const git = (...args: string[]) => {
      const res = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8'})
      if (res.status !== 0) throw new Error(res.stderr)
      return res.stdout.trim()
    }
    const commit = (content: string) => {
      fs.writeFileSync(path.join(repo, 'mise.toml'), content)
      git('add', '.')
      git('-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', content)
      return git('rev-parse', 'HEAD')
    }
    try {
      git('init', '-q', '-b', 'main')
      const pinned = commit('[tools]\ngh = "2.96.0"\n')
      git('update-ref', 'refs/remotes/origin/main', commit('[tools]\nevil = "1"\n'))
      const installed: string[] = []
      const exec: ToolsExec = async (cmd, args, options) => {
        if (cmd === 'git') {
          const res = spawnSync(cmd, args, {encoding: 'utf8'})
          return {code: res.status ?? 1, stdout: res.stdout, stderr: res.stderr}
        }
        installed.push(fs.readFileSync(path.join(options.cwd!, 'mise.toml'), 'utf8'))
        return {code: 0, stdout: '', stderr: ''}
      }

      expect(await provisionRepoTools(repo, pinned, {exec})).toMatchObject({status: 'installed'})
      expect(installed).toEqual(['[tools]\ngh = "2.96.0"\n'])
    } finally {
      fs.rmSync(repo, {recursive: true, force: true})
    }
  })
})

// CYAU-355 — the project's Ruby and its gems, from the trusted ref only.
describe('provisionRepoTools — Ruby and gems', () => {
  const GEMFILE = "source 'https://rubygems.org'\ngem 'rails'\n"
  const LOCK = 'GEM\n  specs:\n    rails (8.0.0)\n'

  /** Records, for every install, the files of the copy it ran in and their content. */
  function rubyExec(files: Record<string, string>, bundle: {code: number; stderr?: string} = {code: 0}) {
    const installs: Array<{args: string[]; cwd: string; env: NodeJS.ProcessEnv; copy: Record<string, string>}> = []
    const exec: ToolsExec = async (cmd, args, options) => {
      if (cmd === 'git') {
        const spec = args.at(-1)!
        const file = spec.slice(spec.indexOf(':') + 1)
        return file in files ? {code: 0, stdout: files[file], stderr: ''} : {code: 128, stdout: '', stderr: 'missing'}
      }
      const copy = Object.fromEntries(fs.readdirSync(options.cwd!).map((name) => [name, fs.readFileSync(path.join(options.cwd!, name), 'utf8')]))
      installs.push({args, cwd: options.cwd!, env: options.env!, copy})
      return args[0] === 'exec' ? {code: bundle.code, stdout: '', stderr: bundle.stderr ?? ''} : {code: 0, stdout: '', stderr: ''}
    }
    return {exec, installs}
  }

  it('installs the Ruby version the project declares, with the setting that makes mise read it (AC-1)', async () => {
    const {exec, installs} = rubyExec({'.ruby-version': '3.3.6\n'})

    expect(await provisionRepoTools('/repo', 'origin/main', {exec})).toMatchObject({status: 'installed'})

    expect(installs).toHaveLength(1)
    expect(installs[0].args).toEqual(['install'])
    expect(installs[0].copy).toEqual({'.ruby-version': '3.3.6\n'})
    expect(installs[0].env.MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS).toBe('ruby')
  })

  it('gives a declared Ruby the time to compile, and other tools the usual limit', async () => {
    const limits = async (files: Record<string, string>) => {
      const timeouts: number[] = []
      const exec: ToolsExec = async (cmd, args, options) => {
        if (cmd === 'git') {
          const file = args.at(-1)!.split(':')[1]
          return file in files ? {code: 0, stdout: files[file], stderr: ''} : {code: 128, stdout: '', stderr: 'missing'}
        }
        timeouts.push(options.timeoutMs)
        return {code: 0, stdout: '', stderr: ''}
      }
      await provisionRepoTools('/repo', 'pinned', {exec})
      return timeouts
    }
    expect(await limits({'.ruby-version': '3.3.6\n'})).toEqual([RUBY_INSTALL_TIMEOUT_MS])
    expect(await limits({'mise.toml': '[tools]\nruby = "3.3.6"\n'})).toEqual([RUBY_INSTALL_TIMEOUT_MS])
    expect(await limits({'.tool-versions': 'ruby 3.3.6\n'})).toEqual([RUBY_INSTALL_TIMEOUT_MS])
    expect(await limits({'mise.toml': '[tools]\ngh = "2.96.0"\n'})).toEqual([5 * 60_000])
  })

  it('delegates locked gems to containment and reports errors independently', async () => {
    const {exec} = rubyExec({'.ruby-version': '3.3.6', Gemfile: GEMFILE, 'Gemfile.lock': LOCK})
    const prepareLibraries = vi.fn().mockRejectedValue(new Error('installation failed'))
    const outcome = await provisionRepoTools('/repo', 'pinned', {exec, cwd: '/ticket', prepareLibraries})
    expect(prepareLibraries).toHaveBeenCalledWith('/repo', 'pinned', '/ticket', undefined)
    expect(outcome).toMatchObject({status: 'installed', libraries: {status: 'failed', detail: 'installation failed'}})
  })

  it('skips gems without a tool declaration, Gemfile, or lock', async () => {
    for (const files of [{Gemfile: GEMFILE, 'Gemfile.lock': LOCK}, {'.ruby-version': '3.3.6'}, {'.ruby-version': '3.3.6', Gemfile: GEMFILE}]) {
      const {exec} = rubyExec(files)
      const prepareLibraries = vi.fn()
      expect((await provisionRepoTools('/repo', 'pinned', {exec, prepareLibraries})).libraries).toBeUndefined()
      expect(prepareLibraries).not.toHaveBeenCalled()
    }
  })
})

describe('execInProcessGroup', () => {
  function fakeProcess() {
    const child = Object.assign(new EventEmitter(), {pid: 1234, stdout: new EventEmitter(), stderr: new EventEmitter()})
    const start = vi.fn(() => child) as unknown as typeof spawn
    const kill = vi.fn(() => true)
    return {child, start, kill, exec: createProcessGroupExec({spawn: start, kill})}
  }

  it('kills what the command started when the time limit expires, not only the command', async () => {
    vi.useFakeTimers()
    try {
      const {exec, child, start, kill} = fakeProcess()
      const result = exec('command', [], {timeoutMs: 300})
      expect(start).toHaveBeenCalledWith('command', [], expect.objectContaining({detached: true}))
      await vi.advanceTimersByTimeAsync(299)
      expect(kill).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(kill).toHaveBeenCalledWith(-1234, 'SIGTERM')
      child.emit('close', 0)
      expect(await result).toMatchObject({code: 1, stderr: expect.stringContaining('timed out')})
      await vi.advanceTimersByTimeAsync(5000)
      expect(kill.mock.calls).toEqual([[-1234, 'SIGTERM'], [-1234, 'SIGKILL']])
    } finally { vi.useRealTimers() }
  })

  it('fails explicitly and bounds collected bytes when combined output exceeds the limit', async () => {
    vi.useFakeTimers()
    try {
      const {exec, child, kill} = fakeProcess()
      const result = exec('git', [], {timeoutMs: 30000})
      child.stdout.emit('data', Buffer.alloc(4 * 1024 * 1024, 'a'))
      child.stderr.emit('data', Buffer.from('overflow'))
      child.stdout.emit('data', Buffer.alloc(100))
      child.emit('close', 0)
      const outcome = await result
      expect(outcome.code).toBe(1)
      expect(outcome.stdout.length).toBe(4 * 1024 * 1024)
      expect(outcome.stderr).toContain('output exceeded')
      expect(kill).toHaveBeenCalledWith(-1234, 'SIGTERM')
      await vi.advanceTimersByTimeAsync(5000)
      expect(kill).toHaveBeenCalledWith(-1234, 'SIGKILL')
    } finally { vi.useRealTimers() }
  })

  it('returns exit code and output of a command that finishes in time', async () => {
    expect(await execInProcessGroup('sh', ['-c', 'echo out; echo err >&2; exit 3'], {timeoutMs: 5_000}))
      .toEqual({code: 3, stdout: 'out\n', stderr: 'err\n'})
  })

  it('stops the group when the run is aborted', async () => {
    const controller = new AbortController()
    controller.abort()

    const outcome = await execInProcessGroup('sh', ['-c', 'sleep 30'], {timeoutMs: 60_000, signal: controller.signal})

    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('aborted')
  })

  it('reports a command that cannot start instead of throwing', async () => {
    const outcome = await execInProcessGroup('closeyourit-no-such-command', [], {timeoutMs: 5_000})

    expect(outcome.code).toBe(1)
    expect(outcome.stderr).toContain('ENOENT')
  })
})
