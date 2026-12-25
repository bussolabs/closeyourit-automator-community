import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {repositoriesDir, worktreesDir} from './paths'
import {normalizeGitHubRemote, readGitHubAliases} from './discover'
import {allocateWorktreeAttempt, peekWorktreeAttempt} from './worktree-attempts'
import {isTrustedBaseCommit} from './state'
import {automatorGitIdentityEnv} from './git-identity'
import {runGuardedGit, TRUSTED_UPLOAD_PACK, type GuardedGitSpawn} from './ticket-repo-guard'
import {AutomatorError, ErrorCodes} from '../errors/error-codes'

// Management of checkouts and worktrees in an Automator directory (CYAU-11). The automator does NOT work in the
// operator's personal repositories: it keeps its own checkouts in `repositories/<owner>/<repo>` and an
// ISOLATED worktree for each attempt on a ticket in `worktrees/<project>/<ticket>-<attempt>` (CYAU-281). The
// checkout is cloned only if missing and reused otherwise; every NEW attempt gets a NEW folder, with a number that
// never comes back, started from the ticket branch with the work already committed. The folder of the previous
// attempt only lets go of the branch (detached HEAD): its files stay exactly as they were. Only the same attempt
// resumed (an approved delivery, a phase interrupted by a restart) continues in its recorded folder. Alignment protects unsaved files and backs up
// conflicting commits before aligning with the remote. Failed safety checks stop recovery.

// Segments that, used as a path component (`path.join(base, seg)`), would climb up or mutate the
// prototype. The sources (project key, ticket, owner/repo) come from the server or the git remote WITHOUT
// runtime validation → defence in depth at the entry, like `discover.isUnsafeKey`.
const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set(['', '.', '..', '__proto__', 'prototype', 'constructor'])

/** true if `seg` is a single safe path component: not empty, not `.`/`..`, without separators/null, not hostile. */
export function isSafeSegment(seg: string): boolean {
  return !UNSAFE_SEGMENTS.has(seg) && !/[/\\\0]/.test(seg)
}

function requireSafe(seg: string, kind: string): string {
  if (!isSafeSegment(seg)) {
    throw new AutomatorError(ErrorCodes.Workspace.unsafeSegment, `Segmento di path non sicuro (${kind}): "${seg}"`, 2)
  }

  return seg
}

/** Splits `owner/repo` into the two segments, validating them. Rejects anything that is not exactly two safe segments. */
export function splitRepo(fullName: string): {owner: string; repo: string} {
  const parts = fullName.split('/')
  if (parts.length !== 2) {
    throw new AutomatorError(ErrorCodes.Workspace.unsafeSegment, `Repo non valido (atteso owner/repo): "${fullName}"`, 2)
  }

  return {owner: requireSafe(parts[0], 'owner'), repo: requireSafe(parts[1], 'repo')}
}

/** Path of the managed checkout for `owner/repo`: `<repositoriesDir>/<owner>/<repo>`. */
export function repositoryPath(fullName: string, base: string = repositoriesDir()): string {
  const {owner, repo} = splitRepo(fullName)
  return path.join(base, owner, repo)
}

/**
 * Path of the isolated worktree of a ticket attempt: `<worktreesDir>/<project>/<ticket>-<attempt>`. Without an
 * attempt, the single folder `<ticket>` of the releases before CYAU-281.
 */
export function worktreePath(projectKey: string, ticket: string, base: string = worktreesDir(), attempt?: number): string {
  const folder = requireSafe(ticket, 'ticket')
  if (attempt === undefined) return path.join(base, requireSafe(projectKey, 'project'), folder)
  if (!Number.isSafeInteger(attempt) || attempt < 1) {
    throw new AutomatorError(ErrorCodes.Workspace.unsafeSegment, `Invalid attempt number: ${attempt}`, 2)
  }
  return path.join(base, requireSafe(projectKey, 'project'), `${folder}-${attempt}`)
}

/**
 * Which attempt of the ticket a folder is: its number, 0 for the pre-CYAU-281 folder `<ticket>`, null when the
 * folder is not one of this ticket's under `base` — the only folders an attempt may continue in or take over from.
 */
export function ticketWorktreeAttempt(projectKey: string, ticket: string, folder: string, base: string = worktreesDir()): number | null {
  const parent = path.resolve(base, requireSafe(projectKey, 'project'))
  const resolved = path.resolve(folder)
  if (path.dirname(resolved) !== parent && !sameRealPath(path.dirname(resolved), parent)) return null
  const name = path.basename(resolved)
  const code = requireSafe(ticket, 'ticket')
  if (name === code) return 0
  if (!name.startsWith(`${code}-`)) return null
  const suffix = name.slice(code.length + 1)
  return /^[1-9]\d*$/.test(suffix) && Number.isSafeInteger(Number(suffix)) ? Number(suffix) : null
}

/** Git reports folders by their real path, which may differ from a base reached through a symlink. */
function sameRealPath(left: string, right: string): boolean {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right)
  } catch {
    return false
  }
}

/**
 * The folder of the ticket's LATEST attempt on disk (CYAU-281), for the manual commands that used to derive it from
 * the code alone. No numbered folder → the pre-CYAU-281 `<ticket>` path, as before.
 */
export function latestTicketWorktree(projectKey: string, ticket: string, base: string = worktreesDir()): string {
  const parent = path.join(base, requireSafe(projectKey, 'project'))
  let entries: string[]
  try {
    entries = fs.readdirSync(parent)
  } catch {
    entries = []
  }
  let latest = 0
  for (const entry of entries) {
    const attempt = ticketWorktreeAttempt(projectKey, ticket, path.join(parent, entry), base)
    if (attempt !== null && attempt > latest) latest = attempt
  }
  return worktreePath(projectKey, ticket, base, latest > 0 ? latest : undefined)
}

/** Worktree branch for a ticket: `ticket/<ticket>` (consistent with the guard-branch-push guardrail). */
export function ticketBranch(ticket: string): string {
  return `ticket/${requireSafe(ticket, 'ticket')}`
}

/** Clone URL derived from `owner/repo` (GitHub HTTPS). The caller can provide an explicit URL (SSH/mirror). */
export function cloneUrl(fullName: string): string {
  const {owner, repo} = splitRepo(fullName)
  return `https://github.com/${owner}/${repo}.git`
}

function comparableExplicitRemote(url: string): string {
  const trimmed = url.trim().replace(/\/$/, '')
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed
}

/** Compares the observed remote with the canonical full_name or, for explicit non-GitHub mirrors, with the requested URL. */
export function remoteMatches(
  observedUrl: string,
  expectedFullName: string,
  explicitUrl?: string,
  githubHosts: ReadonlySet<string> = new Set(),
): boolean {
  const observedRepo = normalizeGitHubRemote(observedUrl, githubHosts)
  const expectedRepo = expectedFullName.trim().toLowerCase()
  if (explicitUrl === undefined) return observedRepo === expectedRepo

  const explicitRepo = normalizeGitHubRemote(explicitUrl, githubHosts)
  if (explicitRepo !== null) return explicitRepo === expectedRepo && observedRepo === expectedRepo

  return observedRepo === null && comparableExplicitRemote(observedUrl) === comparableExplicitRemote(explicitUrl)
}

/** true if one of the two paths is (or contains) the other — the relation to forbid between repository and worktree. */
export function isNested(a: string, b: string): boolean {
  const ra = path.resolve(a)
  const rb = path.resolve(b)
  if (ra === rb) return true
  const contains = (parent: string, child: string): boolean => {
    const rel = path.relative(parent, child)
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
  }

  return contains(ra, rb) || contains(rb, ra)
}

/** Observed state of the two managed paths (existence + whether they are git checkouts). */
export interface WorkspaceState {
  repoExists: boolean
  repoIsGit: boolean
  worktreeExists: boolean
  worktreeIsGit: boolean
}

/** What the alignment of the ticket branch with its GitHub copy did (see `WorkspaceGit.alignTicketBranch`). */
export type BranchAlignment = 'no-remote' | 'up-to-date' | 'ahead' | 'fast-forwarded' | 'rebased' | 'merged' | 'reset-to-remote'

export type RepoAction = 'clone' | 'reuse'
export type WorktreeAction = 'add' | 'reuse'

export interface WorkspacePlan {
  repoAction: RepoAction
  worktreeAction: WorktreeAction
}

/**
 * Decides the plan from the observed state: clones the repo if missing / reuses if already a checkout; adds the worktree
 * if missing / reuses if already present. A path OCCUPIED by something that is not a git checkout is an error: it
 * is not overwritten (it could contain the operator's work). A `fresh` folder — a new attempt (CYAU-281) — is never
 * reused: anything already there belongs to another attempt. Pure and deterministic.
 */
export function planWorkspace(state: WorkspaceState, fresh = false): WorkspacePlan {
  if (state.repoExists && !state.repoIsGit) {
    throw new AutomatorError(ErrorCodes.Workspace.occupied, 'Il path del repository è occupato da una directory non-git: non la sovrascrivo', 1)
  }

  if (state.worktreeExists && !state.worktreeIsGit) {
    throw new AutomatorError(ErrorCodes.Workspace.occupied, 'Il path del worktree è occupato da una directory non-git: non la sovrascrivo', 1)
  }

  if (fresh && state.worktreeExists) {
    throw new AutomatorError(ErrorCodes.Workspace.occupied, 'The new attempt folder already exists and cannot be reused', 1)
  }

  return {
    repoAction: state.repoExists ? 'reuse' : 'clone',
    worktreeAction: state.worktreeExists ? 'reuse' : 'add',
  }
}

// git/fs probes: isolated behind an interface to test the orchestration with a fake git (or with real
// git on temporary local repos). Every mutating method (clone/addWorktree) throws on failure.
export interface WorkspaceGit {
  /** Absolute path of `gh` for the credential helper, null when missing; `resolveGhBinary` when not given. */
  ghBinary?(): string | null
  exists(p: string): boolean
  isGitCheckout(p: string): boolean
  clone(url: string, dest: string): void
  hasBranch(repoDir: string, branch: string): boolean
  /** Updates the remote-tracking refs. Does not touch worktrees, index or local branches. */
  fetchOrigin(repoDir: string): void
  /** Default branch of the remote in the form `origin/<name>`; null if not resolvable. */
  defaultRemoteBranch(repoDir: string): string | null
  /**
   * CYAU-311 — the commit the REMOTE names for `ref` (`origin/<name>` or `origin/HEAD`), asked to the server directly
   * and never read from the local remote-tracking ref, which an agent session can write. Accepted only when that
   * commit is already present locally; null when the server does not answer, names nothing or names a missing commit.
   */
  remoteCommit(repoDir: string, ref: string): string | null
  addWorktree(repoDir: string, worktreeDir: string, branch: string, createBranch: boolean, startPoint?: string): void
  /**
   * Aligns the checked-out ticket branch with `origin/<branch>` as last fetched (CYAU-270): fast-forward when only
   * behind, untouched when ahead, local commits replayed on top of the remote ones when both moved (joined with a
   * merge commit instead when they contain a merge, whose own changes a replay would drop). Never drops local work:
   * on a conflict, or uncommitted changes in the way, it undoes everything and throws `diverged`. Uncommitted changes
   * include the files never saved that GitHub's copy would bring in under the same name, or where it needs a folder
   * (CYAU-320), ignored ones too;
   * a working tree whose state cannot be read is never taken for a clean one.
   */
  alignTicketBranch(worktreeDir: string, branch: string): BranchAlignment
  /** Raw origin URL; null if missing/not queryable. */
  remoteUrl(checkoutDir: string): string | null
  /** Authoritative registration of worktreeDir in the expected repository. */
  worktreeInfo(repoDir: string, worktreeDir: string): {branch: string | null; detached: boolean} | null
  /** Current symbolic branch; null for detached HEAD or error. */
  currentBranch(worktreeDir: string): string | null
  /** Folders registered in the repository that have `branch` checked out (git allows one at a time). */
  branchHolders(repoDir: string, branch: string): string[]
  /**
   * Whether a live process works inside `dir` (its working directory is there): a session, or the VM client that
   * runs one. Fail-closed: when it cannot be told, the folder counts as in use.
   */
  folderInUse(dir: string): boolean
  /** Moves the folder off its branch to a detached HEAD on the same commit: files, index and changes stay as they are. */
  detachWorktree(worktreeDir: string): void
  /** Forgets the registrations of worktree folders that no longer exist on disk (metadata only). */
  pruneWorktrees(repoDir: string): void
  /**
   * Writes a key in the repository's LOCAL config (`.git/config`). Used for the settings that
   * must survive into the agent session, where `GIT_CONFIG_GLOBAL` is emptied (executor.ts) and
   * `~/.gitconfig` is therefore invisible: the local config is the only one git still reads.
   */
  setLocalConfig(repoDir: string, key: string, value: string): void
  /** Value of a key in the local config, or null if missing. */
  localConfig(repoDir: string, key: string): string | null
  /**
   * Writes/updates the managed ignore block in the repository's `.git/info/exclude` (local to the gitdir,
   * NEVER the tracked `.gitignore` of the target repo). Idempotent. Prevents the output of a dependency-install
   * that ended up in the worktree (bundle/npm/pip…) from being staged by `git add`/`git add -A` (CYAU-142). It also applies to
   * the worktrees because `info/exclude` lives in the repository's COMMON gitdir.
   */
  ensureManagedIgnore(repoDir: string): void
  /** CYAU-373 — trusts the mise config of the ticket worktree, so mise-installed tools (gh) start there. Best-effort. */
  trustToolConfig?(worktreeDir: string): void
}

export interface PrepareInput {
  fullName: string // owner/repo
  projectKey: string
  ticket: string
  url?: string // explicit clone URL (default: cloneUrl(fullName))
  branch?: string // worktree branch (default: ticketBranch(ticket))
  reposBase?: string // override of the repositories base (test)
  worktreesBase?: string // override of the worktrees base (test)
  githubHosts?: ReadonlySet<string> // already resolved GitHub SSH aliases (test/integration)
  /**
   * CYAU-281 — an existing folder of this ticket to CONTINUE in: the same attempt resumed, and every check after
   * the preparation. Missing = a NEW attempt, in a new folder with the next number of the ticket.
   */
  worktree?: string
  attemptsDir?: string // override of the attempt number registry (test)
  /**
   * CYAU-311 — the trusted base ref (`origin/<default>`): when given, the server is asked for its commit after the
   * fetch, and a new ticket branch starts from a confirmed commit instead of the local ref.
   */
  base?: string
  /** CYAU-311 — the trusted base commit already kept in the run record: it wins over a new answer of the server. */
  pinnedBase?: string | null
}

export interface PrepareResult {
  repoPath: string
  worktreePath: string
  branch: string
  repoAction: RepoAction
  worktreeAction: WorktreeAction
  /**
   * CYAU-311 — the base commit the server confirmed during THIS preparation; null when the fetch or the question
   * failed (no new trusted point is born). Absent when no `base` was asked for, and on a mere inspection.
   */
  confirmedBase?: string | null
}

/**
 * The folder an input points at (CYAU-281): the recorded one to continue in, or the next attempt's — only looked at
 * (`reserve` false: inspection, dry run) or reserved in the ticket's registry (`reserve` true: preparation).
 */
function attemptFolder(input: PrepareInput, git: WorkspaceGit, reserve: boolean): {path: string; fresh: boolean} {
  const base = input.worktreesBase ?? worktreesDir()
  if (input.worktree !== undefined) {
    if (ticketWorktreeAttempt(input.projectKey, input.ticket, input.worktree, base) === null) {
      throw new AutomatorError(
        ErrorCodes.Workspace.mismatch,
        `Cannot resume ${input.ticket} outside its own worktree`,
        1,
      )
    }

    return {path: path.resolve(input.worktree), fresh: false}
  }

  // A number whose folder is already on disk is skipped: whatever is there belongs to another attempt.
  const taken = (attempt: number): boolean => git.exists(worktreePath(input.projectKey, input.ticket, base, attempt))
  const attempt = reserve
    ? allocateWorktreeAttempt(input.projectKey, input.ticket, taken, input.attemptsDir)
    : peekWorktreeAttempt(input.projectKey, input.ticket, taken, input.attemptsDir)
  return {path: worktreePath(input.projectKey, input.ticket, base, attempt), fresh: true}
}

/** Inspects and validates what would be done, without creating, resetting or cleaning any path. */
export function inspectWorkspace(input: PrepareInput, git: WorkspaceGit = defaultWorkspaceGit()): PrepareResult {
  return inspectFolder(input, git, attemptFolder(input, git, false))
}

function inspectFolder(input: PrepareInput, git: WorkspaceGit, folder: {path: string; fresh: boolean}): PrepareResult {
  const repoPath = repositoryPath(input.fullName, input.reposBase)
  const wtPath = folder.path
  const branch = input.branch ?? ticketBranch(input.ticket)

  if (isNested(repoPath, wtPath)) {
    throw new AutomatorError(ErrorCodes.Workspace.nested, `Worktree e repository si annidano (${wtPath} vs ${repoPath}): layout non valido`, 1)
  }

  const plan = planWorkspace({
    repoExists: git.exists(repoPath),
    repoIsGit: git.isGitCheckout(repoPath),
    worktreeExists: git.exists(wtPath),
    worktreeIsGit: git.isGitCheckout(wtPath),
  }, folder.fresh)

  if (!folder.fresh && plan.worktreeAction === 'add') {
    // Continuing means the same attempt: its folder must still be there, never silently recreated.
    throw new AutomatorError(ErrorCodes.Workspace.mismatch, `Cannot resume because the recorded worktree no longer exists`, 1)
  }

  if (plan.repoAction === 'reuse') {
    const remote = git.remoteUrl(repoPath)
    const aliases = input.githubHosts ?? readGitHubAliases()
    if (remote === null || !remoteMatches(remote, input.fullName, input.url, aliases)) {
      throw new AutomatorError(
        ErrorCodes.Workspace.mismatch,
        `Il checkout esistente in ${repoPath} non appartiene al repository atteso ${input.fullName}: riuso rifiutato`,
        1,
      )
    }
  }

  if (plan.worktreeAction === 'reuse') {
    const registered = git.worktreeInfo(repoPath, wtPath)
    const current = git.currentBranch(wtPath)
    if (registered === null || registered.detached || registered.branch !== branch || current !== branch) {
      throw new AutomatorError(
        ErrorCodes.Workspace.mismatch,
        `Il checkout esistente in ${wtPath} non è il worktree del branch atteso ${branch}: riuso rifiutato`,
        1,
      )
    }
  }

  return {repoPath, worktreePath: wtPath, branch, repoAction: plan.repoAction, worktreeAction: plan.worktreeAction}
}

/**
 * Prepares the managed checkout and the isolated worktree of a ticket attempt. Clones the repo only if missing.
 * Without `worktree` it reserves the next attempt number and creates its NEW folder (CYAU-281); with it, it
 * continues in that existing folder. Only sandbox placeholders are cleared on reuse. Rejects layouts in which worktree and repository
 * nest. Returns the ready paths and what was done.
 */
export function prepareWorkspace(input: PrepareInput, git: WorkspaceGit = defaultWorkspaceGit()): PrepareResult {
  const inspected = inspectFolder(input, git, attemptFolder(input, git, true))
  const {repoPath, worktreePath: wtPath, branch} = inspected

  if (inspected.repoAction === 'clone') git.clone(input.url ?? cloneUrl(input.fullName), repoPath)
  removeStaleGitLocks(repoPath)
  const fetched = fetchTolerant(repoPath, git)
  // CYAU-311 — after a failed fetch the server is not asked: a failed update must not give birth to a new trusted point.
  const confirmedBase = input.base === undefined ? undefined : (fetched ? confirmRemoteCommit(repoPath, input.base, git) : null)
  if (inspected.worktreeAction === 'add') {
    const startPoint = input.base === undefined
      ? undefined
      : () => trustedStartPoint(input.pinnedBase, confirmedBase ?? null, repoPath)
    createTicketWorktree(repoPath, wtPath, branch, git, {projectKey: input.projectKey, ticket: input.ticket, base: input.worktreesBase ?? worktreesDir()}, startPoint)
  }
  // CYAU-367 — a resumed worktree may hold the sandbox leftovers of earlier rounds: the agent starts without them.
  if (inspected.worktreeAction === 'reuse') removeSandboxPlaceholders(wtPath)
  // Every attempt, resumed or not, starts from the branch as GitHub has it (CYAU-270), see `alignTicketBranch`.
  git.alignTicketBranch(wtPath, branch)
  // CYAU-373 — without it gh (a mise shim) refuses to start in the worktree and the staging release cannot read the checks.
  try {
    git.trustToolConfig?.(wtPath)
  } catch {
    // Best-effort: a missing mise leaves the worktree as it was.
  }
  ensurePushableRepo(repoPath, git)
  // The output of a dependency-install must never be stageable (CYAU-142): managed ignore in the gitdir,
  // always (re)applied — idempotent, additive, never destructive — so a repo cloned before the fix receives it on reuse.
  git.ensureManagedIgnore(repoPath)

  return confirmedBase === undefined ? inspected : {...inspected, confirmedBase}
}

/** The server's answer, kept only when it is a full commit id: anything else counts as no answer. */
function confirmRemoteCommit(repoPath: string, base: string, git: WorkspaceGit): string | null {
  try {
    const commit = git.remoteCommit(repoPath, base)
    return isTrustedBaseCommit(commit) ? commit : null
  } catch {
    return null
  }
}

/**
 * CYAU-311 — a new ticket branch starts from the trusted base commit (the one kept in the run record, otherwise the
 * one the server just confirmed), never from the local `origin/<default>`, which a session on the same repository
 * can move. Without either the branch is not created: it would start from a point a session may have chosen.
 */
function trustedStartPoint(pinned: string | null | undefined, confirmed: string | null, repoPath: string): string {
  const startPoint = isTrustedBaseCommit(pinned) ? pinned : confirmed
  if (startPoint === null) {
    throw new AutomatorError(
      ErrorCodes.Workspace.untrustedBase,
      `Il server del codice non ha confermato il commit del ramo principale per ${repoPath}: il branch del ticket non nasce dalla copia locale`,
      1,
    )
  }

  return startPoint
}

/**
 * Updates the remote-tracking refs before every attempt — the default branch a new ticket branch starts from
 * and the GitHub copy of a resumed one (CYAU-270: it used to happen only for new branches, so a branch updated
 * by someone else on GitHub was reviewed stale and the push was refused). Tolerant: if the network does not
 * answer, falling back to slightly old remote-tracking refs is still vastly better than nothing, and blocking
 * every piece of work for a blip would be worse than the disease.
 */
function fetchTolerant(repoPath: string, git: WorkspaceGit): boolean {
  try {
    git.fetchOrigin(repoPath)
    return true
  } catch {
    // Deliberately swallowed: continue with the remote-tracking refs already present (see above). The caller learns
    // it all the same, so no new trusted base commit is confirmed on top of a failed update (CYAU-311).
    return false
  }
}

/**
 * The ticket branch starts from the REMOTE default branch, updated now.
 *
 * `git worktree add -b <branch> <dir>` without a starting point uses the repository HEAD, which in the reference
 * clone is the LOCAL `main` — and nobody advances that one. There was not even a fetch in
 * here: the remote-tracking refs were updated only by chance, when someone else fetched inside
 * a session. On a project that releases several times a day the copy slides behind by itself: at the
 * time of discovery the local `main` was four days and 165 commits behind the real one, and
 * realigning it by hand is not enough — after a single release it is already behind again.
 *
 * What it implies: the assistant decides looking at an old snapshot. It does not see the work done in the
 * meantime, it may redo it, and the comparison of its proposal with the main branch becomes unreadable
 * (445 files and 16,891 deletions for a piece of work that changed 4). The final release stays correct,
 * because the merge is built on `origin/main`: the damage is all upstream, in the context.
 *
 * Fail-closed on the default branch: without it, we would silently fall back to exactly the behaviour that
 * this function exists to remove. The fetch (`fetchTolerant`, run before this) instead is tolerant.
 */
function createTicketWorktree(
  repoPath: string,
  wtPath: string,
  branch: string,
  git: WorkspaceGit,
  owner: {projectKey: string; ticket: string; base: string},
  trustedStart?: () => string,
): void {
  const createBranch = !git.hasBranch(repoPath, branch)
  if (!createBranch) {
    // The branch already exists (a previous attempt): the new folder starts from it, with the work committed on it.
    // The starting point does not apply, the alignment follows.
    releaseBranch(repoPath, branch, git, owner)
    git.addWorktree(repoPath, wtPath, branch, false)
    return
  }

  // CYAU-311 — with a trusted base the local ref is never read: it is the one a session can move.
  const startPoint = trustedStart ? trustedStart() : git.defaultRemoteBranch(repoPath)
  if (!startPoint) {
    throw new AutomatorError(
      ErrorCodes.Workspace.gitFailed,
      `Branch di default del remoto non risolvibile in ${repoPath}: il branch del ticket nascerebbe da un HEAD arbitrario`,
      1,
    )
  }

  git.addWorktree(repoPath, wtPath, branch, true, startPoint)
}

/**
 * Git lets a branch live in one folder at a time, and the ticket branch stays one (the pull request is tied to it).
 * The folders of previous attempts therefore let go of it — detached HEAD on the same commit — and keep every file,
 * committed or not, exactly as it was (CYAU-281). Everything is checked before anything moves: a folder that is
 * not this ticket's is not touched, and one where a session still works stops the new attempt instead of pulling
 * the branch from under it.
 */
function releaseBranch(
  repoPath: string,
  branch: string,
  git: WorkspaceGit,
  owner: {projectKey: string; ticket: string; base: string},
): void {
  // The new folder does not exist yet: if git still lists it, it is a stale registration, forgotten below.
  const holders = git.branchHolders(repoPath, branch)
  const present = holders.filter((holder) => git.exists(holder))
  for (const holder of present) {
    if (ticketWorktreeAttempt(owner.projectKey, owner.ticket, holder, owner.base) === null) {
      throw new AutomatorError(
        ErrorCodes.Workspace.mismatch,
        `Branch ${branch} is in use outside this ticket workspace`,
        1,
      )
    }

    if (git.folderInUse(holder)) {
      throw new AutomatorError(
        ErrorCodes.Workspace.busy,
        `Branch ${branch} is still in use by another session`,
        1,
      )
    }
  }

  // A folder deleted by hand stays registered and would keep the branch: only its registration is forgotten.
  if (present.length < holders.length) git.pruneWorktrees(repoPath)
  for (const holder of present) git.detachWorktree(holder)
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export interface FolderProbeOptions {
  platform?: NodeJS.Platform
  /** Root of the process table on Linux (test). */
  procRoot?: string
  spawn?: GitSpawnSync
}

/**
 * Whether a live process has its working directory inside `dir` (CYAU-281). Agent sessions run there, and with VM
 * containment the host-side client that runs them does too. On Linux the process table is read directly; elsewhere
 * `lsof` lists the working directories. Fail-closed: a table that cannot be read counts as "in use", because the
 * cost of a wrong "free" is a session losing its branch. A folder that no longer exists has nobody inside.
 */
export function folderHasLiveProcesses(dir: string, options: FolderProbeOptions = {}): boolean {
  let target: string
  try {
    target = fs.realpathSync(dir)
  } catch {
    return false
  }

  if ((options.platform ?? process.platform) === 'linux') {
    const procRoot = options.procRoot ?? '/proc'
    let entries: string[]
    try {
      entries = fs.readdirSync(procRoot)
    } catch {
      return true
    }

    for (const entry of entries) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
      let cwd: string
      try {
        cwd = fs.readlinkSync(path.join(procRoot, entry, 'cwd'))
      } catch {
        continue // ended in the meantime, or another user's process: not a session of ours
      }

      if (isInside(target, cwd.replace(/ \(deleted\)$/, ''))) return true
    }

    return false
  }

  const spawn = options.spawn ?? (spawnSync as unknown as GitSpawnSync)
  const listed = spawn('lsof', ['-n', '-P', '-w', '-d', 'cwd', '-F', 'n'], {encoding: 'utf8', env: process.env, timeout: GIT_TIMEOUT_MS})
  const stdout = listed.stdout ?? ''
  if (listed.status !== 0 && stdout.trim() === '') return true
  return stdout.split('\n').some((line) => line.startsWith('n') && isInside(target, line.slice(1)))
}

/**
 * The credential helper and the HTTP buffer in the LOCAL config of the managed repository.
 *
 * Why the global config is not enough: the executor empties `GIT_CONFIG_GLOBAL` in agent sessions
 * (`DANGEROUS_ENV`), so `~/.gitconfig` — where `gh auth setup-git` writes its helper — is invisible
 * in there. The agent implemented, committed and then could not publish: "git push has no working
 * credential", with the delivery lost and the ticket put back in the queue to redo everything. The local config is the only one
 * git still reads, and it is written HERE, outside the sandbox, where the credentials are already in place.
 *
 * It is not a loosening of the isolation: the session gains no access to `~/.gitconfig` nor to other
 * operator secrets — only the repository that must publish knows how to authenticate, for its own host.
 *
 * `http.postBuffer` at 512 MB fixes `unable to rewind rpc post data` / `RPC failed` on large pushes:
 * on a branch with many objects the push failed halfway, and the work stayed unpublished.
 *
 * Idempotent: it does not rewrite a value already present, so a different choice made by hand survives.
 */
const PUSH_CONFIG: ReadonlyArray<readonly [string, (git: WorkspaceGit) => string | null]> = [
  ['credential.https://github.com.helper', (git) => {
    const gh = git.ghBinary ? git.ghBinary() : resolveGhBinary()
    return gh ? `!${gh} auth git-credential` : null
  }],
  ['http.postBuffer', () => String(512 * 1024 * 1024)],
]

/**
 * ABSOLUTE and real path of `gh`. The agent session PATH does not contain the shim dir, so a helper
 * written as `!gh auth git-credential` dies with `gh: not found` and git falls back to "could not read Username"
 * — indistinguishable from a missing credential. The path is resolved HERE, outside the sandbox, where `gh` exists.
 *
 * `realpath` is not enough with mise: its shims are symlinks to the mise binary itself, so following
 * them wrote `!mise auth git-credential`, a helper that answers nothing. When the link does not end
 * in `gh`, mise is asked for the installed binary; if that fails too, null (no helper beats a broken one).
 */
export function resolveGhBinary(spawn: typeof spawnSync = spawnSync): string | null {
  const which = spawn('sh', ['-lc', 'command -v gh'], {encoding: 'utf8'})
  const found = (which.stdout ?? '').trim()
  if (which.status !== 0 || found.length === 0) return null
  const real = spawn('readlink', ['-f', found], {encoding: 'utf8'})
  const resolved = (real.stdout ?? '').trim() || found
  if (path.basename(resolved) === 'gh') return resolved
  const viaMise = spawn('mise', ['which', 'gh'], {encoding: 'utf8'})
  const installed = (viaMise.stdout ?? '').trim()
  return viaMise.status === 0 && path.basename(installed) === 'gh' ? installed : null
}

/**
 * CYAU-323 — the credential helper the host's own network commands use, chosen here and passed on the command line:
 * the one in the repository config is ignored, because a session can rewrite it. null when `gh` is not found.
 */
export function trustedCredentialHelper(): string | null {
  const gh = resolveGhBinary()
  return gh ? `!${gh} auth git-credential` : null
}

// The helper older releases wrote by following the mise shim (see resolveGhBinary): ours, and broken.
const BROKEN_MISE_HELPER = /^!\S*\/mise auth git-credential$/

function ensurePushableRepo(repoPath: string, git: WorkspaceGit): void {
  for (const [key, compute] of PUSH_CONFIG) {
    const current = git.localConfig(repoPath, key)
    if (current !== null && !BROKEN_MISE_HELPER.test(current)) continue
    const value = compute(git)
    // `gh` unresolvable: leave the repository as is instead of writing a broken helper, which
    // would mask the failure behind a missing-credentials error.
    if (value !== null) git.setLocalConfig(repoPath, key, value)
  }
}

/**
 * Output patterns of dependency-installs that must NEVER end up in a commit (CYAU-142).
 *
 * A piece of work ran a `bundle install` with a path inside the worktree and staged 15,608 files /
 * 372 MB: removing them afterwards is not enough — the blobs stay in the history and the push drops halfway through the transfer,
 * repeatedly. These patterns live in the managed repository's `.git/info/exclude`, so `git add`/
 * `git add -A` no longer stages them.
 *
 * ONLY unambiguous tool-output names, NEVER directories that a real project could version as
 * source: generic names (`/gems/`, `/specifications/`, `/extensions/`, `/cache/`) are avoided because
 * `info/exclude` ignores every UNTRACKED file under a matching name — a legitimate new file inside an
 * already versioned directory with the same name would disappear from `git add -A`. The non-idiomatic bundler layout (gems at the root)
 * and any other abnormal output stay covered by the changeset gate at commit (§Delivery, CYAU-142).
 * `info/exclude` applies to all the worktrees (common gitdir) and never touches the target's tracked `.gitignore`.
 * CYAU-359 — the review's temporary gitdir writes this same list (and only this one) in its own `info/exclude`.
 */
export const MANAGED_IGNORE_PATTERNS: readonly string[] = [
  '/.bundle/',
  '/vendor/bundle/',
  '/.yardoc/',
  '*.gem',
  'node_modules/',
  '/.venv/',
  '__pycache__/',
  // CYAU-298 — the ticket's images the machine downloads for the session (`ticket-images.ts`): never part of the work.
  '/.closeyourit-images/',
]
/**
 * CYAU-367 — the paths the agent's command sandbox masks inside the worktree. On some hosts its mount points
 * survive the session as EMPTY, READ-ONLY regular files: never work, but untracked, so the review refuses the whole
 * job (`review-execution.ts`). Hiding them from the review would hide a real file with the same name too: they
 * are deleted instead, see `removeSandboxPlaceholders`. A new sandbox that leaves other names is still refused by the
 * review with its usual message: then this list grows.
 */
export const SANDBOX_PLACEHOLDER_PATHS: readonly string[] = [
  '.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshrc', '.zprofile', '.zshenv', '.zlogin',
  '.gitconfig', '.gitmodules', '.ripgreprc', '.mcp.json', '.idea', '.vscode',
  '.claude/agents', '.claude/commands', '.claude/hooks', '.claude/launch.json', '.claude/loop.md',
  '.claude/output-styles', '.claude/routines', '.claude/scheduled_tasks.json', '.claude/settings.json',
  '.claude/settings.local.json', '.claude/skills', '.claude/workflows',
]

/** A sandbox leftover: a regular file (lstat, never a link or a folder), empty and without any write bit. */
function looksLikePlaceholder(worktree: string, relative: string): boolean {
  try {
    // `.claude` must itself be a real folder: a link would make lstat look outside the worktree.
    const parent = path.dirname(relative)
    if (parent !== '.' && !fs.lstatSync(path.join(worktree, parent)).isDirectory()) return false
    const stats = fs.lstatSync(path.join(worktree, relative))
    return stats.isFile() && stats.size === 0 && (stats.mode & 0o222) === 0
  } catch {
    return false
  }
}

/**
 * CYAU-367 — deletes the sandbox leftovers from a worktree, before every review snapshot and when an existing worktree
 * is resumed. A path goes only when ALL hold: one of `SANDBOX_PLACEHOLDER_PATHS`, a regular file (never a link or a
 * folder), empty, without write bits, and not tracked by Git. When Git cannot say what is tracked nothing is deleted.
 * Best-effort, never throws: a file that cannot be deleted stays, and the review reports it as today. Returns the
 * paths deleted.
 */
export function removeSandboxPlaceholders(worktree: string): string[] {
  const candidates = SANDBOX_PLACEHOLDER_PATHS.filter((relative) => looksLikePlaceholder(worktree, relative))
  if (candidates.length === 0) return []
  const listed = spawnSync('git', ['-C', worktree, 'ls-files', '-z', '--', ...candidates.map((relative) => `:(literal)${relative}`)], {
    encoding: 'utf8', timeout: 30_000, env: {...process.env, GIT_TERMINAL_PROMPT: '0'},
  })
  if (listed.error || listed.status !== 0) return []
  const tracked = new Set(listed.stdout.split('\0').filter(Boolean))
  const removed: string[] = []
  for (const relative of candidates) {
    if (tracked.has(relative)) continue
    try {
      fs.unlinkSync(path.join(worktree, relative))
      removed.push(relative)
    } catch {
      // Left in place: the review names it as an untracked file, as before.
    }
  }
  return removed
}

/** The locks git takes on the whole repository: shared by every worktree of the reference clone. */
const REPOSITORY_GIT_LOCKS = ['index.lock', 'HEAD.lock', 'packed-refs.lock', 'config.lock', 'shallow.lock'] as const
/** Far past GIT_TIMEOUT_MS: no git command of a machine holds a lock this long, only one killed mid-way. */
const STALE_GIT_LOCK_MS = 30 * 60 * 1000

/**
 * A git command killed by a timeout or a restart leaves its lock in the reference clone, and from then on every
 * fetch and branch of that repository fails on that machine (pi-21: `packed-refs.lock` from 2 Dec to 11 Dec). Locks
 * older than STALE_GIT_LOCK_MS are deleted before the fetch. Never throws; returns the names deleted.
 */
export function removeStaleGitLocks(repoPath: string, now: number = Date.now()): string[] {
  const gitDir = path.join(repoPath, '.git')
  const removed: string[] = []
  for (const name of REPOSITORY_GIT_LOCKS) {
    const file = path.join(gitDir, name)
    try {
      const stats = fs.lstatSync(file)
      if (!stats.isFile() || now - stats.mtimeMs < STALE_GIT_LOCK_MS) continue
      fs.unlinkSync(file)
      removed.push(name)
    } catch {
      // Missing or not deletable: the fetch reports it as before.
    }
  }
  return removed
}

const MANAGED_IGNORE_BEGIN ='# >>> closeyourit-automator (CYAU-142) — dependency install output, non committare >>>'
const MANAGED_IGNORE_END = '# <<< closeyourit-automator (CYAU-142) <<<'

/** Trusted setup outputs must not enter ticket commits. Append-only keeps concurrent declarations intact. */
export function excludeSetupDirectories(repoPath: string, directories: string[]): void {
  if (directories.length === 0) return
  const result = runGuardedGit(['rev-parse', '--git-path', 'info/exclude'], repoPath, {repository: repoPath})
  if (result.status !== 0 || !result.stdout.trim()) throw new Error('Cannot exclude repository setup outputs')
  const raw = result.stdout.trim()
  const file = path.resolve(repoPath, raw)
  fs.mkdirSync(path.dirname(file), {recursive: true})
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : []
  const added = directories.map((dir) => `/${dir}/`).filter((pattern) => !existing.includes(pattern))
  if (added.length) fs.appendFileSync(file, `\n${added.join('\n')}\n`)
}

/**
 * Composes the content of `info/exclude` with the managed block, PRESERVING what the user wrote BEFORE
 * the marker. Idempotent: an already identical block → `changed:false`. Robust to corrupt/duplicate markers:
 * replaces from the FIRST start marker to the LAST end marker (or to end of file if it is missing entirely),
 * so a truncated block neither accumulates a second marker nor, on the later repair, swallows the lines
 * between the two (bug observed in review). The managed zone hosts no user rules: those go before
 * the marker and stay intact. Pure → merge testable without a filesystem.
 */
export function composeManagedIgnore(existing: string | null): {content: string; changed: boolean} {
  const block = [MANAGED_IGNORE_BEGIN, ...MANAGED_IGNORE_PATTERNS, MANAGED_IGNORE_END].join('\n')
  const current = existing ?? ''
  const begin = current.indexOf(MANAGED_IGNORE_BEGIN)
  if (begin >= 0) {
    const lastEnd = current.lastIndexOf(MANAGED_IGNORE_END)
    const cut = lastEnd >= begin ? lastEnd + MANAGED_IGNORE_END.length : current.length
    let rebuilt = `${current.slice(0, begin)}${block}${current.slice(cut)}`
    if (!rebuilt.endsWith('\n')) rebuilt += '\n'
    return {content: rebuilt, changed: rebuilt !== current}
  }
  if (current === '') return {content: `${block}\n`, changed: true}
  return {content: `${current}${current.endsWith('\n') ? '' : '\n'}${block}\n`, changed: true}
}

/**
 * The test seam: the shape of `spawnSync` reduced to what is needed here. Injecting it allows verifying
 * that every command starts with a time cap and without interactive prompts, without touching the real network.
 */
export type GitSpawnSync = GuardedGitSpawn

/**
 * These commands are SYNCHRONOUS and some (clone, fetchOrigin, defaultRemoteBranch) talk to the network inside
 * the daemon beat: without a cap, a remote that accepts the connection and then goes silent also stops heartbeat
 * and lease renewal, forever. The timeout kills the process and the caller sees a failed command, which
 * it handles as it already handles errors.
 */
const GIT_TIMEOUT_MS = 120_000


function parseWorktreeInfo(raw: string, expectedPath: string): {branch: string | null; detached: boolean} | null {
  const canonicalExpected = fs.realpathSync(expectedPath)
  for (const record of raw.split('\0\0')) {
    const fields = record.split('\0')
    const worktree = fields.find((field) => field.startsWith('worktree '))?.slice('worktree '.length)
    if (worktree === undefined) continue
    let canonicalWorktree: string
    try {
      canonicalWorktree = fs.realpathSync(worktree)
    } catch {
      continue
    }
    if (canonicalWorktree !== canonicalExpected) continue
    const branchRef = fields.find((field) => field.startsWith('branch '))?.slice('branch '.length) ?? null
    return {
      branch: branchRef?.startsWith('refs/heads/') ? branchRef.slice('refs/heads/'.length) : null,
      detached: fields.includes('detached') || branchRef === null,
    }
  }
  return null
}

/** Folders of `worktree list --porcelain -z` that have `branch` checked out. */
export function parseBranchHolders(raw: string, branch: string): string[] {
  const holders: string[] = []
  for (const record of raw.split('\0\0')) {
    const fields = record.split('\0')
    const worktree = fields.find((field) => field.startsWith('worktree '))?.slice('worktree '.length)
    if (worktree !== undefined && fields.includes(`branch refs/heads/${branch}`)) holders.push(worktree)
  }
  return holders
}

/**
 * Real git/fs probes (node:fs + git via spawnSync, argv array = no shell). A checkout is one if it has
 * `.git` (a directory in the clone, a file in worktrees). clone/addWorktree create the parent dirs and throw
 * `AutomatorError` on failure (git stderr in the message).
 *
 * CYAU-323 — every command goes through the host's guard (`runGuardedGit`): directories named by the host, no system
 * or user config, the program keys pinned, a clean environment. The ones that talk to the remote also carry the host's
 * credential helper, resolved once per instance; `GIT_TERMINAL_PROMPT=0` makes a missing credential fail at once.
 */
export function defaultWorkspaceGit(
  spawn: GitSpawnSync = spawnSync as unknown as GitSpawnSync,
  timeoutMs: number = GIT_TIMEOUT_MS,
  credentialHelper: () => string | null = trustedCredentialHelper,
): WorkspaceGit {
  let helper: {value: string | null} | undefined
  const runGit = (dir: string | null, args: string[], network = false): {ok: boolean; stdout: string; stderr: string} => {
    if (network && helper === undefined) helper = {value: credentialHelper()}
    const res = runGuardedGit(args, dir, {
      spawn,
      timeoutMs,
      network,
      credentialHelper: helper?.value ?? null,
      env: automatorGitIdentityEnv(),
    })
    return {ok: res.status === 0, stdout: res.stdout, stderr: res.stderr}
  }

  return {
    exists(p) {
      return fs.existsSync(p)
    },
    isGitCheckout(p) {
      // `.git` is a directory in a clone, a file in a worktree: both count as a checkout.
      return fs.existsSync(path.join(p, '.git'))
    },
    clone(url, dest) {
      fs.mkdirSync(path.dirname(dest), {recursive: true})
      // `--` separates the options from the operands: a url/dest starting with `-` is NEVER taken for a flag.
      const r = runGit(null, ['clone', '--', url, dest], true)
      if (!r.ok) throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `git clone fallito: ${r.stderr.trim() || url}`, 1)
    },
    hasBranch(repoDir, branch) {
      // The ref is namespaced (`refs/heads/…`) → never interpretable as an option even with anomalous branches.
      return runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok
    },
    fetchOrigin(repoDir) {
      // Only refs and objects: worktrees, index and local branches stay intact.
      const r = runGit(repoDir, ['fetch', TRUSTED_UPLOAD_PACK, 'origin', '--tags', '--prune'], true)
      if (!r.ok) throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `git fetch fallito: ${r.stderr.trim()}`, 1)
    },
    defaultRemoteBranch(repoDir) {
      // `refs/remotes/origin/HEAD` is written by `git clone`; if missing (old clone, or removed by a
      // prune) it is rebuilt by querying the remote once, instead of guessing "main". The question is an `ls-remote`
      // and not `remote set-head --auto`, which has no way to override the upload program the config names (CYAU-323).
      const read = () => runGit(repoDir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      let r = read()
      if (!r.ok) {
        const head = runGit(repoDir, ['ls-remote', TRUSTED_UPLOAD_PACK, '--symref', 'origin', 'HEAD'], true)
        const name = head.ok ? /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(head.stdout)?.[1] : undefined
        if (name && runGit(repoDir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`]).ok) {
          runGit(repoDir, ['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${name}`])
        }
        r = read()
      }
      const ref = r.ok ? r.stdout.trim() : ''
      return ref === '' ? null : ref
    },
    remoteCommit(repoDir, ref) {
      // `origin/HEAD` is the remote's HEAD, `origin/<name>` one of its branches: nothing else is a base to ask about.
      if (!ref.startsWith('origin/') || ref.length === 'origin/'.length) return null
      const name = ref.slice('origin/'.length)
      const wanted = name === 'HEAD' ? 'HEAD' : `refs/heads/${name}`
      // Same cap as every other network command (GIT_TIMEOUT_MS): a server that goes silent is a failed question.
      const answer = runGit(repoDir, ['ls-remote', TRUSTED_UPLOAD_PACK, 'origin', wanted], true)
      if (!answer.ok) return null
      // `ls-remote` matches patterns by their tail: only the exact name counts, and only once.
      const matches = answer.stdout.split('\n').map((line) => line.split('\t')).filter((fields) => fields[1]?.trim() === wanted)
      const commit = matches.length === 1 ? matches[0][0].trim() : ''
      if (!isTrustedBaseCommit(commit)) return null
      // Trusted only once the commit itself is here: nothing can start from, or be compared with, a missing object.
      return runGit(repoDir, ['cat-file', '-e', `${commit}^{commit}`]).ok ? commit : null
    },
    addWorktree(repoDir, worktreeDir, branch, createBranch, startPoint) {
      fs.mkdirSync(path.dirname(worktreeDir), {recursive: true})
      // `--` isolates the path (and the commit-ish) from the options; `-b <branch>` stays before the separator.
      // The starting point follows the path, as in the signature `git worktree add <path> [<commit-ish>]`.
      // `--no-track`: starting from `origin/main` would record it as the upstream, a write that needs the
      // repository config lock. Two tickets prepared at once on one host raced for it and the loser was left
      // with a branch and no worktree. Nothing reads that upstream: the delivery pushes with `--set-upstream`.
      const args = createBranch
        ? ['worktree', 'add', '--no-track', '-b', branch, '--', worktreeDir, ...(startPoint ? [startPoint] : [])]
        : ['worktree', 'add', '--', worktreeDir, branch]
      const r = runGit(repoDir, args)
      if (!r.ok) throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `git worktree add fallito: ${r.stderr.trim() || branch}`, 1)
    },
    alignTicketBranch(worktreeDir, branch) {
      // The remote ref is namespaced, so an anomalous branch name is never taken for a flag.
      const remote = `refs/remotes/origin/${branch}`
      const inWorktree = (args: string[]) => runGit(worktreeDir, args)
      const diverged = (reason: string, detail: string, unchanged = true) => new AutomatorError(
        ErrorCodes.Workspace.diverged,
        `Cannot align branch ${branch} with GitHub: ${reason}${detail ? ` (${detail.split('\n')[0]})` : ''}. ${unchanged ? 'The local copy remains unchanged.' : 'Inspect the local copy before retrying.'}`,
        1,
      )

      // The local commits and GitHub's do not combine. GitHub's copy is what was delivered and reviewed; the local
      // commits come from an attempt that never delivered them. They are kept in a backup ref (nothing is lost, and
      // GitHub is never rewritten), and the branch starts again from GitHub's copy, so the next attempt can work
      // instead of stopping on a conflict nobody asked for.
      const followRemote = (): BranchAlignment => {
        checkSafety(true)
        const backup = `refs/automator-backup/${branch}/${Date.now()}`
        const saved = inWorktree(['update-ref', backup, 'HEAD'])
        if (!saved.ok) throw diverged('local and remote commits conflict and the local backup failed', saved.stderr.trim())
        const reset = inWorktree(['reset', '--hard', '--quiet', remote])
        if (!reset.ok) throw diverged('local and remote commits conflict and restoring the remote copy failed', reset.stderr.trim(), false)
        return 'reset-to-remote'
      }

      // Never published (or the fetch never saw it): nothing to align with.
      if (!inWorktree(['rev-parse', '--verify', '--quiet', `${remote}^{commit}`]).ok) return 'no-remote'

      if (inWorktree(['merge-base', '--is-ancestor', remote, 'HEAD']).ok) {
        const head = inWorktree(['rev-parse', 'HEAD']).stdout.trim()
        return head === inWorktree(['rev-parse', remote]).stdout.trim() ? 'up-to-date' : 'ahead'
      }

      const read = (args: string[], label: string): string => {
        const result = inWorktree(args)
        if (!result.ok) throw diverged(`cannot read ${label}`, result.stderr.trim())
        return result.stdout
      }
      const paths = (output: string): string[] => output.split('\0').filter(Boolean)
      const checkSafety = (requireClean: boolean): void => {
        const status = read(['status', '--porcelain', '--untracked-files=no'], 'working tree status')
        if (requireClean && status.trim() !== '') throw diverged('working tree has unsaved tracked changes', '')
        const targets = paths(read(['ls-tree', '-r', '--name-only', '-z', remote], 'remote files'))
        // Replay can create and then delete a path absent from both final trees. Include every local
        // commit's changed paths, not just the net diff. Merge parents are inspected separately.
        const commits = read(['rev-list', `${remote}..HEAD`], 'local history').trim().split('\n').filter(Boolean)
        for (const commit of commits) {
          targets.push(...paths(read(['diff-tree', '--root', '-m', '-r', '--no-commit-id', '--name-only',
            '--no-renames', '-z', commit], 'intermediate paths')))
        }
        // Collapse untracked directories, including ignored dependency trees, instead of filling the
        // subprocess buffer with every installed file. Descend only where a target shares a directory;
        // sharing a directory alone is not a collision. NUL separators preserve unusual names.
        const pending = ['']
        while (pending.length > 0) {
          const prefix = pending.pop()!
          let entries: string[]
          if (prefix === '') {
            entries = paths(read(['ls-files', '--others', '--directory', '--no-empty-directory', '-z'], 'untracked files'))
          } else {
            // Git collapsed this wholly untracked directory. Inspect only its immediate children,
            // never following symlinks or expanding unrelated dependency subtrees.
            try {
              entries = fs.readdirSync(path.join(worktreeDir, prefix), {withFileTypes: true})
                .map(entry => entry.name + (entry.isDirectory() ? '/' : ''))
            } catch {
              throw diverged(`cannot read untracked directory: ${JSON.stringify(prefix)}`, '')
            }
          }
          for (const entry of entries) {
            const directory = entry.endsWith('/')
            const file = prefix + (directory ? entry.slice(0, -1) : entry)
            const replaced = targets.some(target => file === target || file.startsWith(`${target}/`))
            const containsTarget = targets.some(target => target.startsWith(`${file}/`))
            if (replaced || (!directory && containsTarget)) {
              throw diverged(`unsaved file could be replaced: ${JSON.stringify(file)}`, '')
            }
            if (directory && containsTarget) pending.push(`${file}/`)
          }
        }
      }

      checkSafety(false)

      if (inWorktree(['merge-base', '--is-ancestor', 'HEAD', remote]).ok) {
        // Uncommitted changes survive a fast-forward; git refuses it, touching nothing, only if they are in the way.
        // `--no-autostash` overrides `merge.autoStash`: stashing them would let the move succeed with conflicted files.
        const ff = inWorktree(['merge', '--ff-only', '--no-autostash', '--quiet', remote])
        if (!ff.ok) throw diverged('fast-forward would touch unsaved working tree changes', ff.stderr.trim())
        return 'fast-forwarded'
      }

      // Both sides have new commits: the local ones are replayed on top of GitHub's. Rewriting with uncommitted
      // changes around could lose them, so the attempt stops instead of stashing them away.
      // A status that cannot be read says nothing about the working tree: it is never taken for a clean one.
      const status = inWorktree(['status', '--porcelain', '--untracked-files=no'])
      if (!status.ok) throw diverged('cannot read working tree status', status.stderr.trim())
      if (status.stdout.trim() !== '') {
        throw diverged('both copies have new commits and the working tree has unsaved changes', '')
      }

      // A replay drops merge commits, and with them whatever only they carry (a conflict resolution, an edit made
      // while merging): a local history with a merge is joined to GitHub's with a merge commit, rewriting nothing.
      if (read(['rev-list', '--merges', '--max-count=1', `${remote}..HEAD`], 'local merges').trim() !== '') {
        const merge = inWorktree(['merge', '--no-ff', '--no-edit', '--no-autostash', '--quiet', remote])
        if (!merge.ok) {
          const abort = inWorktree(['merge', '--abort'])
          if (!abort.ok) throw diverged('merge abort failed; recovery stopped', abort.stderr.trim(), false)
          return followRemote()
        }

        return 'merged'
      }

      const rebase = inWorktree(['rebase', '--no-autostash', '--quiet', remote])
      if (!rebase.ok) {
        // Conflict (or anything else): undo first, so nothing half-applied is left around.
        const abort = inWorktree(['rebase', '--abort'])
        if (!abort.ok) throw diverged('rebase abort failed; recovery stopped', abort.stderr.trim(), false)
        return followRemote()
      }

      return 'rebased'
    },
    remoteUrl(checkoutDir) {
      const result = runGit(checkoutDir, ['remote', 'get-url', 'origin'])
      const remote = result.stdout.trim()
      return result.ok && remote.length > 0 ? remote : null
    },
    worktreeInfo(repoDir, worktreeDir) {
      const result = runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'])
      return result.ok ? parseWorktreeInfo(result.stdout, worktreeDir) : null
    },
    currentBranch(worktreeDir) {
      const result = runGit(worktreeDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      const branch = result.stdout.trim()
      return result.ok && branch.length > 0 ? branch : null
    },
    branchHolders(repoDir, branch) {
      const result = runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'])
      if (!result.ok) throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `git worktree list failed`, 1)
      return parseBranchHolders(result.stdout, branch)
    },
    folderInUse(dir) {
      return folderHasLiveProcesses(dir, {spawn})
    },
    detachWorktree(worktreeDir) {
      // Only HEAD moves, onto its own commit: files, index and an open merge stay as they are. CYAU-384 — `checkout
      // --detach` refuses a folder left in the middle of a merge, and the branch stayed taken for every later attempt.
      const r = runGit(worktreeDir, ['update-ref', '--no-deref', 'HEAD', 'HEAD'])
      if (!r.ok) {
        throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `Could not detach the previous worktree: ${r.stderr.trim()}`, 1)
      }
    },
    pruneWorktrees(repoDir) {
      const r = runGit(repoDir, ['worktree', 'prune'])
      if (!r.ok) throw new AutomatorError(ErrorCodes.Workspace.gitFailed, `Could not prune stale worktree metadata`, 1)
    },
    setLocalConfig(repoDir, key, value) {
      runGit(repoDir, ['config', '--local', key, value])
    },
    localConfig(repoDir, key) {
      const result = runGit(repoDir, ['config', '--local', '--get', key])
      const value = result.stdout.trim()
      return result.ok && value.length > 0 ? value : null
    },
    trustToolConfig(worktreeDir) {
      trustMiseConfig(worktreeDir)
    },
    ensureManagedIgnore(repoDir) {
      // `rev-parse --git-path info/exclude` resolves the correct path even for non-standard layouts; for a
      // clone it is `<repoDir>/.git/info/exclude`, common to all worktrees. Best-effort like `fetchOrigin`: a
      // non-queryable repo must not make the preparation fail (prepareWorkspace would already fail elsewhere).
      const resolved = runGit(repoDir, ['rev-parse', '--git-path', 'info/exclude'])
      if (!resolved.ok) return
      const raw = resolved.stdout.trim()
      if (raw === '') return
      const excludePath = path.isAbsolute(raw) ? raw : path.join(repoDir, raw)
      let existing: string | null = null
      try {
        existing = fs.readFileSync(excludePath, 'utf8')
      } catch {
        existing = null
      }
      const {content, changed} = composeManagedIgnore(existing)
      if (!changed) return
      const dir = path.dirname(excludePath)
      fs.mkdirSync(dir, {recursive: true})
      // Atomic write (unique temp + rename): an interruption halfway never leaves a truncated `info/exclude`
      // — which on the next repair would risk swallowing the user rules between the markers.
      const tmp = path.join(dir, `.exclude.${process.pid}.${randomUUID()}.tmp`)
      try {
        fs.writeFileSync(tmp, content)
        fs.renameSync(tmp, excludePath)
      } finally {
        fs.rmSync(tmp, {force: true})
      }
    },
  }
}

const MISE_CONFIG_FILES = ['mise.toml', '.mise.toml', '.tool-versions']

/** Trusts every mise config file in a checkout (no shell, argv array). */
export function trustMiseConfig(dir: string): void {
  for (const name of MISE_CONFIG_FILES) {
    const file = path.join(dir, name)
    if (fs.existsSync(file)) spawnSync('mise', ['trust', '--quiet', file], {encoding: 'utf8'})
  }
}
