import {createDiagnosticLineRedactor} from './secret-redaction'
import {isRecord} from './state'

interface Message {
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
}

export interface ConversationSnapshot {
  messages: Message[]
  truncated: boolean
}

export const CONVERSATION_BYTES = 256 * 1024
const OLDER: Message = {role: 'system', text: '[Earlier messages omitted: conversation limit]'}
const MAX_CHARS = 8000
const CUT = ' [truncated]'
const CLAUDE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'Bash', 'Grep', 'Glob', 'Task', 'Agent', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookEdit'])
const CODEX_TOOLS = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call', 'todo_list'])

// Redact whole messages where partial replacement could expose a continuation or a private field.
const PRIVATE = /(?:password|passwd|passphrase|secret|token|authorization|cookie|bearer|credential|api[ _-]?key|private[ _-]?key|access[ _-]?key|\botp\b|\bpin\b|\bdsn\b|@|:\/\/|\/(?:home|Users)\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|\d{9}|[A-Za-z0-9+/_=-]{32})/iu

/** In-memory projection of public stream events only. Never copy a provider envelope or prompt. */
export class AttemptConversation {
  readonly #messages: Message[] = []
  readonly #redact = createDiagnosticLineRedactor()
  #bytes = 0
  #evicted = false
  #truncated = false
  #textBlocked = false

  #add(role: Message['role'], text: string, omitted = false): void {
    this.#truncated ||= omitted
    const message = {role, text}
    this.#messages.push(message)
    this.#bytes += Buffer.byteLength(JSON.stringify(message)) + 1
    // Reserve room for the JSON envelope and a single omission marker. Prefer the failure tail.
    while (this.#messages.length > 499 || this.#bytes > CONVERSATION_BYTES - 256) {
      this.#bytes -= Buffer.byteLength(JSON.stringify(this.#messages.shift())) + 1
      this.#evicted = true
      this.#truncated = true
    }
  }

  #text(role: 'user' | 'assistant', value: unknown): void {
    if (typeof value !== 'string' || value.trim() === '') return
    if (this.#textBlocked || value.length > 65536) return this.dropped()
    const clean = value.replace(/[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f]/gu, '')
    const safe = this.#redact(clean)
    if (safe !== clean || PRIVATE.test(clean)) {
      this.#add(role, '[REDACTED]', true)
      return
    }
    const chars = Array.from(safe)
    if (chars.length > MAX_CHARS) this.#add(role, chars.slice(0, MAX_CHARS - CUT.length).join('') + CUT, true)
    else if (safe.trim()) this.#add(role, safe)
    else this.omit()
  }

  start(engine: 'claude' | 'codex'): void {
    this.#add('user', '[' + engine + ' session started. Generated prompt omitted for privacy]', true)
  }

  dropped(): void {
    // A discarded record could have contained the start of a multiline credential.
    this.#textBlocked = true
    this.omit()
  }

  private omit(): void {
    this.#add('system', '[Message omitted for privacy or size]', true)
  }

  finish(status: 'success' | 'failure' | 'timeout'): void {
    this.#add('system', 'Session: ' + status)
  }

  record(engine: 'claude' | 'codex', event: Record<string, unknown>): void {
    if (engine === 'claude') {
      if ((event.type !== 'assistant' && event.type !== 'user') || !isRecord(event.message)) return
      if (event.isReplay || event.isSynthetic || event.isMeta || event.parent_tool_use_id) return this.omit()
      const content = event.message.content
      const toolReply = event.tool_use_result !== undefined || (Array.isArray(content) &&
        content.some(part => isRecord(part) && part.type === 'tool_result'))
      if (!Array.isArray(content)) return toolReply ? this.omit() : this.#text(event.type, content)
      for (const part of content) {
        if (!isRecord(part)) continue
        if (part.type === 'text') {
          if (toolReply) this.omit()
          else this.#text(event.type, part.text)
        } else if (part.type === 'tool_use') {
          const tool = typeof part.name === 'string' && CLAUDE_TOOLS.has(part.name) ? part.name : '[Tool name omitted]'
          this.#add('tool', tool + ' [input omitted]', true)
        } else if (part.type === 'tool_result') {
          this.#add('tool', part.is_error === true ? '[Tool failed, output omitted]' : '[Tool output omitted]', true)
        } else if (part.type !== 'thinking' && part.type !== 'redacted_thinking') this.omit()
      }
      return
    }

    if (event.type === 'turn.failed' || event.type === 'error') {
      this.#add('system', '[Engine error, details omitted]', true)
      return
    }
    if ((event.type !== 'item.started' && event.type !== 'item.completed') || !isRecord(event.item)) return
    const item = event.item
    if (item.type === 'agent_message' && event.type === 'item.completed') {
      if (item.phase !== undefined && item.phase !== 'commentary' && item.phase !== 'final_answer') return this.omit()
      this.#text('assistant', item.text)
    } else if (typeof item.type === 'string' && CODEX_TOOLS.has(item.type)) {
      const status = event.type === 'item.started' ? 'started' : item.status === 'failed' ? 'failed' : 'completed'
      this.#add('tool', item.type + ' ' + status + ' [input and output omitted]', true)
    }
  }

  snapshot(): ConversationSnapshot {
    return {messages: this.#evicted ? [OLDER, ...this.#messages] : [...this.#messages], truncated: this.#truncated}
  }
}
