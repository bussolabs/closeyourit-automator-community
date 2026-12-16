import {execFile, spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {repositoriesDir, worktreesDir} from './paths'

// CYAU-323 — the one way the host runs git on a ticket folder. An agent session can write the folder (the `.git`
// pointer file included) and, depending on the runtime, the worktree's admin directory and the repository's common
// gitdir. Git otherwise finds its directories by reading those files and then obeys the config it finds there:
// a session that redirects them, or plants a key that names a program, gets that program run by the host on the next
// status read, after the session has ended. Here the host tells git where its directories are (paths it decides,
// never read from the ticket folder) and overrides on the command line every config key that makes git start a
// program on its own. The overrides do not depend on what the files say, so a file changed later changes nothing.

const NULL_DEVICE = '/dev/null'

/** Shared with the isolated review; apply after caller variables so config cannot be re-enabled. */
export const GUARDED_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_ATTR_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1',
} as const

/**
 * Config keys that make git start a program by itself, pinned to an inert value. Command-line config wins over every
 * file, so these hold whatever the repository, the worktree or an included file says. Shared by every host-side git
 * call on a working copy: delivery, cross-review, repository setup and the reads after a session.
 */
export const GUARDED_GIT_CONFIG_ARGS: readonly string[] = [
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', `core.attributesFile=${NULL_DEVICE}`,
  '-c', 'core.pager=cat',
  '-c', 'core.editor=:',
  '-c', 'sequence.editor=:',
  '-c', 'core.askPass=',
  '-c', 'core.sshCommand=ssh',
  '-c', 'core.gitProxy=',
  '-c', 'core.alternateRefsCommand=',
  '-c', 'diff.external=',
  '-c', 'submodule.recurse=false',
  '-c', 'fetch.recurseSubmodules=false',
  '-c', 'credential.helper=',
  '-c', 'commit.gpgSign=false',
  '-c', 'tag.gpgSign=false',
  '-c', 'log.showSignature=false',
  '-c', 'merge.verifySignatures=false',
  '-c', 'gpg.program=gpg',
  '-c', 'gpg.openpgp.program=gpg',
  '-c', 'gpg.x509.program=gpgsm',
  '-c', 'gpg.ssh.program=ssh-keygen',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.ext.allow=never',
]

/** The transports a network command may use: `file` is what a local origin (tests, mirrors) speaks. `ext` never. */
const NETWORK_PROTOCOLS = ['https', 'ssh', 'file'] as const

/**
 * `remote.<name>.uploadpack` is the one program key git takes from the FIRST value it reads, so a command-line value
 * does not override the repository's: with a local origin it would run on this machine. Every fetch and ls-remote
 * of the host passes the program as an option of the command instead, which wins over any config.
 */
export const TRUSTED_UPLOAD_PACK = '--upload-pack=git-upload-pack'

/** The same for a push: `remote.<name>.receivepack` is read like `uploadpack`, so the program goes on the command. */
export const TRUSTED_RECEIVE_PACK = '--receive-pack=git-receive-pack'

/**
 * The extra config of a command that talks to the remote: the allowed transports and, after the reset above, the one
 * credential helper the host chose. The helper the repository config names is ignored: a session can rewrite it.
 */
export function networkGitConfigArgs(credentialHelper: string | null): string[] {
  return [
    ...NETWORK_PROTOCOLS.flatMap((protocol) => ['-c', `protocol.${protocol}.allow=always`]),
    ...(credentialHelper ? ['-c', `credential.helper=${credentialHelper}`] : []),
  ]
}

/**
 * Config keys with a free middle name (`filter.<driver>.clean`, `merge.<driver>.driver`…) cannot be pinned in advance:
 * the names in use are read from the config and each one is overridden. Command-line config is applied last, so the
 * value set here is the one git uses.
 */
const NAMED_PROGRAM_KEYS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^filter\..+\.(clean|smudge|process)$/u, ''],
  [/^filter\..+\.required$/u, 'false'],
  [/^diff\..+\.(command|textconv)$/u, ''],
  [/^merge\..+\.driver$/u, ''],
  [/^hook\..+\.command$/u, ''],
  [/^tar\..+\.command$/u, ''],
]

/**
 * The overrides for the program keys among `names` (as `git config --name-only --list` prints them). `null` when a
 * name cannot be passed back on the command line (an `=` or a line break in it): the caller does not run git then.
 */
export function namedProgramOverrides(names: readonly string[]): string[] | null {
  const args: string[] = []
  const seen = new Set<string>()
  for (const name of names) {
    const rule = NAMED_PROGRAM_KEYS.find(([pattern]) => pattern.test(name))
    if (!rule || seen.has(name)) continue
    if (/[=\n\r]/u.test(name)) return null
    seen.add(name)
    args.push('-c', `${name}=${rule[1]}`)
  }

  return args
}

/** Where git keeps its data for a working copy, as the host decided it. */
export interface GitLayout {
  gitDir: string
  commonDir: string
  workTree: string
}

export interface GitLayoutOptions {
  /** The managed repository the working copy belongs to, when the caller knows it: skips the search. */
  repository?: string
  /** Overrides of the managed folders (tests). */
  repositoriesBase?: string
  worktreesBase?: string
}

function realDirectory(candidate: string): string | null {
  try {
    const real = fs.realpathSync(candidate)
    return fs.statSync(real).isDirectory() ? real : null
  } catch {
    return null
  }
}

function isPlainDirectory(candidate: string): boolean {
  try {
    return fs.lstatSync(candidate).isDirectory() && fs.realpathSync(candidate) === path.resolve(candidate)
  } catch {
    return false
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Whether the admin directory of a linked worktree names `workTree` as its own (its `gitdir` file). */
function pointsBack(adminDir: string, workTree: string): boolean {
  try {
    const file = path.join(adminDir, 'gitdir')
    if (!fs.lstatSync(file).isFile()) return false
    const target = fs.readFileSync(file, 'utf8').trim()
    if (!path.isAbsolute(target) || path.basename(target) !== '.git') return false
    return path.dirname(target) === workTree && realDirectory(path.dirname(target)) === workTree
  } catch {
    return false
  }
}

/**
 * The admin directory of `workTree` inside a common gitdir: the one git names after the folder, or (`exhaustive`) any
 * that points back — git adds a number to the name when it is taken.
 */
function linkedLayout(commonDir: string, workTree: string, exhaustive: boolean): GitLayout | null {
  const adminRoot = path.join(commonDir, 'worktrees')
  let names = [path.basename(workTree)]
  if (exhaustive) {
    try {
      names = fs.readdirSync(adminRoot).sort()
    } catch {
      return null
    }
  }

  for (const name of names) {
    const gitDir = path.join(adminRoot, name)
    if (isPlainDirectory(gitDir) && pointsBack(gitDir, workTree)) return {gitDir, commonDir, workTree}
  }

  return null
}

function repositoryLayout(repository: string, workTree: string, exhaustive = true): GitLayout | null {
  if (!isPlainDirectory(repository)) return null
  const root = realDirectory(repository)
  if (root === null) return null
  const commonDir = path.join(root, '.git')
  if (!isPlainDirectory(commonDir)) return null
  if (root === workTree) return {gitDir: commonDir, commonDir, workTree}
  return linkedLayout(commonDir, workTree, exhaustive)
}

/**
 * Git reads the refs of a worktree through the `commondir` file of its admin directory even when `GIT_COMMON_DIR` names
 * another one: a rewritten file would show the host the branch and commit of a repository the session made up. The
 * file of a linked worktree is put back to the value git itself writes; a main gitdir must not have one at all.
 * `false` when that cannot be ensured.
 */
function pinCommonDir(layout: GitLayout): boolean {
  const file = path.join(layout.gitDir, 'commondir')
  if (layout.gitDir === layout.commonDir) {
    try {
      fs.lstatSync(file)
      return false
    } catch {
      return true
    }
  }

  try {
    // Never follow a session-provided symlink, including one pointing to the expected directory.
    if (!fs.lstatSync(file).isFile()) return false
    if (realDirectory(path.resolve(layout.gitDir, fs.readFileSync(file, 'utf8').trim())) === layout.commonDir) return true
  } catch {
    // Missing or unreadable: written below.
  }

  const temporary = path.join(layout.gitDir, `.commondir.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(temporary, `${path.relative(layout.gitDir, layout.commonDir)}\n`, {flag: 'wx'})
    fs.renameSync(temporary, file)
    return true
  } catch {
    fs.rmSync(temporary, {force: true})
    return false
  }
}

/** The managed checkouts, `<base>/<owner>/<repo>`. */
function managedRepositories(base: string): string[] {
  const list = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir, {withFileTypes: true}).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)).sort()
    } catch {
      return []
    }
  }

  return list(base).flatMap((owner) => list(owner))
}

/**
 * A linked worktree outside the managed folders (an operator checkout, a test fixture): its `.git` file only says which
 * admin directory to try. That directory must point back to the folder and sit in a `worktrees` directory; the common
 * gitdir is the one it sits in, never what its `commondir` file says.
 */
function pointerLayout(workTree: string): GitLayout | null {
  try {
    const pointer = /^gitdir: (.+)$/u.exec(fs.readFileSync(path.join(workTree, '.git'), 'utf8').trim())
    if (!pointer) return null
    const gitDir = realDirectory(path.resolve(workTree, pointer[1]))
    if (gitDir === null || path.basename(path.dirname(gitDir)) !== 'worktrees') return null
    const commonDir = path.dirname(path.dirname(gitDir))
    if (!isPlainDirectory(commonDir) || !pointsBack(gitDir, workTree)) return null
    return {gitDir, commonDir, workTree}
  } catch {
    return null
  }
}

/**
 * The git directories of `workTree`, decided by the host. A ticket folder (under the managed worktrees) or a managed
 * checkout is matched against the managed repositories: nothing inside the folder is read, so a rewritten `.git` file
 * or `commondir` changes nothing. `null` when the folder is not a working copy the host can vouch for.
 */
export function resolveGitLayout(workTree: string, options: GitLayoutOptions = {}): GitLayout | null {
  // Check before realpath: a substituted managed folder must not fall through to the external-checkout path.
  if (!isPlainDirectory(workTree)) return null
  const tree = realDirectory(workTree)
  if (tree === null) return null
  if (options.repository !== undefined) return repositoryLayout(options.repository, tree)

  const repositoriesBase = options.repositoriesBase ?? repositoriesDir()
  const managed = [repositoriesBase, options.worktreesBase ?? worktreesDir()]
    .map(realDirectory)
    .some((root) => root !== null && isWithin(root, tree))
  if (managed) {
    // The name git gives the admin directory first, in every repository; the full search only when none matches.
    const repositories = managedRepositories(repositoriesBase)
    for (const exhaustive of [false, true]) {
      for (const repository of repositories) {
        const layout = repositoryLayout(repository, tree, exhaustive)
        if (layout) return layout
      }
    }

    return null
  }

  const own = path.join(tree, '.git')
  if (isPlainDirectory(own)) return {gitDir: own, commonDir: own, workTree: tree}
  return pointerLayout(tree)
}

/** What a network command needs beyond a local read: the user's home (ssh keys and aliases), agent socket, gh, proxy. */
const NETWORK_ENV_KEYS = [
  'HOME', 'USER', 'LOGNAME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'SSH_AUTH_SOCK',
  'GH_CONFIG_DIR', 'GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
] as const
const LOCAL_ENV_KEYS = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR'] as const

export interface GuardedGitEnvOptions {
  network?: boolean
  /** The PATH git and its helpers are looked up in; the service's own by default. */
  pathEnv?: string
  /** Fixed variables of the caller (the automator identity, a HOME of its choice). */
  env?: Record<string, string>
  source?: NodeJS.ProcessEnv
}

/**
 * A clean environment: none of the service's variables reach git except the ones listed, no system or user config,
 * no prompt, and the directories of `layout` named explicitly.
 */
export function guardedGitEnv(layout: GitLayout | null, options: GuardedGitEnvOptions = {}): NodeJS.ProcessEnv {
  const source = options.source ?? process.env
  const env: NodeJS.ProcessEnv = {}
  const pathEnv = options.pathEnv ?? source.PATH
  if (pathEnv !== undefined) env.PATH = pathEnv
  for (const key of [...LOCAL_ENV_KEYS, ...(options.network ? NETWORK_ENV_KEYS : [])]) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }

  Object.assign(env, options.env ?? {}, GUARDED_GIT_ENV)
  if (layout) {
    env.GIT_DIR = layout.gitDir
    env.GIT_COMMON_DIR = layout.commonDir
    env.GIT_WORK_TREE = layout.workTree
  }

  return env
}

export interface GuardedGitResult {
  status: number | null
  stdout: string
  stderr: string
}

export type GuardedGitSpawn = (
  file: string,
  args: string[],
  options: {encoding: 'utf8'; env: NodeJS.ProcessEnv; timeout: number; cwd?: string; maxBuffer?: number; killSignal?: NodeJS.Signals},
) => {status: number | null; stdout: string | null; stderr: string | null; error?: Error}

export interface GuardedGitOptions extends GitLayoutOptions, GuardedGitEnvOptions {
  /** A command that talks to the remote: allowed transports and the host's credential helper. */
  credentialHelper?: string | null
  timeoutMs?: number
  maxBuffer?: number
  /** The git binary; `git` from `pathEnv` by default. */
  binary?: string
  spawn?: GuardedGitSpawn
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Runs `git <args>` on the working copy `workTree` through the guard. `workTree: null` is for a command that has no
 * repository yet (a clone). When the folder's layout cannot be vouched for, or the config cannot be read back safely,
 * git is not started and the result says so: the callers already treat a failed command as «git cannot say».
 */
export function runGuardedGit(args: readonly string[], workTree: string | null, options: GuardedGitOptions = {}): GuardedGitResult {
  const prepared = prepareGit(args, workTree, options)
  if (!prepared.spawn) return prepared
  const {spawn, binary, argv, spawnOptions} = prepared
  const result = spawn(binary, argv, spawnOptions)
  // A timeout or a missing binary is only in `error`: kept in the detail, so a caller can tell a transient failure.
  const stderr = result.error ? `${result.error.message}\n${result.stderr ?? ''}`.trim() : result.stderr ?? ''
  return {status: result.status, stdout: result.stdout ?? '', stderr}
}

/** Large archives must not block lease renewals. Use the same layout and config guards as synchronous reads. */
export async function readGuardedGit(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const prepared = prepareGit(args, cwd, {binary: '/usr/bin/git', pathEnv: '/usr/bin:/bin', maxBuffer: 16 * 1024 * 1024})
  if (!prepared.spawn) throw new Error('Untrusted Git layout or configuration')
  return new Promise((resolve, reject) => {
    execFile(prepared.binary, prepared.argv, {...prepared.spawnOptions, signal}, (error, stdout) => {
      if (error) reject(new Error('Cannot read Git snapshot'))
      else resolve(stdout)
    })
  })
}

function prepareGit(args: readonly string[], workTree: string | null, options: GuardedGitOptions) {
  const spawn = options.spawn ?? (spawnSync as unknown as GuardedGitSpawn)
  const layout = workTree === null ? null : resolveGitLayout(workTree, options)
  if (workTree !== null && (layout === null || !pinCommonDir(layout))) {
    return {status: null, stdout: '', stderr: `git layout of ${workTree} is not one the host can vouch for`}
  }

  const env = guardedGitEnv(layout, options)
  const spawnOptions = {
    encoding: 'utf8' as const,
    env,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    killSignal: 'SIGTERM' as const,
    ...(layout ? {cwd: layout.workTree} : {}),
    ...(options.maxBuffer ? {maxBuffer: options.maxBuffer} : {}),
  }
  const binary = options.binary ?? 'git'
  const network = options.network ? networkGitConfigArgs(options.credentialHelper ?? null) : []

  // The network commands of the host name `origin`, pinned above; a local command also reads the named drivers.
  let named: string[] = []
  if (layout && !options.network) {
    const listed = spawn(binary, [...GUARDED_GIT_CONFIG_ARGS, 'config', '--null', '--name-only', '--list'], spawnOptions)
    if (listed.status !== 0) return {status: listed.status, stdout: '', stderr: listed.stderr ?? ''}
    const overrides = namedProgramOverrides((listed.stdout ?? '').split('\0').filter(Boolean))
    if (overrides === null) return {status: null, stdout: '', stderr: 'git config holds a key the host cannot override'}
    named = overrides
  }

  return {spawn, binary, argv: [...GUARDED_GIT_CONFIG_ARGS, ...network, ...named, ...args], spawnOptions}
}
