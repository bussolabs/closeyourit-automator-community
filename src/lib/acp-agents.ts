import * as os from 'node:os'
import * as path from 'node:path'
import {OPENROUTER_KEY_ENV} from './env-capabilities'
import {OPENCODE_VERSION, OPENCODE_WORK_MODEL} from './models'
import {orgOpenrouterKey} from './org-openrouter-credential'
import {type AcpActionT, type AcpAgentT} from './schema'

// CYAU-288 — what differs between the agents the protocol engine drives, in one place: how each one starts, which
// key it gets, which hosts it must reach and how it is told to ask before every action. The engine (acp.ts) and the
// executor stay the same for every agent; a new agent is a new profile, tried at a pinned version.

export interface AcpAgentProfile {
  id: AcpAgentT
  /** The binary name on the trusted PATH. */
  bin: string
  /** The arguments after the binary that start the agent's protocol server on stdin/stdout. */
  args: readonly string[]
  /** The version the profile was tried with (the one `setup` installs). */
  version: string
  /** Hosts the agent itself must reach, on top of the ones the skills reach. */
  domains: readonly string[]
  /** The model a session runs with: the action's (from the server) or the machine's; none means no session. */
  model(action: AcpActionT): string | undefined
  /** The key the agent reaches its models with; none means no session. */
  credential(): string | undefined
  /** The environment a session adds: the agent's config, told to ask before every action, and its key. */
  env(input: {model: string; credential: string}): NodeJS.ProcessEnv
  /** Folders the agent keeps its own state in: writable inside the sandbox, created beforehand. */
  stateDirs(home?: string): string[]
}

/** OpenCode's own permission names that never touch the machine, or only read outside the ticket folder. */
const OPENCODE_SESSION_ONLY = ['todowrite', 'todoread', 'external_directory'] as const
/** OpenCode tools that leave the allowlisted network or start a second agent: off, not merely asked. */
const OPENCODE_DENIED = ['webfetch', 'websearch', 'codesearch', 'task'] as const

/**
 * OpenCode (opencode-ai). It speaks the protocol with `opencode acp`, reaches its models through OpenRouter with the
 * organization's key (CYAU-228), and is configured to ask before every action: the engine answers each request with
 * the command policy and the guardrail hooks. Its config arrives inline, so a project file cannot loosen it.
 */
export const OPENCODE_PROFILE: AcpAgentProfile = {
  id: 'opencode',
  bin: 'opencode',
  args: ['acp'],
  version: OPENCODE_VERSION,
  domains: ['openrouter.ai'],
  model: (action) => action.model?.trim() || OPENCODE_WORK_MODEL,
  credential: () => orgOpenrouterKey(),
  env({model, credential}) {
    const permission: Record<string, string> = {'*': 'ask'}
    for (const name of OPENCODE_SESSION_ONLY) permission[name] = 'allow'
    for (const name of OPENCODE_DENIED) permission[name] = 'deny'
    const config = {
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      enabled_providers: ['openrouter'],
      mcp: {},
      model: `openrouter/${model}`,
      // Declaring the model lets OpenCode use one its offline catalogue does not know yet.
      provider: {openrouter: {models: {[model]: {}}}},
      permission,
    }
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      [OPENROUTER_KEY_ENV]: credential,
    }
  },
  // Its sessions and logs; its config folder stays read-only, so a session cannot rewrite the next one's rules.
  stateDirs: (home = os.homedir()) => [
    path.join(home, '.local', 'share', 'opencode'),
    path.join(home, '.local', 'state', 'opencode'),
    path.join(home, '.cache', 'opencode'),
  ],
}

export const ACP_AGENT_PROFILES: Readonly<Record<AcpAgentT, AcpAgentProfile>> = {opencode: OPENCODE_PROFILE}

export function acpAgentProfile(agent: AcpAgentT): AcpAgentProfile {
  const profile = ACP_AGENT_PROFILES[agent]
  if (!profile) throw new Error(`ACP agent without a profile: ${String(agent)}`)
  return profile
}
