import {describe, expect, it} from 'vitest'
import {AttemptConversation} from '../src/lib/attempt-conversation'

describe('attempt conversation', () => {
  it('records visible Claude messages and tool names in order without raw tool data or thinking', () => {
    const history = new AttemptConversation()
    history.record('claude', {type: 'assistant', message: {content: [
      {type: 'thinking', thinking: 'hidden'},
      {type: 'text', text: 'Checking tests'},
      {type: 'tool_use', name: 'Read', input: {file_path: 'hidden'}},
    ]}})
    history.record('claude', {type: 'user', message: {content: [{type: 'tool_result', content: 'hidden'}]}})
    history.record('claude', {type: 'user', message: {content: [{type: 'text', text: 'Please retry'}]}})
    const snapshot = history.snapshot()
    expect(snapshot.messages.map(m => m.role)).toEqual(['assistant', 'tool', 'tool', 'user'])
    expect(snapshot.messages.map(m => m.text)).toEqual(['Checking tests', expect.stringMatching(/Read.*omitted/), expect.stringMatching(/omitted/), 'Please retry'])
    expect(JSON.stringify(snapshot)).not.toContain('hidden')
    expect(snapshot.truncated).toBe(true)
  })

  it('records Codex command names, missing results and terminal errors without exposing other fields', () => {
    const history = new AttemptConversation()
    history.record('codex', {type: 'item.completed', item: {type: 'reasoning', text: 'hidden'}})
    history.record('codex', {type: 'item.started', item: {type: 'command_execution', command: 'hidden'}})
    history.record('codex', {type: 'item.completed', item: {type: 'command_execution', aggregated_output: 'hidden'}})
    history.record('codex', {type: 'item.completed', item: {type: 'agent_message', text: 'Tests failed'}})
    history.record('codex', {type: 'turn.failed', error: {message: 'hidden'}})
    const snapshot = history.snapshot()
    expect(snapshot.messages.map(m => m.role)).toEqual(['tool', 'tool', 'assistant', 'system'])
    expect(snapshot.messages[0].text).toContain('command_execution')
    expect(snapshot.messages[2].text).toBe('Tests failed')
    expect(JSON.stringify(snapshot)).not.toContain('hidden')
  })

  it('removes recognizable credentials and private data before clipping text or creating a snapshot', () => {
    const history = new AttemptConversation()
    for (const text of ['access_token = "hidden phrase"', 'Authorization: Basic hidden', 'hidden@example.org',
      'sk-' + 'hidden'.repeat(7), 'https://service.test/?password=hidden', '/Users/hidden/file',
      '-----BEGIN PRIVATE' + ' KEY-----', 'hidden', '-----END PRIVATE' + ' KEY-----']) {
      history.record('codex', {type: 'item.completed', item: {type: 'agent_message', text}})
    }
    history.record('claude', {type: 'assistant', message: {content: [{type: 'tool_use', name: 'hidden'}]}})
    const body = JSON.stringify(history.snapshot())
    expect(body).toContain('[REDACTED]')
    expect(body).not.toContain('hidden')
  })

  it('withholds mixed tool data, nested sessions and replayed prompts', () => {
    const history = new AttemptConversation()
    for (const flags of [{isReplay: true}, {isSynthetic: true}, {isMeta: true}, {parent_tool_use_id: 'p'}, {tool_use_result: {}}]) {
      history.record('claude', {type: 'user', ...flags, message: {content: 'hidden'}})
    }
    history.record('claude', {type: 'user', message: {content: [
      {type: 'text', text: 'hidden'}, {type: 'tool_result', is_error: true, content: 'hidden'},
    ]}})
    history.record('codex', {type: 'item.completed', item: {type: 'agent_message', phase: 'analysis', text: 'hidden'}})
    const body = JSON.stringify(history.snapshot())
    expect(body).toContain('Tool failed')
    expect(body).not.toContain('hidden')
  })

  it('fails closed after a dropped record which may have opened a private block', () => {
    const history = new AttemptConversation()
    history.record('claude', {type: 'assistant', message: {content: 'a'.repeat(65537)}})
    history.record('claude', {type: 'assistant', message: {content: 'hidden'}})
    history.finish('timeout')
    const body = JSON.stringify(history.snapshot())
    expect(body).toContain('omitted')
    expect(body).toContain('timeout')
    expect(body).not.toContain('hidden')
  })

  it('leaves room for a visible omission and the final failure within both limits', () => {
    const history = new AttemptConversation()
    for (let n = 0; n < 800; n++) {
      history.record('codex', {type: 'item.completed', item: {type: 'agent_message', text: 'test ' + n}})
    }
    expect(history.snapshot().messages).toHaveLength(500)
    for (let n = 0; n < 16; n++) {
      history.record('codex', {type: 'item.completed', item: {type: 'agent_message', text: '😀'.repeat(10000)}})
    }
    history.finish('failure')
    const snapshot = history.snapshot()
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(256 * 1024)
    expect(snapshot.messages[0].text).toMatch(/omitted/)
    expect(snapshot.messages.at(-1)?.text).toContain('failure')
    expect(snapshot.messages.at(-2)?.text).toContain('truncated')
    expect(snapshot.messages.every(m => Array.from(m.text).length <= 8000)).toBe(true)
    expect(snapshot.truncated).toBe(true)
    expect(history.snapshot()).toEqual(snapshot)
  })
})
