import {DEFAULT_API} from './client'
import {hasOperationalHostIdentity, type Secrets} from './config'
import {type FetchFn} from './heartbeat'
import {type ExecutionPhase} from './phase-profile'

/**
 * CYAU-248 — the GitHub token for one ticket session: minted by the server for the ticket's repository only,
 * valid one hour (the phase cap). It replaces the operator's permanent token, which the sandbox may not read.
 * Asked outside the sandbox with the host token, once per session. Any failure gives no token: the session
 * still runs, and the push fails as before instead of the session not starting.
 */
export type GithubTokenFetcher = (ticket: string, phase?: ExecutionPhase) => Promise<SessionGithubTokens | undefined>

/** The ticket's token, plus the read-only ci-templates token when the server serves one (CYRA-1356). */
export type SessionGithubTokens = {githubToken: string; ciTemplatesToken?: string}

type Level = 'read' | 'write'
type PermissionTable = Readonly<Record<string, Level>>

// CI results are readable in every phase: a rework must see why the pull request's checks failed (CYRA-1061).
// `metadata: read` is added by GitHub to every installation token.
const READ_ONLY: PermissionTable = Object.freeze({metadata: 'read', contents: 'read', checks: 'read', statuses: 'read', actions: 'read'})
const DELIVERS: PermissionTable = Object.freeze({...READ_ONLY, contents: 'write', pull_requests: 'write'})

/**
 * CYAU-325 — the most a session of each phase may receive. Autopilot pushes its ticket branch and opens the
 * pull request; the closers merge it and push the tag. Which of them may pass the main-branch rule is up to
 * GitHub, not to this table. A token declaring anything more never reaches the session. One place on purpose:
 * a permission the server adds legitimately is allowed here, and nowhere else.
 */
export const PHASE_GITHUB_PERMISSIONS: Readonly<Record<ExecutionPhase, PermissionTable>> = Object.freeze({
  triage: READ_ONLY,
  planner: READ_ONLY,
  autopilot: DELIVERS,
  closer_staging: DELIVERS,
  closer_production: DELIVERS,
})

const LEVELS: readonly string[] = ['read', 'write', 'admin']

/** The declared permissions beyond the phase's row, as `name:level`. Without a phase the read-only row applies. */
export function excessGithubPermissions(declared: Record<string, unknown>, phase?: ExecutionPhase): string[] {
  const allowed = phase ? PHASE_GITHUB_PERMISSIONS[phase] : READ_ONLY
  return Object.entries(declared)
    .filter(([name, level]) => {
      const max = Object.hasOwn(allowed, name) ? LEVELS.indexOf(allowed[name]) : -1
      const got = typeof level === 'string' ? LEVELS.indexOf(level) : -1
      // An unknown level cannot be measured: it counts as more than allowed.
      return got === -1 || got > max
    })
    .map(([name, level]) => `${name}:${typeof level === 'string' ? level : '?'}`)
    .sort()
}

const REQUEST_TIMEOUT_MS = 15_000
// GitHub's installation tokens are ~390 characters with `.` and `-` today; only the prefix is stable.
const INSTALLATION_TOKEN = /^ghs_[A-Za-z0-9_.-]{20,1024}$/
// CYRA-1356 — a fine-grained personal access token, read-only on ci-templates.
const CI_TEMPLATES_TOKEN = /^github_pat_[A-Za-z0-9_]{20,255}$/

function sessionTokens(token: string, data: {ci_templates?: unknown} | undefined): SessionGithubTokens {
  const ci = data?.ci_templates as {token?: unknown} | null | undefined
  const ciToken = ci && typeof ci === 'object' ? ci.token : undefined
  return typeof ciToken === 'string' && CI_TEMPLATES_TOKEN.test(ciToken)
    ? {githubToken: token, ciTemplatesToken: ciToken}
    : {githubToken: token}
}

export function makeGithubTokenFetcher(
  secrets: Secrets,
  opts: {fetchFn?: FetchFn; log: (line: string) => void},
): GithubTokenFetcher {
  const fetchFn = opts.fetchFn ?? globalThis.fetch
  return async (ticket, phase) => {
    if (!secrets.sync || !hasOperationalHostIdentity(secrets)) return undefined
    try {
      const res = await fetchFn(`${secrets.sync.apiUrl ?? DEFAULT_API}/api/v1/agent_host/github_token`, {
        method: 'POST',
        headers: {Authorization: `Bearer ${secrets.host.token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({ticket}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      const body = (await res.json().catch(() => null)) as
        {data?: {token?: unknown; permissions?: unknown; ci_templates?: unknown}; error?: {code?: unknown}} | null
      const token = body?.data?.token
      if (res.ok && typeof token === 'string' && INSTALLATION_TOKEN.test(token)) {
        const declared = body?.data?.permissions
        // CYAU-325 — a server that predates the declaration still gives its token: the log says it went unchecked.
        if (!declared || typeof declared !== 'object' || Array.isArray(declared)) {
          opts.log(`github token: permissions not declared by the server for ${ticket} (${phase ?? 'phase unknown'}), token given unchecked`)
          return sessionTokens(token, body?.data)
        }

        const excess = excessGithubPermissions(declared as Record<string, unknown>, phase)
        if (excess.length === 0) return sessionTokens(token, body?.data)
        opts.log(`github token: withheld for ${ticket} (${phase ?? 'phase unknown'}), permissions beyond the phase: ${excess.join(', ')}`)
        return undefined
      }

      const code = typeof body?.error?.code === 'string' ? body.error.code : `HTTP ${res.status}`
      opts.log(`github token: none for ${ticket} (${code}), the session cannot push`)
    } catch {
      opts.log(`github token: none for ${ticket} (server unreachable), the session cannot push`)
    }

    return undefined
  }
}
