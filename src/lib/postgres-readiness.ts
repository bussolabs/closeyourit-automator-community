import {createHash} from 'node:crypto'
import * as fs from 'node:fs'
import path from 'node:path'

import {execInProcessGroup, type ToolsExec} from './repo-tools'
import {runGuardedGit} from './ticket-repo-guard'
import {redactSecrets} from './secret-redaction'
import {probeLocalDatabase, type LocalDatabase} from './tester'

// CYAU-366 — a Rails project that uses PostgreSQL needs, on the machine, PostgreSQL 17 with pgvector, the role of
// the program user with CREATEDB and `vector` in template1. Without it the machine took the ticket and every test
// failed. Now, before asking for work on such a project, the machine runs a READ-ONLY check; when it fails the
// queue is not asked and the reason reaches the machine page through the preflight stop.
//
// The setup itself needs the administrator. Two ways, and the boundary is the point:
//  - MANUAL, always: a person runs the fixed script with their own sudo. `automator doctor` prints the command;
//  - AUTOMATIC, only if a person granted it: the administrator copied the script to PROTECTED_SETUP_SCRIPT and wrote
//    the sudoers rule SUDOERS_RULE_FILE for it. The program NEVER writes either of them. Before using it the
//    program checks owner, permissions, content digest and that sudo asks no password; then runs it with no
//    argument and no environment, at most once per start, with a 20-minute limit.
// Ticket sessions never reach sudo: the guardrails refuse it, and the attempt happens only here, before the claim.

export const POSTGRES_MAJOR = 17
export const DATABASE_ROLE = 'automator'
export const PROTECTED_SETUP_SCRIPT = '/opt/closeyourit-automator/postgres-setup'
export const SUDOERS_RULE_FILE = '/etc/sudoers.d/closeyourit-automator-postgres'
/** The copy in the program folder: for whoever installs, never run by the program itself. */
export const BUNDLED_SETUP_SCRIPT = path.resolve(__dirname, '..', '..', 'assets', 'postgres', 'postgres-setup.sh')
export const SETUP_TIMEOUT_MS = 20 * 60_000
const CHECK_TIMEOUT_MS = 15_000
const GIT_TIMEOUT_MS = 30_000
const DATABASE_CONFIG = 'config/database.yml'
const MAIN_REFS = ['origin/HEAD', 'origin/main']
/** `adapter: postgresql` (or postgis, or an ERB default naming it), or a `url:` with a postgres scheme. */
const USES_POSTGRES = /^\s*adapter:[^#\n]*\bpostg(?:res(?:ql)?|is)\b|^\s*url:[^#\n]*\bpostg(?:res(?:ql)?|is)(?:\+\w+)?:\/\//imu
/** The only directories sudo and psql are looked up in: never the service PATH. */
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin'

export interface PostgresReadiness {
  ready: boolean
  /** What is missing, in plain words: empty when ready. */
  missing: string[]
  version: number | null
  /** The server found by the database lookup, as the Tester reports it. */
  server: string
}

export interface PostgresCheckIo {
  database(): Promise<LocalDatabase>
  exec: ToolsExec
}

const defaultCheckIo: PostgresCheckIo = {database: () => probeLocalDatabase(), exec: execInProcessGroup}

function firstLine(text: string): string {
  return redactSecrets(text.trim().split('\n')[0] ?? '').slice(0, 200)
}

/**
 * The four conditions, with ONE local connection that changes nothing: the server answers, it is version 17, the
 * role exists with CREATEDB, template1 has `vector`. The connection is the role's own (peer, on the socket the
 * Tester's lookup found), to template1, so the extension read is template1's.
 */
export async function checkPostgresReady(io: PostgresCheckIo = defaultCheckIo): Promise<PostgresReadiness> {
  const database = await io.database()
  if (!database.available || !database.socketDir) {
    return {ready: false, missing: [`PostgreSQL server unavailable (${database.detail})`], version: null, server: database.detail}
  }
  const query = 'select current_setting(\'server_version_num\'), ' +
    'coalesce((select rolcreatedb from pg_roles where rolname = current_user), false), ' +
    'exists(select 1 from pg_extension where extname = \'vector\')'
  const ran = await io.exec('psql', [
    '-X', '-w', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1',
    '-h', database.socketDir, ...(database.port ? ['-p', String(database.port)] : []),
    '-U', DATABASE_ROLE, '-d', 'template1', '-c', query,
  ], {env: {PATH: SYSTEM_PATH, LANG: 'C', LC_ALL: 'C', PGCONNECT_TIMEOUT: '5', PGPASSFILE: '/dev/null'}, timeoutMs: CHECK_TIMEOUT_MS})
  if (ran.code !== 0) {
    const error = ran.stderr
    const missing = /role "[^"]+" does not exist/u.test(error)
      ? `missing database role ${DATABASE_ROLE}`
      : /Peer authentication failed/u.test(error)
      ? `system user cannot connect as ${DATABASE_ROLE} (peer authentication failed)`
      : /ENOENT|not found|No such file/u.test(error) || ran.code === 127
      ? 'psql is not installed'
      : `database check failed: ${firstLine(error) || `psql exited ${ran.code}`}`
    return {ready: false, missing: [missing], version: null, server: database.detail}
  }
  const [versionNum, createdb, vector] = ran.stdout.trim().split('|')
  const version = Number.isInteger(Number(versionNum)) ? Math.floor(Number(versionNum) / 10_000) : null
  const missing: string[] = []
  if (version !== POSTGRES_MAJOR) missing.push(`server version is ${version ?? 'unknown'}, expected ${POSTGRES_MAJOR}`)
  if (createdb !== 't') missing.push(`role ${DATABASE_ROLE} lacks CREATEDB`)
  if (vector !== 't') missing.push('vector extension missing in template1')
  return {ready: missing.length === 0, missing, version, server: database.detail}
}

/**
 * Does the project use PostgreSQL? Read from its database configuration on the main branch of the local checkout,
 * never from a ticket branch. No checkout, no file or no PostgreSQL in it → false: the queue is not stopped.
 */
export async function projectUsesPostgres(repoPath: string | undefined, exec?: ToolsExec): Promise<boolean> {
  if (!repoPath || !fs.existsSync(repoPath)) return false
  for (const ref of MAIN_REFS) {
    const args = ['show', `${ref}:${DATABASE_CONFIG}`]
    const shown = exec
      ? await exec('git', ['-C', repoPath, ...args], {timeoutMs: GIT_TIMEOUT_MS})
      : runGuardedGit(args, repoPath, {timeoutMs: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024})
    if (('status' in shown ? shown.status : shown.code) === 0) return USES_POSTGRES.test(shown.stdout)
  }
  return false
}

export interface ProtectedScriptIo {
  lstat(file: string): fs.Stats | undefined
  read(file: string): Buffer | undefined
  exec: ToolsExec
}

const defaultScriptIo: ProtectedScriptIo = {
  lstat(file) {
    try {
      return fs.lstatSync(file)
    } catch {
      return undefined
    }
  },
  read(file) {
    try {
      return fs.readFileSync(file)
    } catch {
      return undefined
    }
  },
  exec: execInProcessGroup,
}

export type ProtectedScriptCheck = {usable: true} | {usable: false; installed: boolean; detail: string}

const sha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex')

/** Owned by root and writable by nobody else: a file or folder anyone else can change would hand them root. */
function rootOnly(stat: fs.Stats): boolean {
  return stat.uid === 0 && (stat.mode & 0o022) === 0
}

/**
 * May the program run the protected script? Every condition, before every use: a regular file (no link) owned by
 * root, not writable by group or others, executable; the same for its folder and every folder above; its digest
 * equal to the copy of THIS version; sudo grants it with no password (`-n -l` lists, it runs nothing).
 */
export async function verifyProtectedScript(
  io: ProtectedScriptIo = defaultScriptIo,
  expected: () => Buffer | undefined = () => defaultScriptIo.read(BUNDLED_SETUP_SCRIPT),
): Promise<ProtectedScriptCheck> {
  const stat = io.lstat(PROTECTED_SETUP_SCRIPT)
  if (!stat) return {usable: false, installed: false, detail: `protected script ${PROTECTED_SETUP_SCRIPT} not installed: automatic setup not granted`}
  const refuse = (detail: string): ProtectedScriptCheck => ({usable: false, installed: true, detail: `protected script not used: ${detail}`})
  if (!stat.isFile() || stat.isSymbolicLink()) return refuse(`${PROTECTED_SETUP_SCRIPT} is not a regular file`)
  if (!rootOnly(stat)) return refuse(`${PROTECTED_SETUP_SCRIPT} must belong to root and not be writable by others`)
  if ((stat.mode & 0o111) === 0) return refuse(`${PROTECTED_SETUP_SCRIPT} is not executable`)
  for (let dir = path.dirname(PROTECTED_SETUP_SCRIPT); ; dir = path.dirname(dir)) {
    const parent = io.lstat(dir)
    if (!parent || !parent.isDirectory() || parent.isSymbolicLink() || !rootOnly(parent)) {
      return refuse(`directory ${dir} must belong to root and not be writable by others`)
    }
    if (dir === path.dirname(dir)) break
  }
  const body = io.read(PROTECTED_SETUP_SCRIPT)
  const bundled = expected()
  if (!body || !bundled) return refuse('cannot verify digest')
  if (sha256(body) !== sha256(bundled)) return refuse('digest differs from the bundled script, update required')
  const allowed = await io.exec('sudo', ['-n', '-l', PROTECTED_SETUP_SCRIPT], {env: {PATH: SYSTEM_PATH}, timeoutMs: CHECK_TIMEOUT_MS})
  if (allowed.code !== 0) return refuse(`sudo requires authorization (rule ${SUDOERS_RULE_FILE})`)
  return {usable: true}
}

/**
 * The protected script through sudo: no argument, no environment beyond the system PATH, 20 minutes, whole group.
 * The program may not be allowed to signal what runs as root: past the limit it stops waiting all the same, and the
 * script bounds its own installs.
 */
export async function runProtectedScript(
  exec: ToolsExec = execInProcessGroup, signal?: AbortSignal, limitMs: number = SETUP_TIMEOUT_MS,
): Promise<{ok: boolean; detail: string}> {
  let timer: NodeJS.Timeout | undefined
  const gaveUp = new Promise<{code: number; stdout: string; stderr: string}>((resolve) => {
    timer = setTimeout(() => resolve({code: 1, stdout: '', stderr: `exceeded the limit of ${Math.round(limitMs / 60_000)} minutes`}), limitMs + 30_000)
    timer.unref()
  })
  const ran = await Promise.race([
    exec('sudo', ['-n', PROTECTED_SETUP_SCRIPT], {env: {PATH: SYSTEM_PATH}, timeoutMs: limitMs, signal}),
    gaveUp,
  ]).finally(() => clearTimeout(timer))
  if (ran.code === 0) return {ok: true, detail: 'automatic setup complete'}
  const tail = redactSecrets(ran.stderr.trim().split('\n').slice(-2).join(' ')).slice(0, 300)
  return {ok: false, detail: `automatic setup failed: ${tail || `exit ${ran.code}`}`}
}

/** The command a person runs by hand: the protected copy when it is there and sound, otherwise the program's own. */
export function manualSetupCommand(protectedUsable: boolean): string {
  return protectedUsable ? `sudo ${PROTECTED_SETUP_SCRIPT}` : `sudo sh ${BUNDLED_SETUP_SCRIPT}`
}

/**
 * What an administrator types to grant the automatic way, or to refresh the protected copy after an update. Shown,
 * never run: the rule is checked by visudo before it is saved, and names only the script with no argument.
 */
export function grantSetupCommands(): string[] {
  return [
    `sudo install -d -o root -g root -m 0755 ${path.dirname(PROTECTED_SETUP_SCRIPT)}`,
    `sudo install -o root -g root -m 0755 ${BUNDLED_SETUP_SCRIPT} ${PROTECTED_SETUP_SCRIPT}`,
    `sudo visudo -f ${SUDOERS_RULE_FILE}   # one line: ${DATABASE_ROLE} ALL=(root) NOPASSWD: ${PROTECTED_SETUP_SCRIPT} ""`,
  ]
}

/** The system name from os-release, as the setup script reads it. */
export function readOperatingSystem(read: (file: string) => string | undefined = (file) => defaultScriptIo.read(file)?.toString()): string {
  const release = read('/etc/os-release')
  if (!release) return 'unknown'
  const field = (name: string): string | undefined => release.match(new RegExp(`^${name}=(.*)$`, 'mu'))?.[1]?.replace(/^"|"$/gu, '')
  return field('PRETTY_NAME') ?? ([field('ID'), field('VERSION_ID')].filter(Boolean).join(' ') || 'unknown')
}

export interface PostgresReport {
  system: string
  database: PostgresReadiness
  protectedScript: ProtectedScriptCheck
  manualCommand: string
  grantCommands: string[]
}

/** For `automator doctor`: the system, the quick check, the protected script and the commands. Reads only. */
export async function postgresReport(
  deps: {check?: () => Promise<PostgresReadiness>; verifyScript?: () => Promise<ProtectedScriptCheck>; system?: () => string} = {},
): Promise<PostgresReport> {
  const [database, protectedScript] = await Promise.all([
    (deps.check ?? (() => checkPostgresReady()))(),
    (deps.verifyScript ?? (() => verifyProtectedScript()))(),
  ])
  return {
    system: (deps.system ?? readOperatingSystem)(),
    database,
    protectedScript,
    manualCommand: manualSetupCommand(protectedScript.usable),
    grantCommands: grantSetupCommands(),
  }
}

export interface DatabaseGateDeps {
  usesPostgres(repoPath: string | undefined): Promise<boolean>
  check(): Promise<PostgresReadiness>
  verifyScript(): Promise<ProtectedScriptCheck>
  runScript(): Promise<{ok: boolean; detail: string}>
}

/** The single attempt of this start, shared by every queue and every claimer of the process. */
export interface SetupAttemptState {
  attempt?: Promise<{ok: boolean; detail: string}>
}

const processSetupAttempt: SetupAttemptState = {}

export type DatabaseGate = (repoPath: string | undefined) => Promise<{ready: true} | {ready: false; detail: string}>

/**
 * Before the claim of a queue. Not a PostgreSQL project → ready, nothing checked. The quick check runs at every
 * request, so a setup done by hand counts at the next one. The protected script is tried only when the check
 * fails, it passes verification, and it was not tried yet in this start; a verification that fails is said, and
 * nothing runs.
 */
export function makeDatabaseGate(deps: Partial<DatabaseGateDeps> = {}, state: SetupAttemptState = processSetupAttempt): DatabaseGate {
  const usesPostgres = deps.usesPostgres ?? ((repoPath) => projectUsesPostgres(repoPath))
  const check = deps.check ?? (() => checkPostgresReady())
  const verifyScript = deps.verifyScript ?? (() => verifyProtectedScript())
  const runScript = deps.runScript ?? (() => runProtectedScript())
  return async (repoPath) => {
    if (!(await usesPostgres(repoPath))) return {ready: true}
    let readiness = await check()
    if (readiness.ready) return {ready: true}
    const script = await verifyScript()
    let automatic: string
    if (!script.usable) {
      automatic = script.detail
    } else if (state.attempt) {
      const shared = await state.attempt
      if (shared.ok && (await check()).ready) return {ready: true}
      automatic = `${shared.detail}; no retry until restart`
    } else {
      state.attempt = runScript()
      const outcome = await state.attempt
      readiness = await check()
      if (readiness.ready) return {ready: true}
      automatic = outcome.ok ? 'automatic setup finished but the check still fails' : outcome.detail
    }
    return {
      ready: false,
      detail: `PostgreSQL not ready: ${readiness.missing.join('; ')}. ${automatic}. ` +
        `Manual setup: ${manualSetupCommand(script.usable)}`,
    }
  }
}
