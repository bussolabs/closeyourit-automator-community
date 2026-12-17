// Models pinned for every session started by the automator, work and review. Without them, each CLI uses its own
// default, which changes by itself at every Claude Code or Codex update.
//
// CYRA-921 — a machine can pick other models with AUTOMATOR_CLAUDE_MODEL / AUTOMATOR_CODEX_MODEL (for example
// a model its subscription allows); empty or missing keeps these defaults.
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5'
export const DEFAULT_CODEX_MODEL = 'gpt-6.3-astra'

export function modelFrom(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim()
  return trimmed ? trimmed : fallback
}

export const CLAUDE_MODEL = modelFrom(process.env.AUTOMATOR_CLAUDE_MODEL, DEFAULT_CLAUDE_MODEL)
export const CODEX_MODEL = modelFrom(process.env.AUTOMATOR_CODEX_MODEL, DEFAULT_CODEX_MODEL)

// Versions of the CLIs that serve the default models: `update` installs and tests them (CYAU-209). Opus 5.5 requires
// Claude Code >= 2.1.280 and gpt-6.3-astra needs Codex >= 0.177 (0.175 rejects it on a ChatGPT login).
export const RUNTIME_VERSIONS = {claude: '2.1.346', codex: '0.177.4'} as const

// CYAU-228/CYAU-288 — the OpenCode version reviews and the agent protocol engine are tried with. A new one is tried
// before it moves here: each agent reads the protocol its own way.
export const OPENCODE_VERSION = '1.18.32'

// CYRA-921 — the engine this machine installs to do the work (the server sends the same choice with each piece of
// work). It decides which CLI `setup` and `doctor` require: Claude by default, Codex with AUTOMATOR_WORK_ENGINE=codex,
// OpenCode (CYAU-288, through the agent protocol engine) with AUTOMATOR_WORK_ENGINE=opencode.
export function workEngineFrom(value: string | undefined): 'claude' | 'codex' | 'opencode' {
  const engine = value?.trim()
  return engine === 'codex' || engine === 'opencode' ? engine : 'claude'
}

// CYAU-288 — the OpenRouter model OpenCode works with when the server names none for the ticket. No default: an
// OpenCode session without a named model does not start, rather than run on a model nobody chose.
export const OPENCODE_WORK_MODEL = process.env.AUTOMATOR_OPENCODE_MODEL?.trim() || undefined

// CYAU-288 — the OpenAI-compatible address (with /v1) of the models served on the DGX Spark boxes. When a machine
// names it, OpenCode works there, with the machine's model and AUTOMATOR_OPENCODE_API_KEY, at no per-token cost;
// without it, OpenCode reaches OpenRouter with the organization key.
export const OPENCODE_LOCAL_BASE_URL = process.env.AUTOMATOR_OPENCODE_BASE_URL?.trim() || undefined

export const LOCAL_WORK_ENGINE = workEngineFrom(process.env.AUTOMATOR_WORK_ENGINE)
