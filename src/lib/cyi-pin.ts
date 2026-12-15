import os from 'node:os'
import path from 'node:path'
import {activeManagedGuardrailPaths} from './managed-service'
import {defaultPinCommand, type PinCommand, type PinResult} from './runtime-pins'
import {compareSemver, parseSemver} from './update'

// CYAU-380: bootstrap requests the global mise npm tool at latest. Installing a verified release
// updates that selector without rewriting it or tying cyi to one Node version.
export const CYI_VERSION = '0.47.0'
const TOOL = 'npm:@bussolabs/closeyourit-cli'
const SPEC = TOOL + '[allow_low_downloads=true]@'
type Host = {run: PinCommand; home: string}

function managedHost(): Host | null {
  try {
    if (!activeManagedGuardrailPaths().nodePath) return null
    // A busy host is only being inspected. Never let a shim install tools while no lock is held.
    const env = {...process.env, MISE_AUTO_INSTALL: '0', MISE_NOT_FOUND_AUTO_INSTALL: '0'}
    return {run: (cmd, args) => defaultPinCommand(cmd, args, env), home: os.homedir()}
  } catch {
    // An entrypoint outside the managed service does not own the user's CLI.
    return null
  }
}

function activeVersion(run: PinCommand): string | null {
  const result = run('cyi', ['--version'])
  return result.code === 0
    ? /^@bussolabs\/closeyourit-cli\/(\d+\.\d+\.\d+)(?:\s|$)/.exec(result.stdout.trim())?.[1] ?? null
    : null
}

function staleVersion({run, home}: Host): string | null {
  const lookup = run('which', ['cyi'])
  if (lookup.code !== 0 || lookup.stdout.trim() !== path.join(home, '.local/share/mise/shims/cyi')) return null
  const provider = run('mise', ['which', '--plugin', 'cyi'])
  if (provider.code !== 0 || provider.stdout.trim() !== TOOL) return null
  const list = run('mise', ['ls', '--global', '--json', TOOL])
  if (list.code !== 0) return null
  let rows: unknown
  try {
    rows = JSON.parse(list.stdout)
  } catch {
    return null
  }
  if (!Array.isArray(rows) || rows.length !== 1) return null
  const entry = rows[0]
  if (entry?.active !== true || entry.installed !== true || entry.requested_version !== 'latest') return null
  const version = typeof entry.version === 'string' && parseSemver(entry.version)
  if (!version || version.prerelease.length || compareSemver(version, parseSemver(CYI_VERSION)!) >= 0) return null
  return activeVersion(run) === entry.version ? entry.version : null
}

export function cyiUpdatePending(host: Host | null = managedHost()): boolean {
  return host !== null && staleVersion(host) !== null
}

export function reconcileCyiPin(host: Host | null = managedHost()): PinResult {
  if (!host) return {outcome: 'aligned'}
  const before = staleVersion(host)
  if (!before) return {outcome: 'aligned'}
  const {run} = host
  const installed = run('mise', ['install', SPEC + CYI_VERSION])
  const active = activeVersion(run)
  if (installed.code === 0 && active === CYI_VERSION) {
    return {outcome: 'updated', changes: [`cyi ${before} → ${CYI_VERSION}`]}
  }
  if (active === before) return {outcome: 'failed', detail: `cyi ${CYI_VERSION} did not activate, still on ${before}`}
  // Only a broken switch needs an explicit fallback. Verify the actual launcher, not the installer exit code.
  const restored = run('mise', ['use', '-g', SPEC + before])
  if (restored.code === 0 && activeVersion(run) === before) {
    return {outcome: 'rolled-back', detail: `cyi ${CYI_VERSION} failed verification, pinned back to ${before}`}
  }
  return {outcome: 'failed', detail: `cyi ${CYI_VERSION} failed verification and restoring ${before} was not confirmed`}
}
