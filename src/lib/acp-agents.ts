import * as os from 'node:os'
import * as path from 'node:path'
import {OPENCODE_LOCAL_KEY_ENV, OPENROUTER_KEY_ENV} from './env-capabilities'
import {OPENCODE_LOCAL_BASE_URL, OPENCODE_VERSION, OPENCODE_WORK_MODEL} from './models'
import {loadSecureCredentialsConfig} from './config'
import {orgOpenrouterKey} from './org-openrouter-credential'
import {loadOpencodeGatewayCredential} from './secure-credentials'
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

/** OpenCode's own environment: its config arrives inline, so a project file cannot loosen it. */
const OPENCODE_ENV = {
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_CLAUDE_CODE: '1',
  OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
  OPENCODE_DISABLE_PROJECT_CONFIG: '1',
} as const

/** The local gateway as OpenCode names it: one OpenAI-compatible provider, bundled with OpenCode. */
const LOCAL_PROVIDER = 'dgx'

export interface OpencodeProfileOptions {
  /** CYAU-288 — the OpenAI-compatible address of the models served on the DGX Spark boxes; none means OpenRouter. */
  localBaseUrl?: string
  /** The machine's model: the fallback on OpenRouter, the only one on the local gateway. */
  workModel?: string
  env?: NodeJS.ProcessEnv
  /** The gateway key kept in the credential store, read when the environment has none. */
  storedKey?: () => string | undefined
}

/** The machine's gateway key from the credential store: only a managed machine keeps one there. */
export function storedOpencodeGatewayKey(): string | undefined {
  return loadSecureCredentialsConfig() ? loadOpencodeGatewayCredential() : undefined
}

/** The gateway key a session gets: the environment's first, then the credential store's. */
export function opencodeGatewayKey(
  env: NodeJS.ProcessEnv = process.env,
  storedKey: () => string | undefined = storedOpencodeGatewayKey,
): string | undefined {
  return env[OPENCODE_LOCAL_KEY_ENV]?.trim() || storedKey()
}

/**
 * OpenCode (opencode-ai). It speaks the protocol with `opencode acp` and is configured to ask before every action: the
 * engine answers each request with the command policy and the guardrail hooks. Its models come from the local gateway
 * on the DGX Spark boxes when the machine names one (its own model and key: the server's OpenRouter model does not
 * exist there), otherwise from OpenRouter with the organization's key (CYAU-228).
 */
export function opencodeProfile(options: OpencodeProfileOptions = {}): AcpAgentProfile {
  const {localBaseUrl, workModel} = options
  const env = options.env ?? process.env
  const storedKey = options.storedKey ?? storedOpencodeGatewayKey
  const permission: Record<string, string> = {'*': 'ask'}
  for (const name of OPENCODE_SESSION_ONLY) permission[name] = 'allow'
  for (const name of OPENCODE_DENIED) permission[name] = 'deny'
  const base = {$schema: 'https://opencode.ai/config.json', autoupdate: false, share: 'disabled', mcp: {}, permission}
  return {
    id: 'opencode',
    bin: 'opencode',
    args: ['acp'],
    version: OPENCODE_VERSION,
    domains: localBaseUrl ? [new URL(localBaseUrl).hostname] : ['openrouter.ai'],
    model: (action) => (localBaseUrl ? workModel : action.model?.trim() || workModel),
    credential: () => (localBaseUrl ? opencodeGatewayKey(env, storedKey) : orgOpenrouterKey()),
    env({model, credential}) {
      if (localBaseUrl) {
        const config = {
          ...base,
          enabled_providers: [LOCAL_PROVIDER],
          model: `${LOCAL_PROVIDER}/${model}`,
          provider: {[LOCAL_PROVIDER]: {
            npm: '@ai-sdk/openai-compatible',
            name: 'DGX Spark',
            // The key stays out of the config text: OpenCode reads it from the variable.
            options: {baseURL: localBaseUrl, apiKey: `{env:${OPENCODE_LOCAL_KEY_ENV}}`},
            models: {[model]: {tool_call: true}},
          }},
        }
        return {OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...OPENCODE_ENV, [OPENCODE_LOCAL_KEY_ENV]: credential}
      }
      const config = {
        ...base,
        enabled_providers: ['openrouter'],
        model: `openrouter/${model}`,
        // Declaring the model lets OpenCode use one its offline catalogue does not know yet.
        provider: {openrouter: {models: {[model]: {}}}},
      }
      return {OPENCODE_CONFIG_CONTENT: JSON.stringify(config), ...OPENCODE_ENV, [OPENROUTER_KEY_ENV]: credential}
    },
    // Its sessions and logs; its config folder stays read-only, so a session cannot rewrite the next one's rules.
    stateDirs: (home = os.homedir()) => [
      path.join(home, '.local', 'share', 'opencode'),
      path.join(home, '.local', 'state', 'opencode'),
      path.join(home, '.cache', 'opencode'),
    ],
  }
}

export const OPENCODE_PROFILE = opencodeProfile({localBaseUrl: OPENCODE_LOCAL_BASE_URL, workModel: OPENCODE_WORK_MODEL})

export const ACP_AGENT_PROFILES: Readonly<Record<AcpAgentT, AcpAgentProfile>> = {opencode: OPENCODE_PROFILE}

export function acpAgentProfile(agent: AcpAgentT): AcpAgentProfile {
  const profile = ACP_AGENT_PROFILES[agent]
  if (!profile) throw new Error(`ACP agent without a profile: ${String(agent)}`)
  return profile
}
