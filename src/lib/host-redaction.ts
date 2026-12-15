import * as fs from 'node:fs'
import * as os from 'node:os'
import {hostFingerprintPath, loadSecrets} from './config'
import {redactSecrets} from './secret-redaction'

// Host data redaction (CYAU-292): what identifies THIS machine — its name, its systemd machine id, the fingerprint
// it registers with, its network addresses — must not leave it inside a log bundle. It runs AFTER `redactSecrets`,
// which stays the only place that knows credentials: this file adds the machine, it does not duplicate the secrets.

/** The literal values that identify this machine. Every list may be empty; an unreadable source is skipped. */
export interface HostIdentifiers {
  hostnames: string[]
  machineIds: string[]
  fingerprints: string[]
  /** The addresses of this machine's interfaces (IP and MAC); the patterns below catch any other address. */
  addresses: string[]
}

export const HOST_PLACEHOLDERS = {
  hostname: '[HOSTNAME]',
  machineId: '[MACHINE-ID]',
  fingerprint: '[HOST-FINGERPRINT]',
  ip: '[IP]',
  mac: '[MAC]',
} as const

const MACHINE_ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id']

export interface HostIdentifierSources {
  hostname?: () => string
  readFile?: (file: string) => string
  /** Fingerprint and host id from the secrets; the claim file is read separately. */
  secrets?: () => {hostFingerprint?: string; host?: {id?: string}}
  networkAddresses?: () => string[]
}

function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim() ?? '').filter((value) => value.length > 0))]
}

/** Reads the identifiers of this machine. Never throws: a source it cannot read simply adds nothing. */
export function collectHostIdentifiers(sources: HostIdentifierSources = {}): HostIdentifiers {
  const hostname = attempt(sources.hostname ?? os.hostname, '')
  const readFile = sources.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'))
  const secrets = attempt<{hostFingerprint?: string; host?: {id?: string}}>(
    () => (sources.secrets ? sources.secrets() : loadSecrets()),
    {},
  )
  return {
    // The full name and the short one before the first dot: logs print either.
    hostnames: unique([hostname, hostname.split('.')[0]]),
    machineIds: unique(MACHINE_ID_FILES.map((file) => attempt(() => readFile(file), ''))),
    fingerprints: unique([
      attempt(() => readFile(hostFingerprintPath()), ''),
      secrets.hostFingerprint,
      secrets.host?.id,
    ]),
    addresses: unique(attempt(sources.networkAddresses ?? localNetworkAddresses, [])),
  }
}

/** The addresses configured on the interfaces, MAC included: as literals they go even in notations no pattern knows. */
function localNetworkAddresses(): string[] {
  const out: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      out.push(entry.address.split('%')[0])
      if (entry.mac && entry.mac !== '00:00:00:00:00:00') out.push(entry.mac)
    }
  }
  return out
}

const MAC_SHAPE = /^(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Conservatively remove known identifiers even when embedded in paths or compound names. */
function literal(value: string): RegExp {
  return new RegExp(escapeRegex(value), 'gi')
}

const HEX = '[0-9A-Fa-f]{1,4}'
const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4 = `(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`
const NETWORK_PATTERNS: ReadonlyArray<{regex: RegExp; placeholder: string}> = [
  // MAC before IPv6: six pairs would otherwise look like a short IPv6 to a careless pattern.
  {regex: /(?<![0-9A-Fa-f:-])(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:-])/g, placeholder: HOST_PLACEHOLDERS.mac},
  // IPv6 ending in an IPv4 (::ffff:192.168.1.42, 64:ff9b::192.0.2.33, six groups then the IPv4) before plain IPv6:
  // taken whole, or the hex prefix alone would be replaced and the IPv4 tail left half outside the IPv4 pattern.
  {
    regex: new RegExp(
      `(?<![0-9A-Za-z:.])(?:(?:${HEX}:){6}|(?:${HEX}(?::${HEX}){0,4})?::(?:${HEX}:){0,4})${IPV4}(?![0-9]|\\.\\d)`,
      'g',
    ),
    placeholder: HOST_PLACEHOLDERS.ip,
  },
  // IPv6: the full eight groups, or a compressed form with `::` and at least one group, so `Module::Class` and a
  // clock time like 10:00:00 stay as they are.
  {
    regex: new RegExp(
      `(?<![0-9A-Za-z:.])(?:(?:${HEX}:){7}${HEX}|${HEX}(?::${HEX}){0,6}::(?:${HEX}(?::${HEX}){0,6})?|::${HEX}(?::${HEX}){0,6})(?![0-9A-Za-z:])`,
      'g',
    ),
    placeholder: HOST_PLACEHOLDERS.ip,
  },
  {regex: new RegExp(`(?<![0-9.])${IPV4}(?![0-9]|\\.\\d)`, 'g'), placeholder: HOST_PLACEHOLDERS.ip},
]

/**
 * Replaces this machine's identifiers and every network address with a placeholder. Longer values go first, so a
 * full host name is replaced whole before its short form.
 */
export function redactHostData(text: string, ids: HostIdentifiers): string {
  const literals: Array<{value: string; placeholder: string}> = [
    ...ids.machineIds.map((value) => ({value, placeholder: HOST_PLACEHOLDERS.machineId})),
    ...ids.fingerprints.map((value) => ({value, placeholder: HOST_PLACEHOLDERS.fingerprint})),
    ...ids.hostnames.map((value) => ({value, placeholder: HOST_PLACEHOLDERS.hostname})),
    ...ids.addresses.map((value) => ({value, placeholder: MAC_SHAPE.test(value) ? HOST_PLACEHOLDERS.mac : HOST_PLACEHOLDERS.ip})),
  ].sort((a, b) => b.value.length - a.value.length)

  let safe = text
  for (const {value, placeholder} of literals) if (value) safe = safe.replace(literal(value), placeholder)
  for (const {regex, placeholder} of NETWORK_PATTERNS) safe = safe.replace(regex, placeholder)
  return safe
}

/** The single cleaning of a bundle line: secrets first (the shared rules), then the machine. */
export function redactForBundle(text: string, ids: HostIdentifiers): string {
  return redactHostData(redactSecrets(text), ids)
}
