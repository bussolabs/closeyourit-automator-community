import {spawn} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {StringDecoder} from 'node:string_decoder'
import {type AcpAgentProfile} from './acp-agents'
import {STREAM_MAX_LINE_BYTES} from './claude-stream'
import {hiddenSocketPaths, skillPrompt, ticketGitWritableRoots} from './codex'
import {evaluateCommand} from './command-policy'
import {ESCAPE_SOCKET_PATHS, SANDBOX_DENIED_READ_PATHS, sandboxAllowedDomains} from './guardrails'
import {redactSecrets} from './secret-redaction'
import {type AcpActionT} from './schema'
import {sessionSettings} from './session-settings'

// CYAU-288 — the agent protocol engine: drives an agent that speaks the Agent Client Protocol (JSON-RPC 2.0, one
// message per line on its stdin/stdout). It opens a session in the ticket folder, hands over the phase instruction,
// collects the final answer and cancels on interruption or timeout. Process, timeout, containment and log stay in
// the executor; what differs between agents lives in their profile (acp-agents.ts).
//
// Security model: the agent has no sandbox of its own, so it runs inside the Codex one (writes only in the ticket
// folder and the Git data a commit needs, network only to the allowed hosts). On top of that it is told to ask before
// every action, and every request is judged here with the command policy and the same guardrail hooks Claude and
// Codex run. A request that is forbidden, of an unknown kind or unreadable is refused. An agent that acts without
// asking still meets the sandbox (R-1 of the plan).

export const ACP_PROTOCOL_VERSION = 1
const PERMISSIONS_PROFILE = 'automator-acp'
const HOOK_TIMEOUT_MS = 60_000
const HOOK_STDERR_MAX = 300

/** The agent binary as resolved before confinement: the sandbox runs exactly this file. */
export interface AcpAgentCommand {
  command: string
  prefix: string[]
}

export interface AcpArgvOptions {
  agent?: AcpAgentCommand
  resolvePath?: (path: string) => string
}

/**
 * Argv of `codex sandbox` (without the binary) wrapping the agent's protocol server. Codex is only the sandbox here:
 * the agent reads the whole filesystem but the credential folders and the escape sockets, writes only the ticket
 * folder (write phases), the ticket's Git data, the temporary folder and its own state, and reaches only the hosts the
 * skills reach plus its model provider. Without a resolved agent the bare binary name stands in (display only).
 */
export function buildAcpArgv(action: AcpActionT, profile: AcpAgentProfile, cwd: string | undefined, options: AcpArgvOptions = {}): string[] {
  if (!cwd) throw new Error('an ACP session needs its working folder')
  const write = action.sandbox === 'workspace-write'
  const home = os.homedir()
  const entries: Array<[string, 'read' | 'write' | 'none']> = [
    [path.resolve(cwd), write ? 'write' : 'read'],
    ...(write ? ticketGitWritableRoots(cwd).map((root): [string, 'write'] => [root, 'write']) : []),
    [os.tmpdir(), 'write'],
    ...profile.stateDirs(home).map((dir): [string, 'write'] => [dir, 'write']),
    ...SANDBOX_DENIED_READ_PATHS.filter((entry) => !(ESCAPE_SOCKET_PATHS as readonly string[]).includes(entry))
      .map((entry): [string, 'none'] => [entry.startsWith('~/') ? path.join(home, entry.slice(2)) : entry, 'none']),
    ...hiddenSocketPaths(options.resolvePath).map((socket): [string, 'none'] => [socket, 'none']),
  ]
  const filesystem = ['":root"="read"', ...entries.map(([entry, access]) => `${JSON.stringify(entry)}="${access}"`)].join(', ')
  const domains = [...sandboxAllowedDomains(), ...profile.domains].map((domain) => `${JSON.stringify(domain)}="allow"`).join(', ')
  const agent = options.agent ?? {command: profile.bin, prefix: []}
  return [
    'sandbox',
    '-C', path.resolve(cwd),
    '--permission-profile', PERMISSIONS_PROFILE,
    '-c', `default_permissions="${PERMISSIONS_PROFILE}"`,
    '-c', `permissions.${PERMISSIONS_PROFILE}.filesystem={${filesystem}}`,
    '-c', 'features.network_proxy=true',
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.enabled=true`,
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.domains={${domains}}`,
    // The tests of a Rails ticket need the local Postgres socket; the escape sockets are hidden above (as for Codex).
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.dangerously_allow_all_unix_sockets=true`,
    '--',
    agent.command,
    ...agent.prefix,
    ...profile.args,
  ]
}

/** The instruction the session receives: the phase skill (as Codex gets it) or the inline prompt. */
export function acpPrompt(action: AcpActionT): string {
  return action.skill ? skillPrompt(action.skill, action.run) : action.run
}

// ---- Permission requests -------------------------------------------------------------------------------------------

/** What the agent asks to do, read from a permission request and from the tool call it announced before. */
export interface AcpToolRequest {
  /** The protocol's tool kind: read, edit, delete, move, search, execute, think, fetch, other. */
  kind: string
  title: string
  command?: string
  patch?: string
  paths: string[]
}

export interface AcpVerdict {
  allowed: boolean
  reason: string
}

/** The guardrail hook commands of a session, by what they guard. */
export interface AcpGuardrailHooks {
  bash: string[]
  edit: string[]
}

export type AcpHookRunner = (command: string, payload: Record<string, unknown>, cwd: string) => Promise<AcpVerdict>

export interface AcpJudgeContext {
  cwd: string
  hooks: AcpGuardrailHooks
  runHook?: AcpHookRunner
}

const BASH_MATCHER = 'Bash'
const EDIT_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit'

/**
 * The installed Claude PreToolUse hooks, bound to this session like Claude's and Codex's (session-settings.ts). Any
 * surprise in the settings stops the session before it starts: an unjudged request must never be possible.
 */
export function acpGuardrailHooks(settingsPath: string, action: AcpActionT, cwd: string): AcpGuardrailHooks {
  const settings = sessionSettings(settingsPath, action, cwd) as {hooks?: {PreToolUse?: unknown}}
  const groups = settings.hooks?.PreToolUse
  if (!Array.isArray(groups) || groups.length === 0) throw new Error('guardrail hooks missing from the settings')
  const hooks: AcpGuardrailHooks = {bash: [], edit: []}
  for (const group of groups as Array<{matcher?: unknown; hooks?: unknown}>) {
    const target = group.matcher === BASH_MATCHER ? hooks.bash : group.matcher === EDIT_MATCHER ? hooks.edit : undefined
    if (!target || !Array.isArray(group.hooks) || group.hooks.length === 0) {
      throw new Error(`guardrail hook not usable by the ACP engine: ${String(group.matcher)}`)
    }
    for (const hook of group.hooks as Array<{type?: unknown; command?: unknown}>) {
      if (hook.type !== 'command' || typeof hook.command !== 'string') throw new Error('invalid guardrail hook')
      target.push(hook.command)
    }
  }
  if (hooks.bash.length === 0 || hooks.edit.length === 0) throw new Error('guardrail hooks incomplete for the ACP engine')
  return hooks
}

const allow = (reason: string): AcpVerdict => ({allowed: true, reason})
const deny = (reason: string): AcpVerdict => ({allowed: false, reason})

/**
 * Judges one request. Reads and searches pass: the sandbox already decides what can be read. A command passes the
 * command policy, then every Bash hook; an edit passes the worktree hook for the patch and for every file it names.
 * Every other kind — fetch, delete, move, a second agent, anything unknown — is refused.
 */
export async function judgeToolRequest(request: AcpToolRequest, context: AcpJudgeContext): Promise<AcpVerdict> {
  const runHook = context.runHook ?? runGuardrailHook
  const runHooks = async (commands: string[], payload: Record<string, unknown>): Promise<AcpVerdict> => {
    if (commands.length === 0) return deny('guardrail hooks missing')
    for (const command of commands) {
      const verdict = await runHook(command, {...payload, cwd: context.cwd, hook_event_name: 'PreToolUse'}, context.cwd)
      if (!verdict.allowed) return verdict
    }
    return allow('guardrail hooks passed')
  }

  switch (request.kind) {
    case 'read':
    case 'search': {
      return allow('read-only: the sandbox confines reads')
    }

    case 'execute': {
      const command = request.command
      if (command === undefined || command.trim() === '') return deny('command not readable')
      const policy = evaluateCommand(command)
      if (!policy.allowed) return deny(`command policy: ${policy.reason ?? policy.violation ?? 'forbidden'}`)
      return runHooks(context.hooks.bash, {tool_name: 'Bash', tool_input: {command}})
    }

    case 'edit': {
      const payloads: Array<Record<string, unknown>> = []
      if (request.patch !== undefined) payloads.push({tool_name: 'apply_patch', tool_input: {command: request.patch}})
      for (const target of request.paths) {
        payloads.push({tool_name: 'Write', tool_input: {file_path: path.resolve(context.cwd, target)}})
      }
      if (payloads.length === 0) return deny('edit without a readable target')
      for (const payload of payloads) {
        const verdict = await runHooks(context.hooks.edit, payload)
        if (!verdict.allowed) return verdict
      }
      return allow('guardrail hooks passed')
    }

    default: {
      return deny(`action kind not allowed: ${request.kind}`)
    }
  }
}

/**
 * Runs one guardrail hook as Claude does (`sh -c`, payload on stdin): exit 0 allows, anything else — a block (2), a
 * crash, a timeout — refuses. Fail-closed where Claude would only warn: here the hook is the only judge.
 */
export const runGuardrailHook: AcpHookRunner = (command, payload, cwd) => new Promise((resolve) => {
  let stderr = ''
  let settled = false
  const done = (verdict: AcpVerdict): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve(verdict)
  }

  const child = spawn('/bin/sh', ['-c', command], {
    cwd,
    env: {PATH: process.env.PATH ?? '', HOME: os.homedir()},
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  const timer = setTimeout(() => {
    child.kill('SIGKILL')
    done(deny('guardrail hook timed out'))
  }, HOOK_TIMEOUT_MS)
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < HOOK_STDERR_MAX) stderr += chunk.toString('utf8')
  })
  child.on('error', () => done(deny('guardrail hook not runnable')))
  child.on('close', (code) => {
    const reason = redactSecrets(stderr.trim().split('\n')[0] ?? '').slice(0, HOOK_STDERR_MAX)
    done(code === 0 ? allow('guardrail hook passed') : deny(reason || `guardrail hook refused (exit ${String(code)})`))
  })
  child.stdin?.on('error', () => undefined)
  child.stdin?.end(JSON.stringify(payload))
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/** A tool call as the agent announced it in its updates, merged across `tool_call` and `tool_call_update`. */
interface TrackedTool {
  kind?: string
  title?: string
  rawInput: Record<string, unknown>
  locations: string[]
}

function locationPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((location) => (isRecord(location) && typeof location.path === 'string' && location.path !== '' ? [location.path] : []))
}

const PATH_KEYS = ['filePath', 'file_path', 'filepath', 'path'] as const

/**
 * Reads a `session/request_permission` into what the agent wants to do. The request's own fields win; what it leaves
 * out (OpenCode may send only the permission name) comes from the tool call announced before under the same id.
 * Without a tool call there is nothing to judge: `undefined`, which is refused.
 */
export function readToolRequest(params: unknown, tracked?: ReadonlyMap<string, TrackedTool>): AcpToolRequest | undefined {
  if (!isRecord(params) || !isRecord(params.toolCall)) return undefined
  const call = params.toolCall
  const id = text(call.toolCallId)
  const known = id ? tracked?.get(id) : undefined
  const rawInput = {...known?.rawInput, ...(isRecord(call.rawInput) ? call.rawInput : {})}
  const kind = text(call.kind) ?? known?.kind
  const paths = [
    ...PATH_KEYS.flatMap((key) => (typeof rawInput[key] === 'string' && rawInput[key] !== '' ? [rawInput[key] as string] : [])),
    ...locationPaths(call.locations),
    ...(known?.locations ?? []),
  ]
  const patch = text(rawInput.patchText) ?? text(rawInput.patch)
  return {
    kind: kind ?? 'unknown',
    title: text(call.title) ?? known?.title ?? '',
    ...(text(rawInput.command) !== undefined ? {command: text(rawInput.command)} : {}),
    ...(patch !== undefined ? {patch} : {}),
    paths: [...new Set(paths)],
  }
}

// ---- The dialogue --------------------------------------------------------------------------------------------------

export type AcpOutcome =
  | {status: 'completed'; stopReason: string; text: string}
  | {status: 'failed'; reason: string; text: string}

export interface AcpDialogueOptions {
  cwd: string
  prompt: string
  judge: (request: AcpToolRequest) => Promise<AcpVerdict>
  /** Every `session/update` the agent sends: the live narration (CYAU-282). Informs; it cannot fail the session. */
  onUpdate?: (update: Record<string, unknown>) => void
  /** One line per decision and protocol anomaly, for the action log. */
  log?: (line: string) => void
}

export interface AcpDialogue {
  /** Starts the dialogue: `write` receives one JSON-RPC line at a time for the agent's stdin. */
  start(write: (line: string) => void): void
  /** A chunk of the agent's stdout. */
  push(chunk: Buffer | string): void
  /** The agent's stdout closed: a turn still open ends as failed. */
  end(): void
  /** Asks the agent to stop the turn (interruption or timeout); the process is ended by the executor anyway. */
  cancel(): void
  readonly done: Promise<AcpOutcome>
}

interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
}

const METHOD_NOT_FOUND = -32_601

/**
 * The client side of one session: `initialize` → `session/new` → `session/prompt`, answering the agent's permission
 * requests while the turn runs. The client offers no file system and no terminal, so every action of the agent goes
 * through its own tools — and through a permission request. The final answer is the agent's text after its last tool
 * call; the turn succeeds only when the prompt ends with `end_turn`.
 */
export function createAcpDialogue(options: AcpDialogueOptions): AcpDialogue {
  const log = (line: string): void => {
    try {
      options.log?.(line)
    } catch {
      // The log informs; it never fails the session.
    }
  }

  let write: ((line: string) => void) | undefined
  let nextId = 0
  let sessionId: string | undefined
  let answer = ''
  let finished = false
  const pending = new Map<number, Pending>()
  const tools = new Map<string, TrackedTool>()
  let settle!: (outcome: AcpOutcome) => void
  const done = new Promise<AcpOutcome>((resolve) => {
    settle = resolve
  })
  const finish = (outcome: AcpOutcome): void => {
    if (finished) return
    finished = true
    for (const waiting of pending.values()) waiting.reject(new Error('session ended'))
    pending.clear()
    settle(outcome)
  }

  const send = (message: Record<string, unknown>): void => {
    try {
      write?.(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`)
    } catch {
      finish({status: 'failed', reason: 'agent input closed', text: answer})
    }
  }

  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => new Promise((resolve, reject) => {
    if (finished) {
      reject(new Error('session ended'))
      return
    }

    nextId += 1
    pending.set(nextId, {resolve, reject})
    send({id: nextId, method, params})
  })

  const track = (update: Record<string, unknown>): void => {
    const id = text(update.toolCallId)
    if (!id) return
    const known = tools.get(id) ?? {rawInput: {}, locations: []}
    tools.set(id, {
      kind: text(update.kind) ?? known.kind,
      title: text(update.title) ?? known.title,
      rawInput: {...known.rawInput, ...(isRecord(update.rawInput) ? update.rawInput : {})},
      locations: [...new Set([...known.locations, ...locationPaths(update.locations)])],
    })
  }

  const onUpdate = (params: unknown): void => {
    if (!isRecord(params) || params.sessionId !== sessionId) return
    const update = params.update
    if (!isRecord(update)) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (isRecord(update.content) && update.content.type === 'text' && typeof update.content.text === 'string') {
          answer += update.content.text
        }

        break
      }

      case 'tool_call': {
        // The final answer is what the agent says after its last action, not its narration along the way.
        answer = ''
        track(update)
        break
      }

      case 'tool_call_update': {
        track(update)
        break
      }

      default: {
        break
      }
    }

    try {
      options.onUpdate?.(update)
    } catch {
      // The live narration informs; it never fails the session it accompanies.
    }
  }

  const answerPermission = async (id: unknown, params: unknown): Promise<void> => {
    const offered = isRecord(params) && Array.isArray(params.options) ? params.options.filter(isRecord) : []
    const option = (kind: string): string | undefined => text(offered.find((candidate) => candidate.kind === kind)?.optionId)
    const toolRequest = isRecord(params) && params.sessionId === sessionId ? readToolRequest(params, tools) : undefined
    let verdict: AcpVerdict
    if (toolRequest) {
      try {
        verdict = await options.judge(toolRequest)
      } catch {
        verdict = deny('judgement failed')
      }
    } else {
      verdict = deny('permission request not readable')
    }

    // Only a single, once-only approval is ever given: every next action is asked and judged again.
    const allowOnce = verdict.allowed ? option('allow_once') : undefined
    const reject = option('reject_once') ?? option('reject_always')
    const outcome = allowOnce
      ? {outcome: 'selected', optionId: allowOnce}
      : reject ? {outcome: 'selected', optionId: reject} : {outcome: 'cancelled'}
    const what = toolRequest ? `${toolRequest.kind}${toolRequest.command ? ` ${toolRequest.command}` : ''}` : 'unreadable'
    log(`[acp] permission ${allowOnce ? 'allowed' : 'refused'}: ${redactSecrets(what).slice(0, 300)} (${verdict.reason})`)
    if (!finished) send({id, result: {outcome}})
  }

  const onMessage = (message: Record<string, unknown>): void => {
    const method = text(message.method)
    if (method !== undefined && 'id' in message) {
      if (method === 'session/request_permission') {
        void answerPermission(message.id, message.params)
        return
      }

      log(`[acp] request not supported: ${method.slice(0, 100)}`)
      send({id: message.id, error: {code: METHOD_NOT_FOUND, message: 'Method not supported by this client'}})
      return
    }

    if (method === 'session/update') {
      onUpdate(message.params)
      return
    }

    if (method !== undefined) return
    const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined
    if (!waiting) return
    pending.delete(message.id as number)
    if (isRecord(message.error)) waiting.reject(new Error(text(message.error.message) ?? 'agent error'))
    else waiting.resolve(message.result)
  }

  const decoder = new StringDecoder('utf8')
  let line = ''
  let dropping = false
  const feed = (chunk: string): void => {
    let start = 0
    let index = chunk.indexOf('\n')
    while (index !== -1) {
      if (!dropping) handleLine(`${line}${chunk.slice(start, index)}`)
      line = ''
      dropping = false
      start = index + 1
      index = chunk.indexOf('\n', start)
    }

    if (dropping) return
    line += chunk.slice(start)
    if (Buffer.byteLength(line) > STREAM_MAX_LINE_BYTES) {
      line = ''
      dropping = true
    }
  }

  const handleLine = (raw: string): void => {
    if (raw.trim() === '') return
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      log('[acp] output line not readable as a protocol message')
      return
    }

    if (isRecord(parsed)) onMessage(parsed)
  }

  const run = async (): Promise<void> => {
    try {
      const init = await request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {fs: {readTextFile: false, writeTextFile: false}, terminal: false},
      })
      if (!isRecord(init) || init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error('agent speaks another protocol version')
      }

      const session = await request('session/new', {cwd: options.cwd, mcpServers: []})
      const id = isRecord(session) ? text(session.sessionId) : undefined
      if (!id) throw new Error('agent opened no session')
      sessionId = id
      const result = await request('session/prompt', {sessionId: id, prompt: [{type: 'text', text: options.prompt}]})
      const stopReason = isRecord(result) ? text(result.stopReason) : undefined
      if (!stopReason) throw new Error('turn ended without a stop reason')
      finish({status: 'completed', stopReason, text: answer})
    } catch (error) {
      finish({status: 'failed', reason: error instanceof Error ? error.message : 'protocol error', text: answer})
    }
  }

  return {
    start(writer) {
      write = writer
      void run()
    },
    push(chunk) {
      feed(typeof chunk === 'string' ? chunk : decoder.write(chunk))
    },
    end() {
      const rest = decoder.end()
      if (rest) feed(rest)
      if (!dropping && line !== '') handleLine(line)
      line = ''
      finish({status: 'failed', reason: 'agent closed its output before the turn ended', text: answer})
    },
    cancel() {
      if (sessionId && !finished) send({method: 'session/cancel', params: {sessionId}})
    },
    done,
  }
}

/** Creates the folders the sandbox opens for writing: a path that does not exist cannot be opened. */
export function ensureAcpStateDirs(profile: AcpAgentProfile): void {
  for (const dir of profile.stateDirs()) fs.mkdirSync(dir, {recursive: true})
}
