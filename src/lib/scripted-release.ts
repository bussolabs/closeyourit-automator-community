import * as path from 'node:path'
import {type ExecutionPhase} from './phase-profile'
import {type AgentRuntime} from './runtime'
import {type RunResult} from './executor'
import {type Action} from './schema'
import {scriptedRelease} from './session-settings'

const TICKET = /^[A-Z][A-Z0-9]*-\d+$/
const SCRIPT_TIMEOUT_S = 300

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

type ReleasePhase = 'closer_staging' | 'closer_production'
const STEP: Record<ReleasePhase, string> = {closer_staging: 'closer-staging', closer_production: 'closer-production'}
const TAG: Record<ReleasePhase, RegExp> = {
  closer_staging: /^ {2}tag: +(v\d+\.\d+\.\d+-beta\.\d+)$/mu,
  closer_production: /^ {2}tag: +(v\d+\.\d+\.\d+)(?:\s|$)/mu,
}

/** The tag and commit release.sh declares in its EVIDENCE block; undefined when it is not complete. */
export function releaseEvidence(stdout: string, phase: ReleasePhase): {tag: string; commit: string} | undefined {
  const block = stdout.split(`${STEP[phase]}: EVIDENCE`)[1]
  const commit = block?.match(/^ {2}commit: ([0-9a-f]{40})$/mu)?.[1]
  const tag = block?.match(TAG[phase])?.[1]
  return commit && tag ? {tag, commit} : undefined
}

/** The script arguments of a phase; undefined when the server did not decide the commit. */
function scriptArgs(phase: ReleasePhase, ticket: string, action: Action): string[] | undefined {
  const release = scriptedRelease(action)
  const commit = phase === 'closer_production' ? release?.sha : release?.approvedHead
  if (!release || !commit) return undefined
  const common = ['--ticket', ticket, '--project', ticket.split('-')[0]!, '--tag', release.version]
  return phase === 'closer_production'
    ? [...common, '--sha', commit]
    : [...common, '--branch', `ticket/${ticket}`, '--head-sha', commit]
}

/**
 * CYAU-382 — a release without an AI session: version and commit are already decided by the server, so the machine
 * runs the bundle's release.sh itself. Any outcome but a complete success opens the usual session, which finds what
 * the script already pushed (release.sh is idempotent): no new way to stop.
 */
export function releaseRuntime(
  agent: AgentRuntime,
  shell: AgentRuntime,
  delivery: {executionPhase: ExecutionPhase} | undefined,
  action: Action,
  ticket: string | undefined,
): AgentRuntime {
  const phase = delivery?.executionPhase
  const skill = action.type === 'shell' ? undefined : action.skill
  if ((phase !== 'closer_staging' && phase !== 'closer_production') || !skill || !ticket || !TICKET.test(ticket)) return agent
  const release = scriptArgs(phase, ticket, action)
  if (!release) return agent
  return {
    id: agent.id,
    healthCheck: () => agent.healthCheck(),
    execute: (name, sessionAction, context) => {
      let current: {cancel(): void} | undefined
      let cancelled = false
      const run = async (): Promise<RunResult> => {
        const cwd = context.authorizedCwd
        if (cwd) {
          const script = path.join(skill.plugin_dir, 'skills', STEP[phase], 'scripts', 'release.sh')
          const args = [...release, '--cwd', cwd, '--execute']
          const execution = shell.execute(name, {
            type: 'shell', run: ['bash', script, ...args].map(shellQuote).join(' '), schedule: sessionAction.schedule,
            cwd: sessionAction.cwd, timeout: SCRIPT_TIMEOUT_S, enabled: true, catch_up: false, containment: sessionAction.containment,
          }, {...context, logName: `${context.logName ?? name}script`, releaseScript: true,
            onStreamEvent: undefined, conversation: undefined, onConversationStarted: undefined})
          current = execution
          const scripted = await execution.result
          const evidence = scripted.status === 'success' ? releaseEvidence(scripted.stdout, phase) : undefined
          if (evidence) {
            return {...scripted, stdoutTruncated: false, stdout: JSON.stringify({
              code: ticket, tag: evidence.tag, commit: evidence.commit,
              ...(phase === 'closer_production'
                ? {state: 'production-released', awaiting_human_approval: true}
                : {state: 'staging-released', base: 'main'}),
              checks: 'release.sh run by the machine, without an AI session',
            })}
          }
          if (cancelled || context.signal?.aborted) return scripted
        }
        const session = agent.execute(name, sessionAction, context)
        current = session
        return session.result
      }
      return {
        result: run(),
        cancel: () => {
          cancelled = true
          current?.cancel()
        },
      }
    },
  }
}
