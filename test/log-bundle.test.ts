import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterAll, describe, expect, it, vi} from 'vitest'
import {attachWithCyi, buildLogBundle, LOG_BUNDLE_MAX_BYTES, runLogBundleFlow, sha256, type LogBundleFlowDeps} from '../src/lib/log-bundle'

// Native ESM namespace exports are not configurable. Keep real filesystem I/O,
// but expose a mock module so the progressive-read assertion can install a spy.
vi.mock('node:fs', async (importOriginal) => ({...await importOriginal<typeof import('node:fs')>()}))

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-test-'))
afterAll(() => fs.rmSync(root, {recursive: true, force: true}))
const now = new Date('2026-12-12T12:00:00.000Z')
const ids = {hostnames: ['private-box'], machineIds: ['0123456789abcdef0123456789abcdef'], fingerprints: ['host-private-id'], addresses: []}
let sequence = 0
// Build only the delimiters needed to exercise truncated and split log lines.
function pemBoundary(edge: 'BEGIN' | 'END', label: 'PRIVATE KEY' | 'RSA PRIVATE KEY') {
  return `-----${edge} ${label}-----`
}

function fixture(lines: string[]) {
  const dir = path.join(root, String(sequence++))
  const logDir = path.join(dir, 'logs')
  const outputDir = path.join(dir, 'bundles')
  fs.mkdirSync(logDir, {recursive: true})
  const file = path.join(logDir, 'queue-CYAU-292-20261212T113000.log')
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return {file, logDir, outputDir, build: () => buildLogBundle({ticket: 'CYAU-292', now, logDir, outputDir, identifiers: ids})}
}
const stamp = (text: string, time = now.toISOString()): string => `${time} ${text}`

describe('diagnostic collection', () => {
  it('keeps source names on one line without terminal control characters', () => {
    const f = fixture([stamp('visible')])
    fs.renameSync(f.file, path.join(f.logDir, 'queue-CYAU-292-\n\x1b[2J.log'))
    const bundle = f.build()
    expect(bundle.included).toBe(1)
    expect(bundle.sources[0]).not.toMatch(/[\n\x1b]/)
    expect(fs.readFileSync(bundle.path, 'utf8')).not.toMatch(/[\x1b]|292-\n/)
  })

  it('includes real tester and review log names and reports their unsafe sources', () => {
    const f = fixture([stamp('main action')])
    for (const role of ['tester', 'review']) {
      fs.writeFileSync(path.join(f.logDir, `queue-CYAU-292${role}-20261212T113000.log`), stamp(`${role} failure`))
      fs.symlinkSync(f.file, path.join(f.logDir, `queue-CYAU-292${role}-20261212T114000.log`))
      fs.writeFileSync(path.join(f.logDir, `queue-CYAU-2920${role}-20261212T113000.log`), stamp('other ticket'))
      fs.writeFileSync(path.join(f.logDir, `queue-CYAU-292${role}extra-20261212T113000.log`), stamp('unrelated action'))
    }
    const bundle = f.build()
    const content = fs.readFileSync(bundle.path, 'utf8')
    expect(bundle).toMatchObject({included: 3, omittedSources: 2})
    expect(bundle.sources).toHaveLength(3)
    expect(content).toContain('tester failure')
    expect(content).toContain('review failure')
    expect(content).toContain('2 unsupported or unsafe sources')
    expect(content).not.toContain('other ticket')
    expect(content).not.toContain('unrelated action')
  })

  it('preserves public PEM blocks and trailing dashes in the bundle', () => {
    const lines = ['progress -', '-----BEGIN CERTIFICATE-----', 'public-data', '-----END CERTIFICATE-----',
      '-----BEGIN PUBLIC KEY-----', 'public-key-data', '-----END PUBLIC KEY-----', 'after public blocks']
    const bundle = fixture(lines.map((line) => stamp(line))).build()
    const content = fs.readFileSync(bundle.path, 'utf8')
    for (const line of lines) expect(content).toContain(` ${line}\n`)
  })

  it('includes exact time boundaries and reports old, future and unverifiable lines', () => {
    const f = fixture([stamp('old', '2026-12-12T11:29:59.999Z'), stamp('start', '2026-12-12T11:30:00.000Z'),
      stamp('end'), stamp('future', '2026-12-12T12:00:00.001Z'), 'historical text', stamp('invalid', '2026-02-31T12:00:00.000Z')])
    const bundle = f.build()
    const content = fs.readFileSync(bundle.path, 'utf8')
    expect(bundle).toMatchObject({included: 2, outsideWindow: 2, withoutTimestamp: 2})
    expect(content).toContain(' start\n')
    expect(content).toContain(' end\n')
    for (const excluded of [' old\n', ' future\n', 'historical text', ' invalid\n']) expect(content).not.toContain(excluded)
  })

  it('excludes other tickets, links, directories, event queues and shared sources', () => {
    const f = fixture([stamp('mine')])
    fs.writeFileSync(path.join(f.logDir, 'queue-CYAU-2920.log'), stamp('other ticket'))
    fs.writeFileSync(path.join(f.logDir, 'queue-CYAU-29.log'), stamp('other ticket'))
    fs.writeFileSync(path.join(f.logDir, 'queue-CYAU-292.live.jsonl'), stamp('session payload'))
    fs.symlinkSync(f.file, path.join(f.logDir, 'link-CYAU-292.log'))
    fs.mkdirSync(path.join(f.logDir, 'directory-CYAU-292.log'))
    const bundle = f.build()
    expect(bundle.included).toBe(1)
    expect(bundle.omittedSources).toBe(3)
    const content = fs.readFileSync(bundle.path, 'utf8')
    expect(content).not.toContain('other ticket')
    expect(content).not.toContain('session payload')
    expect(content).toContain('shared journal and session event queues excluded')
  })

  it('rejects a linked log root and hard-linked sources', () => {
    const f = fixture([stamp('private')])
    fs.linkSync(f.file, path.join(f.logDir, 'hard-CYAU-292.log'))
    expect(f.build().included).toBe(0)
    const linked = path.join(root, `linked-${sequence++}`)
    fs.symlinkSync(f.logDir, linked)
    const bundle = buildLogBundle({ticket: 'CYAU-292', now, logDir: linked, outputDir: f.outputDir, identifiers: ids})
    expect(bundle.included).toBe(0)
    expect(fs.readFileSync(bundle.path, 'utf8')).toContain('no eligible content')
  })

  it('cleans multiline keys across the time boundary, truncated keys, credentials, identities and controls', () => {
    const f = fixture([stamp(pemBoundary('BEGIN', 'PRIVATE KEY'), '2026-12-12T11:00:00.000Z'), stamp('secret-body'),
      stamp(pemBoundary('END', 'PRIVATE KEY')), stamp('ghp_abcdefghij private-box host-private-id 0123456789abcdef0123456789abcdef'),
      stamp('192.168.1.1 ::ffff:192.0.2.1 2001:db8::1 aa:bb:cc:dd:ee:ff \x1b[2J'),
      stamp(pemBoundary('BEGIN', 'RSA PRIVATE KEY')), stamp('unfinished-key-body')])
    const bundle = f.build()
    const content = fs.readFileSync(bundle.path, 'utf8')
    for (const raw of ['secret-body', 'unfinished-key-body', 'ghp_abcdefghij', 'private-box', 'host-private-id', ids.machineIds[0],
      '192.168.1.1', '::ffff:192.0.2.1', '2001:db8::1', 'aa:bb:cc:dd:ee:ff', '\x1b']) expect(content).not.toContain(raw)
    expect(content).toContain('[REDACTED]')
  })

  it('reads large multibyte logs progressively and keeps newest lines within the decimal cap', () => {
    const f = fixture(Array.from({length: 6000}, (_, i) => stamp(`line-${i} ${'é🙂'.repeat(250)}`, new Date(now.getTime() - 6000 + i).toISOString())))
    const read = vi.spyOn(fs, 'readFileSync')
    let bundle: ReturnType<typeof f.build>
    try {
      bundle = f.build()
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
    expect(LOG_BUNDLE_MAX_BYTES).toBe(4_000_000)
    expect(bundle.bytes).toBeLessThanOrEqual(4_000_000)
    expect(bundle.included + bundle.droppedForSize).toBe(6000)
    const content = fs.readFileSync(bundle.path, 'utf8')
    expect(Buffer.byteLength(content)).toBe(bundle.bytes)
    expect(content).toContain('line-5999 ')
    expect(content).not.toContain('line-0 ')
    expect(content).not.toContain('\ufffd')
  }, 30_000)

  it('omits oversized lines and their remaining source without leaking a hidden secret opener', () => {
    const f = fixture([stamp('x'.repeat(300_000) + '-----BEGIN PRIVATE KEY-----'), stamp('hidden-body')])
    const bundle = f.build()
    expect(bundle).toMatchObject({included: 0, oversizedLines: 2})
    expect(fs.readFileSync(bundle.path, 'utf8')).not.toContain('hidden-body')
  })

  it('preserves order at equal timestamps and creates private random snapshots', () => {
    const f = fixture([stamp('first'), stamp('second'), stamp('third')])
    const bundle = f.build()
    const other = f.build()
    expect(bundle.id).not.toBe(other.id)
    expect(fs.statSync(bundle.path).mode & 0o777).toBe(0o600)
    expect(fs.statSync(f.outputDir).mode & 0o777).toBe(0o700)
    const content = fs.readFileSync(bundle.path, 'utf8')
    expect(content.indexOf('first')).toBeLessThan(content.indexOf('second'))
    expect(content.indexOf('second')).toBeLessThan(content.indexOf('third'))
    expect(bundle.sha256).toBe(sha256(content))
  })
})

describe('preview and consent', () => {
  function flow(answer = 'send') {
    const f = fixture(Array.from({length: 200}, (_, i) => stamp(`line-${i} private-box ghp_abcdefghij`)))
    const bundle = f.build()
    const printed: string[] = []
    const attach = vi.fn(() => ({status: 0, stdout: '', stderr: ''}))
    const deps: LogBundleFlowDeps = {build: () => bundle, interactive: true, print: (line) => printed.push(line), ask: async () => answer, attach}
    return {f, bundle, printed, attach, deps}
  }
  const destination = {ticket: 'CYAU-292', project: 'CYAU'}

  it('reports an empty window without prompting or uploading a header-only file', async () => {
    const bundle = fixture([stamp('old', '2026-12-12T11:29:59.999Z')]).build()
    const ask = vi.fn(async () => 'send')
    const attach = vi.fn(() => ({status: 0, stdout: '', stderr: ''}))
    const printed: string[] = []
    const result = await runLogBundleFlow(destination, {
      build: () => bundle, interactive: true, print: line => printed.push(line), ask, attach,
    })
    expect(ask).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
    expect(result.status).toBe('cancelled')
    expect(printed.join('\n')).toContain('1 outside window')
    expect(fs.existsSync(bundle.path)).toBe(false)
  })

  it('shows the entire immutable payload and destination before consent, then sends identical bytes', async () => {
    const {f, bundle, printed, attach, deps} = flow()
    const expected = fs.readFileSync(bundle.path, 'utf8')
    deps.ask = async () => {
      expect(attach).not.toHaveBeenCalled()
      expect(printed[0]).toContain('project CYAU, ticket CYAU-292')
      expect(printed.join('\n')).toContain(`${bundle.bytes} bytes`)
      const start = printed.indexOf('---- preview ----') + 1
      expect(printed.slice(start, printed.indexOf('---- end of preview ----')).join('\n') + '\n').toBe(expected)
      fs.appendFileSync(f.file, stamp('new source data'))
      return 'send'
    }
    await expect(runLogBundleFlow(destination, deps)).resolves.toMatchObject({status: 'sent'})
    expect(attach).toHaveBeenCalledWith({...destination, content: Buffer.from(expected)})
    expect(printed.join('\n')).not.toContain('private-box')
    expect(printed.join('\n')).not.toContain('ghp_abcdefghij')
    expect(fs.existsSync(bundle.path)).toBe(false)
  })

  it.each(['', 'no', 'yes', 'SEND'])('does not upload after answer %j', async (answer) => {
    const {bundle, attach, deps} = flow(answer)
    await expect(runLogBundleFlow(destination, deps)).resolves.toMatchObject({status: 'cancelled'})
    expect(attach).not.toHaveBeenCalled()
    expect(fs.existsSync(bundle.path)).toBe(false)
  })

  it('cancels interrupted input and removes the private copy', async () => {
    const {bundle, attach, deps} = flow()
    deps.ask = async () => { throw new Error('interrupted') }
    await expect(runLogBundleFlow(destination, deps)).resolves.toMatchObject({status: 'cancelled'})
    expect(attach).not.toHaveBeenCalled()
    expect(fs.existsSync(bundle.path)).toBe(false)
  })

  it('rejects absent terminals and mismatched projects before building or asking', async () => {
    const {attach, deps} = flow()
    deps.build = vi.fn(deps.build)
    deps.ask = vi.fn(deps.ask)
    deps.interactive = false
    await expect(runLogBundleFlow(destination, deps)).rejects.toThrow('confirmation')
    deps.interactive = true
    await expect(runLogBundleFlow({...destination, project: 'OTHER'}, deps)).rejects.toThrow('project')
    expect(deps.build).not.toHaveBeenCalled()
    expect(deps.ask).not.toHaveBeenCalled()
    expect(attach).not.toHaveBeenCalled()
  })

  it.each(['edit', 'symlink'])('refuses snapshot tampering: %s', async (kind) => {
    const {f, bundle, attach, deps} = flow()
    deps.ask = async () => {
      if (kind === 'edit') fs.appendFileSync(bundle.path, 'changed')
      else { fs.unlinkSync(bundle.path); fs.symlinkSync(f.file, bundle.path) }
      return 'send'
    }
    await expect(runLogBundleFlow(destination, deps)).rejects.toThrow('not the one previewed')
    expect(attach).not.toHaveBeenCalled()
    expect(fs.existsSync(bundle.path)).toBe(false)
  })

  it('hides upload errors and reports uncertain remote outcome without retrying', async () => {
    const {bundle, deps} = flow()
    deps.attach = vi.fn(() => ({status: null, stdout: '', stderr: 'private-box ghp_abcdefghij'}))
    await expect(runLogBundleFlow(destination, deps)).rejects.toThrow('remote outcome may be uncertain')
    expect(deps.attach).toHaveBeenCalledTimes(1)
    expect(sha256(fs.readFileSync(bundle.path))).toBe(bundle.sha256)
    expect(fs.statSync(bundle.path).mode & 0o777).toBe(0o600)
  })
})

describe('attachment transport', () => {
  it('hands a simulated cyi the exact bytes through stdin with explicit destination', () => {
    const dir = path.join(root, `transport-${sequence++}`)
    fs.mkdirSync(dir)
    const command = path.join(dir, 'cyi')
    const record = path.join(dir, 'received')
    fs.writeFileSync(command, `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(record)}, fs.readFileSync(process.argv.at(-1)));\nfs.writeFileSync(${JSON.stringify(record + '.args')}, JSON.stringify(process.argv.slice(2)));\n`, {mode: 0o700})
    const content = Buffer.from('é🙂'.repeat(600_000))
    const result = attachWithCyi({ticket: 'CYAU-292', project: 'CYAU', content}, command)
    expect(result.status).toBe(0)
    expect(fs.readFileSync(record).equals(content)).toBe(true)
    expect(JSON.parse(fs.readFileSync(record + '.args', 'utf8'))).toEqual(['tickets', 'attach', 'CYAU-292', '-p', 'CYAU', '--file', '/dev/stdin'])
  })
  it('reports an unavailable CLI without an uncaught error', () => {
    expect(attachWithCyi({ticket: 'CYAU-292', project: 'CYAU', content: Buffer.from('test')}, path.join(root, 'missing')).status).toBeNull()
  })
})
