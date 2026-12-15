import {spawn} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {redactSecrets} from './secret-redaction'
import {runGuardedGit} from './ticket-repo-guard'

/**
 * Installs the tools a repository pins in its mise config before an agent session (CYAU-250).
 *
 * The session runs with mise's data directory read-only, so a pinned tool that is missing (gh 2.96.0
 * on the closeyourit-automator repository) failed every delivery with "Read-only file system". The
 * config is read from the trusted base ref, never from the ticket branch: an agent could otherwise edit
 * it and have the daemon install a plugin of its choice outside the sandbox.
 */

export const TOOL_CONFIG_FILES = ['mise.toml', '.mise.toml', '.tool-versions', '.ruby-version'] as const
/**
 * CYAU-355 — mise ignores `.ruby-version` unless told to read it: without this every Ruby command in a session
 * answered "no version set". Same value as the one set by hand on two machines on 27/11; every session, quality
 * check and tool lookup receives it from here.
 */
export const RUBY_VERSION_FILE_ENV = {MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS: 'ruby'} as const
const LIBRARY_FILES = ['Gemfile', 'Gemfile.lock'] as const
const GIT_TIMEOUT_MS = 30_000
const INSTALL_TIMEOUT_MS = 5 * 60_000
/** mise builds Ruby from source: minutes of compilation that the generic limit would cut short (CYAU-355). */
export const RUBY_INSTALL_TIMEOUT_MS = 45 * 60_000
const DECLARES_RUBY = /^\s*"?ruby"?\s*(?:=|\s)/m
const KILL_GRACE_MS = 5_000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export interface ToolsExecResult {
  code: number
  stdout: string
  stderr: string
}

export type ToolsExec = (
  cmd: string,
  args: string[],
  options: {cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal},
) => Promise<ToolsExecResult>

export interface LibrariesOutcome {
  status: 'installed' | 'failed'
  detail: string
}

export interface ToolsOutcome {
  status: 'installed' | 'none' | 'failed'
  detail: string
  /** Exact pin from the trusted base for diagnostics only, never used to choose an executable. */
  flutterVersion?: string
  /** Kept apart from `status`: a library install that fails never counts as a missing tool (CYAU-355). */
  libraries?: LibrariesOutcome
}

/**
 * Runs the command as the leader of a new process group, so the time limit reaches what it started too: bundler and
 * the compilers of native gems would otherwise outlive a SIGTERM sent to `mise` alone. SIGTERM to the group, then
 * SIGKILL after a grace, even when the leader already exited.
 */
export function createProcessGroupExec(dependencies = {spawn, kill: process.kill.bind(process)}): ToolsExec {
  return (cmd, args, options) => new Promise((resolve) => {
  const child = dependencies.spawn(cmd, args, {cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true})
  const out: Buffer[] = []
  const err: Buffer[] = []
  let size = 0
  const collect = (into: Buffer[]) => (chunk: Buffer) => {
    const remaining = MAX_OUTPUT_BYTES - size
    if (remaining > 0) into.push(chunk.subarray(0, remaining))
    size += chunk.length
    if (size > MAX_OUTPUT_BYTES) stop(`${cmd} output exceeded ${MAX_OUTPUT_BYTES} bytes`)
  }
  child.stdout?.on('data', collect(out))
  child.stderr?.on('data', collect(err))
  let stopped: string | undefined
  const killGroup = (signal: NodeJS.Signals) => {
    try { if (child.pid) dependencies.kill(-child.pid, signal) } catch { /* Already gone. */ }
  }
  const stop = (reason: string) => {
    if (stopped) return
    stopped = reason
    killGroup('SIGTERM')
    setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref()
  }
  const timer = setTimeout(() => stop(`${cmd} timed out after ${options.timeoutMs} ms`), options.timeoutMs)
  const onAbort = () => stop(`${cmd} aborted`)
  options.signal?.addEventListener('abort', onAbort, {once: true})
  if (options.signal?.aborted) onAbort()
  let settled = false
  const finish = (code: number, error: string) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    const stderr = Buffer.concat(err).toString()
    resolve({
      code: stopped ? 1 : code,
      stdout: Buffer.concat(out).toString(),
      stderr: stopped ? `${stderr}\n${stopped}`.trim() : stderr || error,
    })
  }
  child.on('error', (error) => finish(1, error.message))
  child.on('close', (code) => finish(code ?? 1, code === null ? `${cmd} killed` : ''))
})
}

export const execInProcessGroup = createProcessGroupExec()

const defaultExec = execInProcessGroup

const failure = (result: ToolsExecResult, command: string): string =>
  result.stderr.trim().slice(-500) || `${command} exited ${result.code}`

/** Only detection happens here; all project code runs under the repository setup containment. */
async function provisionLibraries(
  show: (file: string) => Promise<ToolsExecResult>, repoPath: string, ref: string, cwd: string, signal?: AbortSignal,
  prepare?: (repoPath: string, ref: string, cwd: string, signal?: AbortSignal) => Promise<void>,
): Promise<LibrariesOutcome | undefined> {
  for (const file of LIBRARY_FILES) {
    const shown = await show(file)
    if (shown.code !== 0) return undefined
  }
  await (prepare ?? (await import('./repository-setup')).prepareRubyLibraries)(repoPath, ref, cwd, signal)
  return {status: 'installed', detail: `gems from ${ref} installed`}
}

// CYAU-349: report the common exact pins only. Do not copy arbitrary mise values to a run log.
function flutterPin(file: string, text: string): string | undefined {
  if (file === '.tool-versions') return /^[ \t]*flutter[ \t]+(\d+\.\d+\.\d+)[ \t]*(?:#.*)?$/m.exec(text)?.[1]
  if (!file.endsWith('.toml')) return undefined
  let tools = false
  for (const raw of text.split('\n')) {
    const line = raw.split('#', 1)[0].trim()
    if (line.startsWith('[')) tools = line === '[tools]'
    if (!tools) continue
    const pin = /^(?:flutter|"flutter"|'flutter')\s*=\s*(['"])(\d+\.\d+\.\d+)\1$/.exec(line)
    if (pin) return pin[2]
  }
  return undefined
}

/** Never throws: a tool that cannot be installed shows up in the session, not as a lost run. */
export async function provisionRepoTools(
  repoPath: string,
  ref: string,
  options: {exec?: ToolsExec; signal?: AbortSignal; cwd?: string; prepareLibraries?: Parameters<typeof provisionLibraries>[5]} = {},
): Promise<ToolsOutcome> {
  const exec = options.exec ?? defaultExec
  // CYAU-323 — the managed checkout's config is one a session can write: the files are read through the host's guard.
  // An injected exec (tests) receives the plain command.
  const show = async (file: string): Promise<ToolsExecResult> => {
    if (options.exec) return options.exec('git', ['-C', repoPath, 'show', `${ref}:${file}`], {timeoutMs: GIT_TIMEOUT_MS, signal: options.signal})
    const shown = runGuardedGit(['show', `${ref}:${file}`], repoPath, {timeoutMs: GIT_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES})
    return {code: shown.status ?? 1, stdout: shown.stdout, stderr: shown.stderr}
  }
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'closeyourit-tools-'))
  try {
    let found = 0
    let ruby = false
    let flutterVersion: string | undefined
    for (const file of TOOL_CONFIG_FILES) {
      const shown = await show(file)
      if (shown.code !== 0) continue
      fs.writeFileSync(path.join(copy, file), shown.stdout)
      found += 1
      flutterVersion ??= flutterPin(file, shown.stdout)
      ruby ||= file === '.ruby-version' || DECLARES_RUBY.test(shown.stdout)
    }
    let tools: ToolsOutcome = {status: 'none', detail: `no mise config on ${ref}`}
    if (found > 0) {
      const install = await exec('mise', ['install'], {
        cwd: copy,
        env: {...process.env, ...RUBY_VERSION_FILE_ENV, MISE_TRUSTED_CONFIG_PATHS: copy, MISE_YES: '1'},
        timeoutMs: ruby ? RUBY_INSTALL_TIMEOUT_MS : INSTALL_TIMEOUT_MS,
        signal: options.signal,
      })
      if (install.code !== 0) {
        return {status: 'failed', detail: failure(install, 'mise install'), ...(flutterVersion ? {flutterVersion} : {})}
      }
      tools = {status: 'installed', detail: `tools from ${ref} installed`}
    }
    let libraries: LibrariesOutcome | undefined
    try {
      if (found > 0) libraries = await provisionLibraries(show, repoPath, ref, options.cwd ?? repoPath, options.signal, options.prepareLibraries)
    } catch (error) {
      libraries = {status: 'failed', detail: redactSecrets(error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 400)}
    }
    return libraries ? {...tools, libraries} : tools
  } catch (error) {
    return {status: 'failed', detail: error instanceof Error ? error.message : String(error)}
  } finally {
    fs.rmSync(copy, {recursive: true, force: true})
  }
}
