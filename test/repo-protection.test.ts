import {describe, expect, it, vi} from 'vitest'
import {type Secrets} from '../src/lib/config'
import {
  machineRepositoryProtection,
  readRepositoryProtection,
  refPatternMatches,
  type GithubApi,
} from '../src/lib/repo-protection'

// CYAU-325 — the diagnosis reads on GitHub whether main and the release tags of each assigned repository are protected.
const REPOS = [
  {project_key: 'CYAU', path: 'automator', repo: 'bussolabs/closeyourit-automator', default_branch: 'main'},
  {project_key: 'CYRA', path: 'rails', repo: 'bussolabs/closeyourit-rails', default_branch: 'develop'},
]
const BRANCH_RULES = [{type: 'deletion'}, {type: 'non_fast_forward'}, {type: 'pull_request'}]
const TAG_RULESET = {
  id: 7, target: 'tag', enforcement: 'active',
  conditions: {ref_name: {include: ['refs/tags/v*'], exclude: []}},
  rules: [{type: 'creation'}, {type: 'update'}, {type: 'deletion'}],
}

function github(responses: Record<string, unknown>): GithubApi {
  return vi.fn(async (endpoint: string) => {
    const key = Object.keys(responses).find((prefix) => endpoint.startsWith(prefix))
    return key === undefined ? undefined : responses[key]
  })
}

function protectedRepo(repo: string, branch: string): Record<string, unknown> {
  return {
    [`repos/${repo}/rules/branches/${branch}`]: BRANCH_RULES,
    [`repos/${repo}/rulesets?`]: [{id: 7, target: 'tag', enforcement: 'active'}],
    [`repos/${repo}/rulesets/7`]: TAG_RULESET,
  }
}

describe('readRepositoryProtection', () => {
  it('says yes when main refuses direct writes, rewrites and deletion and the release tags are locked', async () => {
    const api = github({...protectedRepo('bussolabs/closeyourit-automator', 'main'), ...protectedRepo('bussolabs/closeyourit-rails', 'develop')})

    await expect(readRepositoryProtection(REPOS, api)).resolves.toEqual([
      {repo: 'bussolabs/closeyourit-automator', defaultBranch: 'main', branch: 'yes', tags: 'yes', protected: 'yes'},
      {repo: 'bussolabs/closeyourit-rails', defaultBranch: 'develop', branch: 'yes', tags: 'yes', protected: 'yes'},
    ])
  })

  it('says no when a rule is missing on main or no ruleset locks the release tags', async () => {
    // Built from REPOS like protectedRepo: the public copy rewrites every written-out repos/<private name>/ path.
    const [automatorRepo, railsRepo] = REPOS.map((r) => r.repo)
    const api = github({
      [`repos/${automatorRepo}/rules/branches/main`]: [{type: 'deletion'}, {type: 'pull_request'}],
      [`repos/${automatorRepo}/rulesets?`]: [],
      [`repos/${railsRepo}/rules/branches/develop`]: BRANCH_RULES,
      [`repos/${railsRepo}/rulesets?`]: [{id: 8, target: 'tag', enforcement: 'active'}],
      [`repos/${railsRepo}/rulesets/8`]: {...TAG_RULESET, id: 8, conditions: {ref_name: {include: ['refs/tags/release-*'], exclude: []}}},
    })

    const [automator, rails] = await readRepositoryProtection(REPOS, api)
    expect(automator).toMatchObject({branch: 'no', tags: 'no', protected: 'no'})
    expect(rails).toMatchObject({branch: 'yes', tags: 'no', protected: 'no'})
  })

  it('does not count an evaluate-only ruleset as protection', async () => {
    const api = github({
      'repos/o/r/rules/branches/main': BRANCH_RULES,
      'repos/o/r/rulesets?': [{id: 7, target: 'tag', enforcement: 'evaluate'}],
      'repos/o/r/rulesets/7': {...TAG_RULESET, enforcement: 'evaluate'},
    })

    const [repo] = await readRepositoryProtection([{project_key: 'X', path: 'r', repo: 'o/r', default_branch: 'main'}], api)
    expect(repo.tags).toBe('no')
  })

  // AC-4 — GitHub does not answer: every repository is unknown, none is yes.
  it('says unknown for every repository when GitHub cannot be read, never yes', async () => {
    const unreachable: GithubApi = vi.fn(async () => undefined)
    const failing: GithubApi = vi.fn(async () => {
      throw new Error('network down')
    })

    for (const api of [unreachable, failing]) {
      const report = await readRepositoryProtection(REPOS, api)
      expect(report.map((r) => [r.branch, r.tags, r.protected])).toEqual([
        ['unknown', 'unknown', 'unknown'],
        ['unknown', 'unknown', 'unknown'],
      ])
    }
  })

  it('says unknown when a tag ruleset cannot be read and none read protects the tags', async () => {
    const api = github({
      'repos/o/r/rules/branches/main': BRANCH_RULES,
      'repos/o/r/rulesets?': [{id: 7, target: 'tag', enforcement: 'active'}],
    })

    const [repo] = await readRepositoryProtection([{project_key: 'X', path: 'r', repo: 'o/r', default_branch: 'main'}], api)
    expect(repo).toMatchObject({branch: 'yes', tags: 'unknown', protected: 'unknown'})
  })
})

describe('refPatternMatches', () => {
  it('follows GitHub ref patterns', () => {
    expect(refPatternMatches('~ALL', 'refs/tags/v1.2.3')).toBe(true)
    expect(refPatternMatches('refs/tags/v*', 'refs/tags/v0.70.1-beta.1')).toBe(true)
    expect(refPatternMatches('refs/tags/*', 'refs/tags/v0.0.0')).toBe(true)
    expect(refPatternMatches('refs/*', 'refs/tags/v0.0.0')).toBe(false)
    expect(refPatternMatches('refs/**', 'refs/tags/v0.0.0')).toBe(true)
    expect(refPatternMatches('refs/tags/v1.*', 'refs/tags/v10x0')).toBe(false)
  })
})

describe('machineRepositoryProtection', () => {
  const registered: Secrets = {sync: {apiUrl: 'https://cyi.test'}, host: {id: 'host-1', token: 'cyi_ah_hosttoken'}}

  it('reads the repositories of the server manifest', async () => {
    const api = github(protectedRepo('bussolabs/closeyourit-automator', 'main'))
    const manifest = vi.fn(async () => ({version: 1, digest: 'd', workspace_root_hint: '', repositories: [REPOS[0]]}))

    await expect(machineRepositoryProtection(registered, {api, manifest})).resolves.toEqual({
      repositories: [{repo: 'bussolabs/closeyourit-automator', defaultBranch: 'main', branch: 'yes', tags: 'yes', protected: 'yes'}],
    })
  })

  it('names the problem when the list of repositories is not known', async () => {
    const api: GithubApi = vi.fn(async () => undefined)

    await expect(machineRepositoryProtection({}, {api})).resolves.toMatchObject({repositories: [], problem: expect.stringContaining('not registered')})
    await expect(machineRepositoryProtection(registered, {api, manifest: async () => null}))
      .resolves.toMatchObject({repositories: [], problem: expect.stringContaining('could not be read')})
    expect(api).not.toHaveBeenCalled()
  })
})
