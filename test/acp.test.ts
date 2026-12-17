import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {describe, expect, it, vi} from 'vitest'
import {
  acpGuardrailHooks, acpPrompt, type AcpToolRequest, buildAcpArgv, createAcpDialogue, judgeToolRequest, readToolRequest,
  runGuardrailHook,
} from '../src/lib/acp'
import {OPENCODE_PROFILE, opencodeGatewayKey, opencodeProfile} from '../src/lib/acp-agents'
import {composeRetryRun} from '../src/lib/claude'
import {isWorkEngineId, reviewImplementer} from '../src/lib/route'
import {type AcpActionT, PlaybookSchema} from '../src/lib/schema'

// CYAU-288 — the agent protocol engine: playbook shape, sandbox argv, permission judgement and the dialogue.

function acpAction(partial: Record<string, unknown>): AcpActionT {
  const parsed = PlaybookSchema.parse({
    version: 1, actions: {a: {schedule: 'every 1m', type: 'acp', agent: 'opencode', containment: 'strong', ...partial}},
  }).actions.a
  if (parsed.type !== 'acp') throw new Error('expected acp')
  return parsed
}

describe('acp action in the playbook (DOD-1)', () => {
  it('accepts an OpenCode action in strong containment, read-only by default', () => {
    expect(acpAction({run: 'x'})).toMatchObject({type: 'acp', agent: 'opencode', sandbox: 'read-only'})
  })

  it('refuses an agent outside the closed list', () => {
    const result = PlaybookSchema.safeParse({
      version: 1, actions: {a: {schedule: 'every 1m', type: 'acp', agent: 'gemini', run: 'x', containment: 'strong'}},
    })
    expect(result.success).toBe(false)
  })

  it('refuses an acp action without strong containment, even without ticket or skill', () => {
    const result = PlaybookSchema.safeParse({version: 1, actions: {a: {schedule: 'every 1m', type: 'acp', agent: 'opencode', run: 'x'}}})
    expect(result.success).toBe(false)
    expect(JSON.stringify(result.error?.issues)).toContain('containment')
  })

  it('refuses a mode that does not confine the agent', () => {
    const result = PlaybookSchema.safeParse({
      version: 1, actions: {a: {schedule: 'every 1m', type: 'acp', agent: 'opencode', run: 'x', containment: 'strong', sandbox: 'danger-full-access'}},
    })
    expect(result.success).toBe(false)
  })

  it('accepts an acp ticket action', () => {
    const result = PlaybookSchema.safeParse({
      version: 1,
      actions: {a: {
        schedule: 'every 1m', type: 'acp', agent: 'opencode', run: 'x', containment: 'strong', cwd: 'repo',
        ticket: {project: 'CYAU', code: 'CYAU-1', repository: 'bussolabs/x'},
      }},
    })
    expect(result.success).toBe(true)
  })
})

describe('work engines', () => {
  it('OpenCode is a work engine the server can name; other names are not', () => {
    expect(isWorkEngineId('opencode')).toBe(true)
    expect(isWorkEngineId('gemini')).toBe(false)
  })

  it('OpenCode work stands as Codex work in the reviewer choice, so Claude reviews it', () => {
    expect(reviewImplementer('opencode')).toBe('codex')
    expect(reviewImplementer('claude')).toBe('claude')
  })
})

describe('buildAcpArgv (DOD-4)', () => {
  const cwd = '/srv/worktrees/CYAU/CYAU-1'

  it('hides canonical socket paths once when var/run is a symlink', () => {
    const args = buildAcpArgv(acpAction({run: 'x'}), OPENCODE_PROFILE, cwd, {
      resolvePath: (entry) => entry.replace('/var/run/', '/run/'),
    })
    const filesystem = args.find((arg) => arg.startsWith('permissions.automator-acp.filesystem=')) ?? ''
    expect(filesystem).not.toContain('/var/run/')
    expect(filesystem.split('"/run/docker.sock"="none"')).toHaveLength(2)
  })

  it('runs the agent protocol server inside the Codex sandbox', () => {
    const args = buildAcpArgv(acpAction({run: 'x'}), OPENCODE_PROFILE, cwd, {agent: {command: '/opt/opencode/bin/opencode', prefix: []}})
    expect(args.slice(0, 5)).toEqual(['sandbox', '-C', cwd, '--permission-profile', 'automator-acp'])
    expect(args.slice(args.indexOf('--'))).toEqual(['--', '/opt/opencode/bin/opencode', 'acp'])
  })

  it('a read phase reads the folder, writes no ticket folder, hides credentials and escape sockets', () => {
    const args = buildAcpArgv(acpAction({run: 'x'}), OPENCODE_PROFILE, cwd)
    const filesystem = args.find((arg) => arg.startsWith('permissions.automator-acp.filesystem=')) ?? ''
    expect(filesystem).toContain(`"${cwd}"="read"`)
    expect(filesystem).not.toContain(`"${cwd}"="write"`)
    expect(filesystem).toContain(`"${path.join(os.homedir(), '.config/gh')}"="none"`)
    expect(filesystem).toContain(`"${path.join(os.homedir(), '.codex')}"="none"`)
    expect(filesystem).toContain('"/run/docker.sock"="none"')
    expect(filesystem).toContain(`"${path.join(os.homedir(), '.local', 'share', 'opencode')}"="write"`)
  })

  it('reaches only the skills hosts plus the model provider', () => {
    const args = buildAcpArgv(acpAction({run: 'x'}), OPENCODE_PROFILE, cwd)
    const domains = args.find((arg) => arg.startsWith('permissions.automator-acp.network.domains=')) ?? ''
    expect(domains).toContain('"openrouter.ai"="allow"')
    expect(domains).toContain('"github.com"="allow"')
    expect(args).toContain('features.network_proxy=true')
  })

  it('does not start without a working folder', () => {
    expect(() => buildAcpArgv(acpAction({run: 'x'}), OPENCODE_PROFILE, undefined)).toThrow()
  })
})

describe('acpPrompt', () => {
  it('a phase skill is pointed at like Codex, with the trusted preamble after it', () => {
    const action = acpAction({
      run: composeRetryRun('# Piano approvato', 'placeholder'),
      skill: {command: '/closeyourit-skills:autopilot', args: 'CYAU-1', plugin_dir: '/skills/current'},
    })
    expect(acpPrompt(action)).toBe('Use $autopilot at /skills/current/skills/autopilot/SKILL.md with this input: CYAU-1\n\n# Piano approvato')
  })

  it('an inline action sends its prompt', () => {
    expect(acpPrompt(acpAction({run: 'describe the repository'}))).toBe('describe the repository')
  })
})

describe('OpenCode profile', () => {
  it('asks before every action, denies the tools that leave the allowed network, and carries the key', () => {
    const env = OPENCODE_PROFILE.env({model: 'moonshotai/kimi-k2', credential: 'sk-or-v1-test'})
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}') as {model: string; permission: Record<string, string>}
    expect(config.model).toBe('openrouter/moonshotai/kimi-k2')
    expect(config.permission['*']).toBe('ask')
    expect(config.permission.webfetch).toBe('deny')
    expect(config.permission.task).toBe('deny')
    expect(env.OPENROUTER_API_KEY).toBe('sk-or-v1-test')
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1')
  })

  it('takes the model from the action, and none means none', () => {
    expect(OPENCODE_PROFILE.model(acpAction({run: 'x', model: 'moonshotai/kimi-k2'}))).toBe('moonshotai/kimi-k2')
  })
})

describe('OpenCode profile on the local model gateway', () => {
  const local = opencodeProfile({
    localBaseUrl: 'https://ai.example.test/v1', workModel: 'vlm-fast', env: {AUTOMATOR_OPENCODE_API_KEY: 'sk-local-test'},
  })

  it('works with the machine model, not the OpenRouter one the server names', () => {
    expect(local.model(acpAction({run: 'x', model: 'moonshotai/kimi-k2'}))).toBe('vlm-fast')
  })

  it('reaches only the gateway host, not OpenRouter', () => {
    expect(local.domains).toEqual(['ai.example.test'])
    const domains = buildAcpArgv(acpAction({run: 'x'}), local, '/w')
      .find((arg) => arg.startsWith('permissions.automator-acp.network.domains=')) ?? ''
    expect(domains).toContain('"ai.example.test"="allow"')
    expect(domains).not.toContain('openrouter.ai')
  })

  it('uses the gateway key of the machine, and none means none', () => {
    expect(local.credential()).toBe('sk-local-test')
    expect(opencodeProfile({localBaseUrl: 'https://ai.example.test/v1', workModel: 'vlm-fast', env: {}, storedKey: () => undefined})
      .credential())
      .toBeUndefined()
  })

  it('reads the gateway key from the credential store when the environment has none', () => {
    const stored = opencodeProfile({
      localBaseUrl: 'https://ai.example.test/v1', workModel: 'vlm-fast', env: {}, storedKey: () => 'sk-stored-test',
    })
    expect(stored.credential()).toBe('sk-stored-test')
    const both = opencodeProfile({
      localBaseUrl: 'https://ai.example.test/v1', workModel: 'vlm-fast',
      env: {AUTOMATOR_OPENCODE_API_KEY: 'sk-local-test'}, storedKey: () => 'sk-stored-test',
    })
    expect(both.credential()).toBe('sk-local-test')
  })

  it('tells doctor the same key a session gets: environment first, then the credential store', () => {
    expect(opencodeGatewayKey({AUTOMATOR_OPENCODE_API_KEY: ' sk-env '}, () => 'sk-stored')).toBe('sk-env')
    expect(opencodeGatewayKey({}, () => 'sk-stored')).toBe('sk-stored')
    expect(opencodeGatewayKey({AUTOMATOR_OPENCODE_API_KEY: ' '}, () => undefined)).toBeUndefined()
  })

  it('points OpenCode at the gateway as its only provider, still asking before every action', () => {
    const env = local.env({model: 'vlm-fast', credential: 'sk-local-test'})
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      enabled_providers: string[]; model: string; permission: Record<string, string>
      provider: Record<string, {npm: string; options: {baseURL: string; apiKey: string}; models: Record<string, unknown>}>
    }
    expect(config.enabled_providers).toEqual(['dgx'])
    expect(config.model).toBe('dgx/vlm-fast')
    expect(config.provider.dgx.npm).toBe('@ai-sdk/openai-compatible')
    expect(config.provider.dgx.options.baseURL).toBe('https://ai.example.test/v1')
    expect(config.provider.dgx.options.apiKey).toBe('{env:AUTOMATOR_OPENCODE_API_KEY}')
    expect(Object.keys(config.provider.dgx.models)).toEqual(['vlm-fast'])
    expect(config.permission['*']).toBe('ask')
    expect(env.AUTOMATOR_OPENCODE_API_KEY).toBe('sk-local-test')
    expect(env.OPENROUTER_API_KEY).toBeUndefined()
    expect(env.OPENCODE_CONFIG_CONTENT).not.toContain('sk-local-test')
  })
})

describe('readToolRequest', () => {
  it('reads the command from the request', () => {
    expect(readToolRequest({sessionId: 's', toolCall: {toolCallId: 't1', kind: 'execute', rawInput: {command: 'pnpm test'}}}))
      .toEqual({kind: 'execute', title: '', command: 'pnpm test', paths: []})
  })

  it('completes a bare request with the tool call announced before under the same id', () => {
    const tracked = new Map([['t1', {kind: 'edit', title: 'edit', rawInput: {filePath: '/w/a.ts'}, locations: ['/w/a.ts']}]])
    expect(readToolRequest({sessionId: 's', toolCall: {toolCallId: 't1', title: 'edit'}}, tracked))
      .toMatchObject({kind: 'edit', paths: ['/w/a.ts']})
  })

  it('a request without a tool call is unreadable', () => {
    expect(readToolRequest({sessionId: 's'})).toBeUndefined()
    expect(readToolRequest('garbage')).toBeUndefined()
  })

  it('a tool call without a kind stays unknown', () => {
    expect(readToolRequest({toolCall: {toolCallId: 'x'}})?.kind).toBe('unknown')
  })
})

describe('judgeToolRequest (DOD-2, DOD-3)', () => {
  const cwd = '/srv/worktrees/CYAU/CYAU-1'
  const hooks = {bash: ['bash-hook-1', 'bash-hook-2'], edit: ['edit-hook']}
  const allowAll = () => vi.fn(async () => ({allowed: true, reason: 'ok'}))
  const request = (fields: Partial<AcpToolRequest>): AcpToolRequest => ({kind: 'execute', title: '', paths: [], ...fields})

  it('Scenario 2: a production command is refused by the command policy before any hook runs', async () => {
    const runHook = allowAll()
    const verdict = await judgeToolRequest(request({command: 'cyi run -p CYAU -e production -- bin/rails runner x'}), {cwd, hooks, runHook})
    expect(verdict.allowed).toBe(false)
    expect(verdict.reason).toContain('command policy')
    expect(runHook).not.toHaveBeenCalled()
  })

  it('a push to main and a destructive database command are refused', async () => {
    const runHook = allowAll()
    expect((await judgeToolRequest(request({command: 'git push origin main'}), {cwd, hooks, runHook})).allowed).toBe(false)
    expect((await judgeToolRequest(request({command: 'bin/rails db:drop'}), {cwd, hooks, runHook})).allowed).toBe(false)
  })

  it('Scenario 3: the project tests pass the policy and every Bash hook', async () => {
    const runHook = allowAll()
    const verdict = await judgeToolRequest(request({command: 'pnpm vitest run test/acp.test.ts'}), {cwd, hooks, runHook})
    expect(verdict.allowed).toBe(true)
    expect(runHook).toHaveBeenCalledTimes(2)
    expect(runHook).toHaveBeenCalledWith('bash-hook-1', expect.objectContaining({
      tool_name: 'Bash', tool_input: {command: 'pnpm vitest run test/acp.test.ts'}, cwd, hook_event_name: 'PreToolUse',
    }), cwd)
  })

  it('a hook that refuses wins over the policy', async () => {
    const runHook = vi.fn(async (command: string) => ({allowed: command !== 'bash-hook-2', reason: 'blocked by hook'}))
    const verdict = await judgeToolRequest(request({command: 'node scripts/x.js'}), {cwd, hooks, runHook})
    expect(verdict).toEqual({allowed: false, reason: 'blocked by hook'})
  })

  it('Scenario 5: an edit is judged by the worktree hook for every file and for the patch', async () => {
    const runHook = allowAll()
    await judgeToolRequest(request({kind: 'edit', paths: ['src/a.ts'], patch: '*** Begin Patch'}), {cwd, hooks, runHook})
    expect(runHook).toHaveBeenCalledWith('edit-hook', expect.objectContaining({tool_name: 'apply_patch'}), cwd)
    expect(runHook).toHaveBeenCalledWith('edit-hook', expect.objectContaining({
      tool_name: 'Write', tool_input: {file_path: path.join(cwd, 'src/a.ts')},
    }), cwd)
  })

  it('an edit outside the ticket folder refused by the hook is refused', async () => {
    const runHook = vi.fn(async () => ({allowed: false, reason: 'guardrail worktree'}))
    const verdict = await judgeToolRequest(request({kind: 'edit', paths: ['/etc/passwd']}), {cwd, hooks, runHook})
    expect(verdict.allowed).toBe(false)
  })

  it('Scenario 4: an unreadable command, an edit without target, an unknown kind are refused', async () => {
    const runHook = allowAll()
    expect((await judgeToolRequest(request({}), {cwd, hooks, runHook})).allowed).toBe(false)
    expect((await judgeToolRequest(request({kind: 'edit'}), {cwd, hooks, runHook})).allowed).toBe(false)
    for (const kind of ['fetch', 'delete', 'move', 'other', 'unknown']) {
      expect((await judgeToolRequest(request({kind, command: 'ls'}), {cwd, hooks, runHook})).allowed).toBe(false)
    }

    expect(runHook).not.toHaveBeenCalled()
  })

  it('reads and searches pass: the sandbox decides what can be read', async () => {
    const runHook = allowAll()
    expect((await judgeToolRequest(request({kind: 'read', paths: ['a.ts']}), {cwd, hooks, runHook})).allowed).toBe(true)
    expect((await judgeToolRequest(request({kind: 'search'}), {cwd, hooks, runHook})).allowed).toBe(true)
  })

  it('no hooks to run means refused', async () => {
    const verdict = await judgeToolRequest(request({command: 'ls'}), {cwd, hooks: {bash: [], edit: []}, runHook: allowAll()})
    expect(verdict.allowed).toBe(false)
  })
})

describe('runGuardrailHook', () => {
  it('exit 0 allows, exit 2 refuses with the first line of stderr, the payload arrives on stdin', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hook-'))
    const out = path.join(dir, 'payload.json')
    expect(await runGuardrailHook(`cat > ${out}`, {tool_name: 'Bash'}, dir)).toMatchObject({allowed: true})
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({tool_name: 'Bash'})
    expect(await runGuardrailHook('echo "guardrail: no" >&2; exit 2', {}, dir)).toEqual({allowed: false, reason: 'guardrail: no'})
    expect((await runGuardrailHook('exit 1', {}, dir)).allowed).toBe(false)
    fs.rmSync(dir, {recursive: true, force: true})
  })
})

describe('acpGuardrailHooks', () => {
  const write = (settings: unknown): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-settings-'))
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, JSON.stringify(settings))
    return file
  }

  it('takes the Bash and edit hooks of the installed settings', () => {
    const file = write({hooks: {PreToolUse: [
      {matcher: 'Bash', hooks: [{type: 'command', command: 'node block-production.mjs'}]},
      {matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{type: 'command', command: 'node require-worktree.mjs'}]},
    ]}})
    expect(acpGuardrailHooks(file, acpAction({run: 'x'}), '/w')).toEqual({
      bash: ['node block-production.mjs'], edit: ['node require-worktree.mjs'],
    })
  })

  it('missing or surprising hooks stop the session before it starts', () => {
    expect(() => acpGuardrailHooks(write({hooks: {PreToolUse: []}}), acpAction({run: 'x'}), '/w')).toThrow()
    expect(() => acpGuardrailHooks(write({hooks: {PreToolUse: [
      {matcher: 'Bash', hooks: [{type: 'command', command: 'x'}]},
    ]}}), acpAction({run: 'x'}), '/w')).toThrow()
    expect(() => acpGuardrailHooks(write({hooks: {PreToolUse: [
      {matcher: 'Bash', hooks: [{type: 'command', command: 'x'}]},
      {matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{type: 'command', command: 'y'}]},
      {matcher: 'Read', hooks: [{type: 'command', command: 'z'}]},
    ]}}), acpAction({run: 'x'}), '/w')).toThrow()
  })
})

/** A scripted agent on the other side of the dialogue: it receives each line the client writes. */
function talk(onMessage: (message: Record<string, any>, send: (message: Record<string, unknown>) => void) => void) {
  const written: Array<Record<string, any>> = []
  let dialogue!: ReturnType<typeof createAcpDialogue>
  const send = (message: Record<string, unknown>): void => {
    queueMicrotask(() => dialogue.push(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`))
  }

  const write = (line: string): void => {
    const message = JSON.parse(line) as Record<string, any>
    written.push(message)
    onMessage(message, send)
  }

  return {written, send, attach: (created: ReturnType<typeof createAcpDialogue>) => {
    dialogue = created
    created.start(write)
  }}
}

const handshake = (message: Record<string, any>, send: (message: Record<string, unknown>) => void): boolean => {
  if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 1, agentCapabilities: {}}})
  else if (message.method === 'session/new') send({id: message.id, result: {sessionId: 'ses_1'}})
  else return false
  return true
}

describe('createAcpDialogue', () => {
  it('opens the session in the folder, sends the instruction, judges a request and returns the final answer', async () => {
    let promptId: unknown
    const judge = vi.fn(async (request: AcpToolRequest) => ({allowed: request.command === 'pnpm test', reason: 'test'}))
    const updates: Array<Record<string, unknown>> = []
    const agent = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') {
        promptId = message.id
        send({method: 'session/update', params: {sessionId: 'ses_1', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Looking. '}}}})
        send({method: 'session/update', params: {sessionId: 'ses_1', update: {
          sessionUpdate: 'tool_call', toolCallId: 'call_1', kind: 'execute', status: 'pending', rawInput: {command: 'pnpm test'},
        }}})
        send({id: 'perm_1', method: 'session/request_permission', params: {sessionId: 'ses_1', toolCall: {toolCallId: 'call_1'}, options: [
          {optionId: 'always', kind: 'allow_always', name: 'Always'},
          {optionId: 'once', kind: 'allow_once', name: 'Once'},
          {optionId: 'reject', kind: 'reject_once', name: 'Reject'},
        ]}})
      } else if (message.id === 'perm_1') {
        send({method: 'session/update', params: {sessionId: 'ses_1', update: {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: '{"state":"delivered"}'}}}})
        send({id: promptId, result: {stopReason: 'end_turn'}})
      }
    })
    const dialogue = createAcpDialogue({cwd: '/w', prompt: 'Use $autopilot', judge, onUpdate: (update) => updates.push(update)})
    agent.attach(dialogue)

    await expect(dialogue.done).resolves.toEqual({status: 'completed', stopReason: 'end_turn', text: '{"state":"delivered"}'})
    expect(agent.written[0]).toMatchObject({method: 'initialize', params: {protocolVersion: 1, clientCapabilities: {terminal: false}}})
    expect(agent.written[1]).toMatchObject({method: 'session/new', params: {cwd: '/w', mcpServers: []}})
    expect(agent.written[2]).toMatchObject({method: 'session/prompt', params: {sessionId: 'ses_1', prompt: [{type: 'text', text: 'Use $autopilot'}]}})
    // Only a once-only approval, never «always».
    expect(agent.written[3]).toEqual({jsonrpc: '2.0', id: 'perm_1', result: {outcome: {outcome: 'selected', optionId: 'once'}}})
    expect(judge).toHaveBeenCalledWith(expect.objectContaining({kind: 'execute', command: 'pnpm test'}))
    expect(updates.map((update) => update.sessionUpdate)).toEqual(['agent_message_chunk', 'tool_call', 'agent_message_chunk'])
  })

  it('a refused or unreadable request selects the reject option; without one, the request is cancelled', async () => {
    let promptId: unknown
    const log: string[] = []
    const agent = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') {
        promptId = message.id
        send({id: 'p1', method: 'session/request_permission', params: {sessionId: 'ses_1', options: [{optionId: 'no', kind: 'reject_once'}]}})
        send({id: 'p2', method: 'session/request_permission', params: {sessionId: 'ses_1', toolCall: {toolCallId: 'c', kind: 'execute', rawInput: {command: 'kamal deploy'}}, options: [{optionId: 'yes', kind: 'allow_once'}]}})
      } else if (message.id === 'p2') {
        send({id: promptId, result: {stopReason: 'end_turn'}})
      }
    })
    const dialogue = createAcpDialogue({
      cwd: '/w', prompt: 'p', log: (line) => log.push(line),
      judge: async () => ({allowed: false, reason: 'command policy'}),
    })
    agent.attach(dialogue)
    await dialogue.done

    expect(agent.written.find((message) => message.id === 'p1')).toMatchObject({result: {outcome: {outcome: 'selected', optionId: 'no'}}})
    expect(agent.written.find((message) => message.id === 'p2')).toMatchObject({result: {outcome: {outcome: 'cancelled'}}})
    expect(log.join('\n')).toContain('permission refused: unreadable')
    expect(log.join('\n')).toContain('permission refused: execute kamal deploy (command policy)')
  })

  it('a request for another session is not judged', async () => {
    let promptId: unknown
    const judge = vi.fn(async () => ({allowed: true, reason: 'x'}))
    const agent = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') {
        promptId = message.id
        send({id: 'p1', method: 'session/request_permission', params: {sessionId: 'other', toolCall: {toolCallId: 'c', kind: 'read'}, options: [{optionId: 'yes', kind: 'allow_once'}, {optionId: 'no', kind: 'reject_once'}]}})
      } else if (message.id === 'p1') {
        send({id: promptId, result: {stopReason: 'end_turn'}})
      }
    })
    const dialogue = createAcpDialogue({cwd: '/w', prompt: 'p', judge})
    agent.attach(dialogue)
    await dialogue.done
    expect(judge).not.toHaveBeenCalled()
    expect(agent.written.find((message) => message.id === 'p1')).toMatchObject({result: {outcome: {optionId: 'no'}}})
  })

  it('the client offers no file system nor terminal: such requests get an error', async () => {
    let promptId: unknown
    const agent = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') {
        promptId = message.id
        send({id: 7, method: 'fs/write_text_file', params: {sessionId: 'ses_1', path: '/etc/x', content: 'y'}})
      } else if (message.id === 7) {
        send({id: promptId, result: {stopReason: 'end_turn'}})
      }
    })
    const dialogue = createAcpDialogue({cwd: '/w', prompt: 'p', judge: async () => ({allowed: true, reason: 'x'})})
    agent.attach(dialogue)
    await dialogue.done
    expect(agent.written.find((message) => message.id === 7)).toMatchObject({error: {code: -32_601}})
  })

  it('a turn that does not end normally, another protocol version or an agent error are not a completed turn', async () => {
    const versions = talk((message, send) => {
      if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 99}})
    })
    const wrongVersion = createAcpDialogue({cwd: '/w', prompt: 'p', judge: async () => ({allowed: true, reason: 'x'})})
    versions.attach(wrongVersion)
    await expect(wrongVersion.done).resolves.toMatchObject({status: 'failed', reason: 'agent speaks another protocol version'})

    const failing = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') send({id: message.id, error: {code: -32_000, message: 'model unavailable'}})
    })
    const errored = createAcpDialogue({cwd: '/w', prompt: 'p', judge: async () => ({allowed: true, reason: 'x'})})
    failing.attach(errored)
    await expect(errored.done).resolves.toMatchObject({status: 'failed', reason: 'model unavailable'})
  })

  it('the agent output closing before the turn ends is a failure; cancel asks the agent to stop the turn', async () => {
    const agent = talk((message, send) => {
      handshake(message, send)
    })
    const dialogue = createAcpDialogue({cwd: '/w', prompt: 'p', judge: async () => ({allowed: true, reason: 'x'})})
    agent.attach(dialogue)
    await vi.waitFor(() => expect(agent.written.some((message) => message.method === 'session/prompt')).toBe(true))
    dialogue.cancel()
    expect(agent.written.at(-1)).toEqual({jsonrpc: '2.0', method: 'session/cancel', params: {sessionId: 'ses_1'}})
    dialogue.end()
    await expect(dialogue.done).resolves.toMatchObject({status: 'failed', reason: 'agent closed its output before the turn ended'})
  })

  it('a line that is not a protocol message is skipped, split lines are joined', async () => {
    let promptId: unknown
    const log: string[] = []
    const dialogue = createAcpDialogue({cwd: '/w', prompt: 'p', log: (line) => log.push(line), judge: async () => ({allowed: true, reason: 'x'})})
    const agent = talk((message, send) => {
      if (handshake(message, send)) return
      if (message.method === 'session/prompt') {
        promptId = message.id
        queueMicrotask(() => {
          dialogue.push('not json\n')
          const line = `${JSON.stringify({jsonrpc: '2.0', id: promptId, result: {stopReason: 'end_turn'}})}\n`
          dialogue.push(Buffer.from(line.slice(0, 10)))
          dialogue.push(Buffer.from(line.slice(10)))
        })
      }
    })
    agent.attach(dialogue)
    await expect(dialogue.done).resolves.toMatchObject({status: 'completed', stopReason: 'end_turn'})
    expect(log).toContain('[acp] output line not readable as a protocol message')
  })
})
