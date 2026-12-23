import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {execFileSync} from 'node:child_process'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {releaseEvidence, releaseRuntime} from '../src/lib/scripted-release'
import {bindReleaseAuthority} from '../src/lib/session-settings'
import {actionSecretEnv, type RunContext, type RunResult} from '../src/lib/executor'
import {SpawnRuntime, type AgentRuntime} from '../src/lib/runtime'
import {type Action} from '../src/lib/schema'

const SHA = 'a'.repeat(40)
const outcome = (status: RunResult['status'], stdout = ''): RunResult => ({
  status, exitCode: status === 'success' ? 0 : 3, errorCode: null, durationMs: 1, logPath: '/dev/null', stdout, stdoutTruncated: false,
})
const runtime = (id: string, result: RunResult) => {
  const execute = vi.fn((_name: string, _action: Action, _context: RunContext) => ({result: Promise.resolve(result), cancel: () => undefined}))
  return {id, healthCheck: async () => ({available: true}), execute} satisfies AgentRuntime
}
const evidence = (tag = 'v1.2.3') => `closer-production: EVIDENCE\n  commit: ${SHA}\n  tag:    ${tag}\n  files:\n`

let dir: string
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scripted-release-'))) })
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}))

const session = (): Action => ({
  type: 'claude', run: 'prompt', schedule: 'every 1m', enabled: true, catch_up: false, cwd: dir,
  skill: {command: '/closeyourit-skills:closer-production', args: 'NORA-1', plugin_dir: path.join(dir, 'bundle')},
}) as Action
const context = (): RunContext => ({playbookDir: dir, logDir: dir, now: new Date(), authorizedCwd: dir, secrets: {githubToken: 'ghs_x', cyiAuth: 'cyi_u_x'}})
const production = {executionPhase: 'closer_production' as const}
const asked = (scripted?: boolean) => bindReleaseAuthority(session(), {version: 'v1.2.3', sha: SHA, scripted})

describe('production release without an AI session', () => {
  it('delivers what the script declares and opens no session', async () => {
    const agent = runtime('claude', outcome('success', 'unused'))
    const shell = runtime('spawn', outcome('success', evidence()))
    const result = await releaseRuntime(agent, shell, production, asked(true), 'NORA-1').execute('work', asked(true), context()).result

    expect(JSON.parse(result.stdout)).toMatchObject({code: 'NORA-1', state: 'production-released', tag: 'v1.2.3', commit: SHA, awaiting_human_approval: true})
    expect(agent.execute).not.toHaveBeenCalled()
    expect(shell.execute.mock.calls[0]?.[2].releaseScript).toBe(true)
  })

  it.each([
    ['the script fails', outcome('failure')],
    ['the script times out', outcome('timeout')],
    ['the evidence is missing', outcome('success', 'done')],
  ])('opens the usual session when %s', async (_label, scripted) => {
    const agent = runtime('claude', outcome('success', 'from the session'))
    const result = await releaseRuntime(agent, runtime('spawn', scripted), production, asked(true), 'NORA-1').execute('work', asked(true), context()).result
    expect(result.stdout).toBe('from the session')
  })

  it('merges and tags the approved commit on staging', async () => {
    const action = bindReleaseAuthority(session(), {version: 'v1.2.3-beta.1', scripted: true, approvedHead: 'b'.repeat(40)})
    const agent = runtime('claude', outcome('success', 'unused'))
    const shell = runtime('spawn', outcome('success', `closer-staging: EVIDENCE\n  commit: ${SHA}\n  base:   origin/main\n  tag:    v1.2.3-beta.2\n`))
    const result = await releaseRuntime(agent, shell, {executionPhase: 'closer_staging'}, action, 'NORA-1').execute('work', action, context()).result

    expect(JSON.parse(result.stdout)).toMatchObject({state: 'staging-released', tag: 'v1.2.3-beta.2', commit: SHA, base: 'main'})
    expect(JSON.parse(result.stdout)).not.toHaveProperty('awaiting_human_approval')
    const run = shell.execute.mock.calls[0]?.[1].run
    expect(run).toContain(`'--branch' 'ticket/NORA-1' '--head-sha' '${'b'.repeat(40)}'`)
    expect(run).toContain('closer-staging/scripts/release.sh')
    expect(agent.execute).not.toHaveBeenCalled()
  })

  it('opens the usual session when staging pushed no prerelease tag', async () => {
    const action = bindReleaseAuthority(session(), {version: 'v1.2.3-beta.1', scripted: true, approvedHead: 'b'.repeat(40)})
    const agent = runtime('claude', outcome('success', 'from the session'))
    const shell = runtime('spawn', outcome('success', `closer-staging: EVIDENCE\n  commit: ${SHA}\n  tag:    <none>\n`))
    const result = await releaseRuntime(agent, shell, {executionPhase: 'closer_staging'}, action, 'NORA-1').execute('work', action, context()).result
    expect(result.stdout).toBe('from the session')
  })

  it('does not open a session after a cancellation', async () => {
    const agent = runtime('claude', outcome('success'))
    const execution = releaseRuntime(agent, runtime('spawn', outcome('failure')), production, asked(true), 'NORA-1').execute('work', asked(true), context())
    execution.cancel()
    await execution.result
    expect(agent.execute).not.toHaveBeenCalled()
  })

  it('leaves everything as it was unless the server asked, in the production phase', () => {
    const agent = runtime('claude', outcome('success'))
    const shell = runtime('spawn', outcome('success'))
    expect(releaseRuntime(agent, shell, production, asked(), 'NORA-1')).toBe(agent)
    expect(releaseRuntime(agent, shell, {executionPhase: 'closer_staging'}, asked(true), 'NORA-1')).toBe(agent)
    expect(releaseRuntime(agent, shell, {executionPhase: 'autopilot'}, asked(true), 'NORA-1')).toBe(agent)
    expect(releaseRuntime(agent, shell, production, bindReleaseAuthority(session(), {version: 'v1.2.3', scripted: true}), 'NORA-1')).toBe(agent)
    expect(releaseRuntime(agent, shell, production, asked(true), 'NORA-1; rm -rf /')).toBe(agent)
  })

  it('runs the real script command through the command policy, with the tokens only there', async () => {
    execFileSync('git', ['init', '-q', dir])
    const scripts = path.join(dir, 'bundle', 'skills', 'closer-production', 'scripts')
    fs.mkdirSync(scripts, {recursive: true})
    fs.writeFileSync(path.join(scripts, 'release.sh'),
      `[ "$GH_TOKEN" = ghs_x ] && [ "$CLOSEYOURIT_TOKEN" = cyi_u_x ] || exit 9\necho "closer-production: EVIDENCE"\necho "  commit: $8"\necho "  tag:    $6"\n`)
    const agent = runtime('claude', outcome('failure'))
    const result = await releaseRuntime(agent, new SpawnRuntime(), production, asked(true), 'NORA-1').execute('work', asked(true), context()).result
    expect(agent.execute).not.toHaveBeenCalled()
    expect(JSON.parse(result.stdout)).toMatchObject({tag: 'v1.2.3', commit: SHA})

    const plain = {type: 'shell', run: 'true', schedule: 'every 1m', enabled: true, catch_up: false} as Action
    expect(actionSecretEnv(plain, {githubToken: 'ghs_x', cyiAuth: 'cyi_u_x'}, {})).toEqual({})
  })
})

describe('releaseEvidence', () => {
  it('reads a version that was already out', () => {
    expect(releaseEvidence(`closer-production: EVIDENCE\n  commit: ${SHA}\n  tag:    v1.3.0 (preesistente, contiene il lavoro)\n`, 'closer_production')).toEqual({tag: 'v1.3.0', commit: SHA})
  })
  it('refuses a prerelease tag or an abbreviated commit', () => {
    expect(releaseEvidence(evidence('v1.2.3-beta.1'), 'closer_production')).toBeUndefined()
    expect(releaseEvidence('closer-production: EVIDENCE\n  commit: abc\n  tag:    v1.2.3\n', 'closer_production')).toBeUndefined()
  })
})
