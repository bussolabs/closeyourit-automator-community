import {makeClient} from './client'
import {hasOperationalHostIdentity, type Secrets} from './config'
import {runProcessProbe} from './process-probe'
import {type WorkspaceManifest} from './workspace-manifest'

/**
 * CYAU-325 — whether GitHub itself protects the default branch and the release tags of every repository this
 * machine works on. Read with the MACHINE's GitHub access (`gh`), never with an agent's token, and straight from
 * GitHub so the answer does not depend on an updated server. A read that does not succeed is `unknown`, never `yes`.
 * Who may bypass the rule is not visible here: only a real refusal proves it.
 */
export type Protection = 'yes' | 'no' | 'unknown'

export interface RepositoryProtection {
  repo: string
  defaultBranch: string
  branch: Protection
  tags: Protection
  protected: Protection
}

export interface ProtectionReport {
  repositories: RepositoryProtection[]
  /** Why the list itself could not be read; then every repository is unknown, or none is listed. */
  problem?: string
}

/** One read of the GitHub API; `undefined` = the read did not succeed (network, auth, HTTP error, odd body). */
export type GithubApi = (endpoint: string) => Promise<unknown>

// A release tag as closer-staging and closer-production push it.
const SAMPLE_RELEASE_TAG = 'refs/tags/v0.0.0'
// Pushes straight to the branch are refused by either rule: `update` forbids them, `pull_request` demands a review.
const DIRECT_WRITE_RULES = ['update', 'pull_request']
const BRANCH_RULES = ['deletion', 'non_fast_forward']
const TAG_RULES = ['creation', 'update', 'deletion']

export function makeGhApi(options: {timeoutMs?: number} = {}): GithubApi {
  return async (endpoint) => {
    const result = await runProcessProbe('gh', ['api', endpoint], {timeoutMs: options.timeoutMs ?? 15_000, maxCaptureBytes: 512 * 1024})
    if (result.timedOut || result.error || result.code !== 0 || result.truncated) return undefined
    try {
      return JSON.parse(result.stdout) as unknown
    } catch {
      return undefined
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function ruleTypes(rules: unknown): Set<string> | undefined {
  if (!Array.isArray(rules)) return undefined
  return new Set(rules.filter(isRecord).map((rule) => rule.type).filter((type): type is string => typeof type === 'string'))
}

/** GitHub's ref patterns: `*` stays within one path segment, `**` crosses them, `~ALL` takes every ref. */
export function refPatternMatches(pattern: string, ref: string): boolean {
  if (pattern === '~ALL') return true
  let source = ''
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
    if (char === '*' && pattern[i + 1] === '*') {
      source += '.*'
      i++
    } else if (char === '*') {
      source += '[^/]*'
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    }
  }

  return new RegExp(`^${source}$`).test(ref)
}

function coversRef(conditions: unknown, ref: string): boolean {
  const refName: Record<string, unknown> = isRecord(conditions) && isRecord(conditions.ref_name) ? conditions.ref_name : {}
  const patterns = (list: unknown): string[] => Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []
  return patterns(refName.include).some((p) => refPatternMatches(p, ref))
    && !patterns(refName.exclude).some((p) => refPatternMatches(p, ref))
}

async function branchProtection(api: GithubApi, repo: string, branch: string): Promise<Protection> {
  // The rules in force on that branch, whatever ruleset (repository or organization) brings them.
  const types = ruleTypes(await api(`repos/${repo}/rules/branches/${encodeURIComponent(branch)}`))
  if (!types) return 'unknown'
  return BRANCH_RULES.every((type) => types.has(type)) && DIRECT_WRITE_RULES.some((type) => types.has(type)) ? 'yes' : 'no'
}

async function tagProtection(api: GithubApi, repo: string): Promise<Protection> {
  // No endpoint gives the rules of a tag: the active tag rulesets are read one by one.
  const listed = await api(`repos/${repo}/rulesets?includes_parents=true&targets=tag&per_page=100`)
  if (!Array.isArray(listed)) return 'unknown'
  let unread = false
  for (const entry of listed.filter(isRecord)) {
    if (entry.target !== 'tag' || entry.enforcement !== 'active' || typeof entry.id !== 'number') continue
    const ruleset = await api(`repos/${repo}/rulesets/${entry.id}`)
    const types = isRecord(ruleset) ? ruleTypes(ruleset.rules) : undefined
    if (!isRecord(ruleset) || !types) {
      unread = true
      continue
    }

    if (ruleset.enforcement === 'active' && coversRef(ruleset.conditions, SAMPLE_RELEASE_TAG)
      && TAG_RULES.every((type) => types.has(type))) return 'yes'
  }

  return unread ? 'unknown' : 'no'
}

function overall(branch: Protection, tags: Protection): Protection {
  if (branch === 'no' || tags === 'no') return 'no'
  return branch === 'yes' && tags === 'yes' ? 'yes' : 'unknown'
}

export async function readRepositoryProtection(
  repositories: WorkspaceManifest['repositories'],
  api: GithubApi,
): Promise<RepositoryProtection[]> {
  // The same repository may be listed for two projects: read it once.
  const unique = [...new Map(repositories.map((entry) => [entry.repo, entry])).values()]
  return Promise.all(unique.map(async ({repo, default_branch: defaultBranch}) => {
    const [branch, tags] = await Promise.all([
      branchProtection(api, repo, defaultBranch).catch((): Protection => 'unknown'),
      tagProtection(api, repo).catch((): Protection => 'unknown'),
    ])
    return {repo, defaultBranch, branch, tags, protected: overall(branch, tags)}
  }))
}

/** The repositories assigned to this machine, from the server manifest, and their protection read on GitHub. */
export async function machineRepositoryProtection(
  secrets: Secrets,
  opts: {api?: GithubApi; manifest?: () => Promise<WorkspaceManifest | null>} = {},
): Promise<ProtectionReport> {
  const sync = secrets.sync
  if (!sync || !hasOperationalHostIdentity(secrets)) {
    return {repositories: [], problem: 'host not registered: the list of repositories is not known'}
  }

  const hostToken = secrets.host.token
  const manifest = await (opts.manifest ?? (() => makeClient(sync, undefined, hostToken).getWorkspaceManifest()))()
    .catch(() => null)
  if (!manifest) return {repositories: [], problem: 'the list of repositories could not be read from CloseYourIt'}
  return {repositories: await readRepositoryProtection(manifest.repositories, opts.api ?? makeGhApi())}
}
