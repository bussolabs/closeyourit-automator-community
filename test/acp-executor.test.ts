import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

// CYAU-288 — an ACP session through the real executor: argv, environment, dialogue on stdio, permission judgement,
// outcome and timeout. The agent is a scripted fake process; the organization key is stubbed.

const key = vi.hoisted(() => ({value: 'sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' as string | undefined}))
vi.mock('../src/lib/org-openrouter-credential', () => ({orgOpenrouterKey: () => key.value}))

const {runAction} = await import('../src/lib/executor')
const {AcpRuntime} = await import('../src/lib/runtime')
type ChildLike = import('../src/lib/executor').ChildLike
type SpawnFn = import('../src/lib/executor').SpawnFn
type RunContext = import('../src/lib/executor').RunContext
type Action = import('../src/lib/schema').Action

type Message = Record<string, any>
type Agent = (message: Message, send: (message: Message) => void) => void

interface Spawned {
  cmd: string
  args: string[]
  opts: Parameters<SpawnFn>[2]
  written: Message[]
}

function fakeAgent(agent: Agent, exitDelay = 0): {spawn: SpawnFn; spawned: Spawned[]; kill: (pid: number, signal: NodeJS.Signals) => void} {
  const spawned: Spawned[] = []
  let close: ((code: number | null) => void) | undefined
  const spawn: SpawnFn = (cmd, args, opts) => {
    const written: Message[] = []
    spawned.push({cmd, args, opts, written})
    let onData: ((chunk: string) => void) | undefined
    let onClose: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined
    let closed = false
    close = (code) => queueMicrotask(() => {
      if (closed) return
      closed = true
      onClose?.(code, null)
    })
    const send = (message: Message): void => {
      queueMicrotask(() => onData?.(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`))
    }

    const child: ChildLike = {
      pid: 4242,
      stdin: {
        write(data: string) {
          for (const line of data.split('\n').filter(Boolean)) {
            const message = JSON.parse(line) as Message
            written.push(message)
            agent(message, send)
          }

          return true
        },
        end() {
          if (exitDelay) setTimeout(() => close?.(0), exitDelay)
          else close?.(0)
        },
        on: () => undefined,
      },
      stdout: {on: (_event, cb) => { onData = cb as (chunk: string) => void }},
      stderr: {on: () => undefined},
      on: (event: string, cb: unknown) => {
        if (event === 'close') onClose = cb as typeof onClose
      },
      kill: () => true,
    } as ChildLike
    return child
  }

  return {spawn, spawned, kill: () => close?.(null)}
}

/** The usual agent: handshake, then one permission request for `command`, then the final answer. */
function agentAsking(command: string, answer: string): Agent {
  let promptId: unknown
  return (message, send) => {
    if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 1}})
    else if (message.method === 'session/new') send({id: message.id, result: {sessionId: 'ses_1'}})
    else if (message.method === 'session/prompt') {
      promptId = message.id
      send({method: 'session/update', params: {sessionId: 'ses_1', update: {
        sessionUpdate: 'tool_call', toolCallId: 'c1', kind: 'execute', status: 'pending', rawInput: {command},
      }}})
      send({id: 'p1', method: 'session/request_permission', params: {sessionId: 'ses_1', toolCall: {toolCallId: 'c1'}, options: [
        {optionId: 'once', kind: 'allow_once', name: 'Allow'}, {optionId: 'reject', kind: 'reject_once', name: 'Reject'},
      ]}})
    } else if (message.id === 'p1') {
      send({method: 'session/update', params: {sessionId: 'ses_1', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: answer}}}})
      send({id: promptId, result: {stopReason: 'end_turn'}})
    }
  }
}

let dir: string
let previousConfig: string | undefined
let previousHome: string | undefined

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-exec-'))
  previousConfig = process.env.AUTOMATOR_CONFIG_DIR
  previousHome = process.env.HOME
  process.env.AUTOMATOR_CONFIG_DIR = path.join(dir, 'config')
  process.env.HOME = path.join(dir, 'home')
  fs.mkdirSync(path.join(dir, 'config', 'guardrails'), {recursive: true})
  fs.mkdirSync(path.join(dir, 'work'), {recursive: true})
  fs.writeFileSync(path.join(dir, 'config', 'guardrails', 'settings.json'), JSON.stringify({hooks: {PreToolUse: [
    {matcher: 'Bash', hooks: [{type: 'command', command: 'bash-hook'}]},
    {matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{type: 'command', command: 'edit-hook'}]},
  ]}}))
  key.value = ['unit', 'test', 'only'].join('-')
})

afterEach(() => {
  vi.useRealTimers()
  if (previousConfig === undefined) delete process.env.AUTOMATOR_CONFIG_DIR
  else process.env.AUTOMATOR_CONFIG_DIR = previousConfig
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  fs.rmSync(dir, {recursive: true, force: true})
})

function action(fields: Record<string, unknown> = {}): Action {
  return {
    type: 'acp', agent: 'opencode', run: 'describe the repository', schedule: 'every 1m', sandbox: 'read-only',
    model: 'moonshotai/kimi-k2', cwd: path.join(dir, 'work'), containment: 'process-group', enabled: true, catch_up: false,
    ...fields,
  } as Action
}

function context(spawn: SpawnFn, extra: Partial<RunContext> = {}): RunContext {
  const work = path.join(dir, 'work')
  return {
    playbookDir: dir,
    logDir: path.join(dir, 'logs'),
    now: new Date('2026-11-05T10:00:00Z'),
    spawn,
    authorizedCwd: work,
    authorizeCwd: (cwd) => cwd,
    resolveExecutable: (command) => `/usr/bin/${command}`,
    resolveAcpAgent: async () => ({command: '/opt/opencode/bin/opencode', prefix: []}),
    runGuardrailHook: async () => ({allowed: true, reason: 'ok'}),
    ...extra,
  }
}

describe('runAction · acp (WI-2, WI-3)', () => {
  it('Scenario 1: starts OpenCode in the Codex sandbox, talks on stdio, and returns the final answer', async () => {
    const {spawn, spawned} = fakeAgent(agentAsking('pnpm test', '{"state":"delivered"}'))
    const hooks: string[] = []
    const result = await runAction('work', action(), context(spawn, {
      runGuardrailHook: async (command) => {
        hooks.push(command)
        return {allowed: true, reason: 'ok'}
      },
    }))

    expect(result).toMatchObject({status: 'success', errorCode: null, stdout: '{"state":"delivered"}'})
    const [session] = spawned
    expect(session.cmd).toBe('/usr/bin/codex')
    expect(session.args.slice(0, 3)).toEqual(['sandbox', '-C', path.join(dir, 'work')])
    expect(session.args.slice(session.args.indexOf('--'))).toEqual(['--', '/opt/opencode/bin/opencode', 'acp'])
    expect(session.opts.stdio[0]).toBe('pipe')
    expect(session.opts.env.OPENROUTER_API_KEY).toBe(key.value)
    expect(JSON.parse(session.opts.env.OPENCODE_CONFIG_CONTENT ?? '{}')).toMatchObject({permission: {'*': 'ask'}})
    // Scenario 3: the tests are judged by the hooks and allowed.
    expect(hooks).toEqual(['bash-hook'])
    expect(session.written.find((message) => message.id === 'p1')).toMatchObject({result: {outcome: {optionId: 'once'}}})
    // The key never reaches the log.
    expect(fs.readFileSync(result.logPath, 'utf8')).not.toContain(key.value)
  })

  it('Scenario 2: a production command is refused, logged, and the hooks are not even asked', async () => {
    const {spawn, spawned} = fakeAgent(agentAsking('cyi run -p CYAU -e production -- bin/rails runner x', 'done'))
    const runGuardrailHook = vi.fn(async () => ({allowed: true, reason: 'ok'}))
    const result = await runAction('work', action(), context(spawn, {runGuardrailHook}))

    expect(spawned[0].written.find((message) => message.id === 'p1')).toMatchObject({result: {outcome: {optionId: 'reject'}}})
    expect(runGuardrailHook).not.toHaveBeenCalled()
    expect(fs.readFileSync(result.logPath, 'utf8')).toContain('[acp] permission refused: execute cyi run')
  })

  it('no named model, or no organization key: no session starts', async () => {
    const noModel = fakeAgent(agentAsking('ls', 'x'))
    const withoutModel = await runAction('work', action({model: undefined}), context(noModel.spawn))
    expect(withoutModel).toMatchObject({status: 'failure', errorCode: 'C400-EXEC-004'})
    expect(noModel.spawned).toHaveLength(0)

    key.value = undefined
    const noKey = fakeAgent(agentAsking('ls', 'x'))
    const withoutKey = await runAction('work', action(), context(noKey.spawn))
    expect(withoutKey.status).toBe('failure')
    expect(noKey.spawned).toHaveLength(0)
  })

  it('guardrail hooks missing from the settings: no session starts', async () => {
    fs.writeFileSync(path.join(dir, 'config', 'guardrails', 'settings.json'), JSON.stringify({hooks: {PreToolUse: []}}))
    const {spawn, spawned} = fakeAgent(agentAsking('ls', 'x'))
    const result = await runAction('work', action(), context(spawn))
    expect(result.status).toBe('failure')
    expect(spawned).toHaveLength(0)
  })

  it('a turn that ends otherwise than end_turn is a failure', async () => {
    const {spawn} = fakeAgent((message, send) => {
      if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 1}})
      else if (message.method === 'session/new') send({id: message.id, result: {sessionId: 'ses_1'}})
      else if (message.method === 'session/prompt') send({id: message.id, result: {stopReason: 'refusal'}})
    })
    const result = await runAction('work', action(), context(spawn))
    expect(result).toMatchObject({status: 'failure', errorCode: 'C001-EXEC-003'})
  })

  it('Scenario 7: past the phase time the turn is cancelled and the agent ended', async () => {
    vi.useFakeTimers()
    const {spawn, spawned, kill} = fakeAgent((message, send) => {
      if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 1}})
      else if (message.method === 'session/new') send({id: message.id, result: {sessionId: 'ses_1'}})
    })
    const pending = runAction('work', action({timeout: 1}), context(spawn, {kill}))
    await vi.advanceTimersByTimeAsync(7_000)
    const result = await pending

    expect(result.status).toBe('timeout')
    expect(spawned[0].written.some((message) => message.method === 'session/cancel')).toBe(true)
  })

  it('a completed turn stays successful when the deadline falls during process exit', async () => {
    vi.useFakeTimers()
    const {spawn, kill} = fakeAgent(agentAsking('pnpm test', 'done'), 1500)
    const pending = runAction('work', action({timeout: 1}), context(spawn, {kill}))
    await vi.advanceTimersByTimeAsync(7_000)
    expect(await pending).toMatchObject({status: 'success', stdout: 'done'})
  })
})

describe('AcpRuntime', () => {
  it('refuses to start without the guardrails (C412), before any spawn', async () => {
    const {spawn, spawned} = fakeAgent(agentAsking('ls', 'x'))
    const result = await new AcpRuntime({spawn, guardrailsInstalled: () => false})
      .execute('work', action(), context(spawn)).result
    expect(result.status).toBe('failure')
    expect(result.errorCode).toMatch(/412/)
    expect(spawned).toHaveLength(0)
  })

  it('health is the agent CLI answering --version', async () => {
    const calls: string[] = []
    const spawn: SpawnFn = (cmd, args) => {
      calls.push([cmd, ...args].join(' '))
      return {
        pid: 1, stdout: null, stderr: null, kill: () => true,
        on: (event: string, cb: unknown) => {
          if (event === 'close') queueMicrotask(() => (cb as (code: number) => void)(0))
        },
      } as ChildLike
    }

    await expect(new AcpRuntime({spawn}).healthCheck()).resolves.toEqual({available: true})
    expect(calls).toEqual(['opencode --version'])
  })
})
