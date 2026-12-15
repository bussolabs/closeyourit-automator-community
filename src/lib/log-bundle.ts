import {spawnSync} from 'node:child_process'
import {createHash, randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {StringDecoder} from 'node:string_decoder'
import {AutomatorError, ErrorCodes} from '../errors/error-codes'
import {collectHostIdentifiers, redactForBundle, type HostIdentifiers} from './host-redaction'
import {LOG_LINE_STAMP} from './logger'
import {sanitize} from './output'
import {logsDir, stateDir} from './paths'
import {createDiagnosticLineRedactor} from './secret-redaction'

export const LOG_BUNDLE_WINDOW_MS = 30 * 60 * 1000
export const LOG_BUNDLE_MAX_BYTES = 4_000_000
const HEADER_RESERVE_BYTES = 4096

export interface LogBundle {
  id: string
  path: string
  bytes: number
  sha256: string
  since: Date
  sources: string[]
  included: number
  withoutTimestamp: number
  droppedForSize: number
  outsideWindow: number
  omittedSources: number
  oversizedLines: number
}
export interface BuildLogBundleOptions {
  ticket: string
  now?: Date
  logDir?: string
  outputDir?: string
  maxBytes?: number
  identifiers?: HostIdentifiers
}
export function logBundlesDir(): string { return path.join(stateDir(), 'log-bundles') }

function belongsToTicket(name: string, ticket: string): boolean {
  const at = name.indexOf(ticket)
  if (at < 0) return false
  const suffix = name.slice(at + ticket.length)
  // The runner appends these roles directly to the ticket, without a separator.
  return !/[A-Za-z0-9]/.test(at === 0 ? '' : name[at - 1]) && /^(?:tester|review)?(?:[^A-Za-z0-9]|$)/.test(suffix)
}

/** Fixed-size reads and bounded line storage; snapshot size prevents a writer extending the scan forever. */
function readLines(fd: number, visit: (line: string, oversized: boolean) => void): void {
  const decoder = new StringDecoder('utf8')
  const buffer = Buffer.alloc(64 * 1024)
  let pending = ''
  let oversized = false
  const consume = (text: string): void => {
    for (const part of text.split(/(?<=\n)/)) {
      if (!oversized) {
        pending += part
        if (Buffer.byteLength(pending) > 256 * 1024) oversized = true
      }
      if (part.endsWith('\n')) {
        visit(pending.replace(/\n$/, ''), oversized)
        pending = ''
        oversized = false
      }
    }
  }
  const size = fs.fstatSync(fd).size
  let offset = 0
  while (offset < size) {
    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset)
    if (!count) break
    offset += count
    consume(decoder.write(buffer.subarray(0, count)))
  }
  consume(decoder.end())
  if (pending || oversized) visit(pending, oversized)
}

/** Only ticket action logs: shared journal and event payloads have no safe ticket/stream isolation. */
export function buildLogBundle(options: BuildLogBundleOptions): LogBundle {
  if (!isTicketCode(options.ticket)) throw new Error('Invalid ticket code')
  const now = options.now ?? new Date()
  const since = new Date(now.getTime() - LOG_BUNDLE_WINDOW_MS)
  const maxBytes = Math.min(options.maxBytes ?? LOG_BUNDLE_MAX_BYTES, LOG_BUNDLE_MAX_BYTES)
  if (!Number.isInteger(maxBytes) || maxBytes < HEADER_RESERVE_BYTES) throw new Error('Invalid bundle size cap')
  const ids = options.identifiers ?? collectHostIdentifiers()
  const budget = maxBytes - HEADER_RESERVE_BYTES
  const kept: Array<{time: number; text: string; bytes: number}> = []
  let used = 0
  let withoutTimestamp = 0
  let outsideWindow = 0
  let omittedSources = 0
  let oversizedLines = 0
  let droppedForSize = 0
  const sources: string[] = []
  let directory: number | undefined
  try {
    const dir = path.resolve(options.logDir ?? logsDir())
    if (fs.realpathSync(dir) !== dir) throw new Error('Linked log directory')
    directory = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    const pinned = `/proc/self/fd/${directory}`
    for (const name of fs.readdirSync(pinned).sort()) {
      if (!belongsToTicket(name, options.ticket)) continue
      if (!name.endsWith('.log')) { omittedSources++; continue }
      let fd: number | undefined
      try {
        fd = fs.openSync(path.join(pinned, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
        const stat = fs.fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Not a private regular log')
        const source = sanitize(redactForBundle(name, ids))
        const clean = createDiagnosticLineRedactor()
        let includedSource = false
        let truncatedSource = false
        readLines(fd, (raw, oversized) => {
          // A hidden tail might open a multiline secret: omit the rest of a truncated source.
          if (oversized || truncatedSource) { oversizedLines++; truncatedSource = true; return }
          const match = LOG_LINE_STAMP.exec(raw)
          const safe = clean(match ? raw.slice(match[0].length) : raw)
          if (!raw.trim()) return
          const at = match ? new Date(match[1]) : null
          if (!at || !Number.isFinite(at.getTime()) || at.toISOString() !== match![1]) { withoutTimestamp++; return }
          if (at < since || at > now) { outsideWindow++; return }
          includedSource = true
          const text = `${at.toISOString()} [${source}] ${sanitize(redactForBundle(safe, ids))}\n`
          const entry = {time: at.getTime(), text, bytes: Buffer.byteLength(text)}
          let low = 0
          let high = kept.length
          while (low < high) {
            const middle = (low + high) >>> 1
            if (kept[middle].time <= entry.time) low = middle + 1
            else high = middle
          }
          kept.splice(low, 0, entry)
          used += entry.bytes
          while (used > budget) { used -= kept.shift()!.bytes; droppedForSize++ }
        })
        if (includedSource) sources.push(source)
      } catch { omittedSources++ }
      finally { if (fd !== undefined) fs.closeSync(fd) }
    }
  } catch { omittedSources++ }
  finally { if (directory !== undefined) fs.closeSync(directory) }

  const id = randomUUID()
  const header = [
    '# CloseYourIt automator log bundle', `# bundle: ${id}`, `# ticket: ${options.ticket}`,
    `# created: ${now.toISOString()}`,
    `# window: ${since.toISOString()} through ${now.toISOString()} (last 30 minutes)`,
    `# lines: ${kept.length} included${kept.length ? '' : ' — no eligible content'}`,
    `# left out: ${withoutTimestamp} lines without their own time, ${droppedForSize} oldest lines over the ${maxBytes} byte cap`,
    `# omitted: ${outsideWindow} outside window, ${oversizedLines} lines in truncated sources, ${omittedSources} unsupported or unsafe sources`,
    '# scope: ticket action logs only; shared journal and session event queues excluded',
    '# cleaning: recognized secrets and known machine identifiers; review all content before sending', '', '',
  ].join('\n')
  const content = header + kept.map((entry) => entry.text).join('')
  if (Buffer.byteLength(content) > maxBytes) throw new Error('Bundle exceeds final size cap')
  const outputDir = options.outputDir ?? logBundlesDir()
  fs.mkdirSync(outputDir, {recursive: true, mode: 0o700})
  if (!fs.lstatSync(outputDir).isDirectory() || fs.realpathSync(outputDir) !== path.resolve(outputDir)) throw new Error('Unsafe bundle directory')
  fs.chmodSync(outputDir, 0o700)
  const file = path.join(outputDir, `log-bundle-${id}.txt`)
  fs.writeFileSync(file, content, {mode: 0o600, flag: 'wx'})
  return {id, path: file, bytes: Buffer.byteLength(content), sha256: sha256(content), since, sources,
    included: kept.length, withoutTimestamp, droppedForSize, outsideWindow, omittedSources, oversizedLines}
}

export function sha256(content: string | Buffer): string { return createHash('sha256').update(content).digest('hex') }
export const LOG_BUNDLE_CONFIRMATION = 'send'
export function isTicketCode(value: string): boolean { return /^[A-Z][A-Z0-9]{0,15}-[1-9]\d{0,8}$/.test(value) }
export interface AttachOutcome {status: number | null; stdout: string; stderr: string}
export interface AttachArgs {ticket: string; project: string; content: Buffer}
export interface LogBundleFlowDeps {
  build: () => LogBundle
  interactive: boolean
  print: (line: string) => void
  ask: (question: string) => Promise<string>
  attach: (args: AttachArgs) => AttachOutcome
}
export const CYI_STDIN_PATH = '/dev/stdin'
export type LogBundleFlowResult =
  | {status: 'sent'; ticket: string; bundle: string; bytes: number; sha256: string}
  | {status: 'cancelled'; ticket: string; bundle: string; bytes: number}

export function renderPreview(bundle: LogBundle, content: string): string[] {
  const lines = content.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return [`Log bundle ${bundle.id}: ${bundle.bytes} bytes, ${bundle.included} lines since ${bundle.since.toISOString()}.`,
    '---- preview ----', ...lines, '---- end of preview ----']
}
function readBundle(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > LOG_BUNDLE_MAX_BYTES) throw new Error('Invalid bundle file')
    return readWhole(fd)
  } finally { fs.closeSync(fd) }
}

export async function runLogBundleFlow(input: {ticket: string; project: string}, deps: LogBundleFlowDeps): Promise<LogBundleFlowResult> {
  // Offline consistency, before preview: server authorization remains enforced by cyi at upload.
  if (!isTicketCode(input.ticket) || input.project !== input.ticket.split('-')[0]) {
    throw new AutomatorError(ErrorCodes.LogBundle.invalidInput, 'Explicit project must match the ticket code prefix.', 2)
  }
  if (!deps.interactive) {
    throw new AutomatorError(ErrorCodes.LogBundle.confirmationRequired,
      'The log bundle needs a terminal and explicit confirmation, without --json. Nothing was sent.', 3)
  }
  const bundle = deps.build()
  let keepLocalCopy = false
  try {
    const shown = readBundle(bundle.path)
    const shownHash = sha256(shown)
    if (shownHash !== bundle.sha256 || shown.length !== bundle.bytes) {
      throw new AutomatorError(ErrorCodes.LogBundle.changed, 'The log bundle changed before preview: nothing was sent.', 3)
    }
    deps.print(`Destination: project ${input.project}, ticket ${input.ticket}. Readers: anyone with attachment access to that ticket; exact membership is not verified offline.`)
    for (const line of renderPreview(bundle, shown.toString('utf8'))) deps.print(line)
    if (bundle.included === 0) {
      deps.print('No eligible log lines in the last 30 minutes. Nothing was sent.')
      return {status: 'cancelled', ticket: input.ticket, bundle: bundle.id, bytes: bundle.bytes}
    }
    const answer = await deps.ask(`Type "${LOG_BUNDLE_CONFIRMATION}" to attach this bundle to ${input.ticket}; anything else cancels: `).catch(() => '')
    if (answer.trim() !== LOG_BUNDLE_CONFIRMATION) {
      deps.print('Cancelled: nothing was sent, the bundle is deleted and the logs stay on this machine.')
      return {status: 'cancelled', ticket: input.ticket, bundle: bundle.id, bytes: bundle.bytes}
    }
    let current: Buffer
    try { current = readBundle(bundle.path) } catch { current = Buffer.alloc(0) }
    if (sha256(current) !== shownHash) {
      throw new AutomatorError(ErrorCodes.LogBundle.changed, 'The log bundle is not the one previewed: nothing was sent.', 3)
    }
    let outcome: AttachOutcome
    try { outcome = deps.attach({ticket: input.ticket, project: input.project, content: current}) }
    catch { outcome = {status: null, stdout: '', stderr: ''} }
    if (outcome.status !== 0) {
      keepLocalCopy = true
      deps.print(`Local bundle retained in log-bundles/log-bundle-${bundle.id}.txt`)
      throw new AutomatorError(ErrorCodes.LogBundle.attachFailed,
        'Attachment failed or timed out; remote outcome may be uncertain. Check the ticket before retrying with a new preview and confirmation.', 1)
    }
    deps.print(`Attached log bundle ${bundle.id} to ${input.ticket}.`)
    return {status: 'sent', ticket: input.ticket, bundle: bundle.id, bytes: bundle.bytes, sha256: shownHash}
  } finally { if (!keepLocalCopy) fs.rmSync(bundle.path, {force: true}) }
}

/** Pass private verified bytes through an unlinked file, never a replaceable pathname. */
export function attachWithCyi(args: AttachArgs, command = 'cyi'): AttachOutcome {
  const fd = unnamedCopy(args.content)
  try {
    if (!readWhole(fd).equals(args.content)) return {status: null, stdout: '', stderr: 'Bundle integrity failure'}
    const result = spawnSync(command, ['tickets', 'attach', args.ticket, '-p', args.project, '--file', CYI_STDIN_PATH], {
      stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL',
    })
    return {status: result.status, stdout: result.stdout ?? '', stderr: result.error?.message ?? result.stderr ?? ''}
  } finally { fs.closeSync(fd) }
}
function unnamedCopy(content: Buffer): number {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-log-bundle-'))
  try {
    const file = path.join(dir, 'bundle')
    fs.writeFileSync(file, content, {mode: 0o600, flag: 'wx'})
    return fs.openSync(file, 'r')
  } finally { fs.rmSync(dir, {recursive: true, force: true}) }
}
function readWhole(fd: number): Buffer {
  const size = fs.fstatSync(fd).size
  const out = Buffer.alloc(size)
  let done = 0
  while (done < size) {
    const read = fs.readSync(fd, out, done, size - done, done)
    if (read === 0) break
    done += read
  }
  return out.subarray(0, done)
}
