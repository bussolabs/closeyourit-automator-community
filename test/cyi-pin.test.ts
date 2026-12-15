import {describe, expect, it} from 'vitest'
import {cyiUpdatePending, reconcileCyiPin} from '../src/lib/cyi-pin'
import type {PinCommand} from '../src/lib/runtime-pins'

const tool = 'npm:@bussolabs/closeyourit-cli'
const spec = tool + '[allow_low_downloads=true]@'
const shim = '/home/automator/.local/share/mise/shims/cyi'

function host(version: string, options: {
  selector?: string; path?: string; plugin?: string; list?: string; fail?: boolean; activated?: string; brokenRestore?: boolean
} = {}) {
  const calls: string[] = []
  const run: PinCommand = (cmd, args) => {
    const command = [cmd, ...args].join(' ')
    calls.push(command)
    const ok = (stdout: string) => ({code: 0, stdout})
    if (command === 'which cyi') return ok(options.path ?? shim)
    if (command === 'mise which --plugin cyi') return ok(options.plugin ?? tool)
    if (command === 'mise ls --global --json ' + tool) return ok(options.list ?? JSON.stringify([
      {active: true, installed: true, requested_version: options.selector ?? 'latest', version},
    ]))
    if (command === 'cyi --version') return ok('@bussolabs/closeyourit-cli/' + version + ' linux-arm64 node-v24.11.0')
    if (command === 'mise install ' + spec + '0.47.0') {
      if (options.fail) return {code: 1, stdout: 'private installer output'}
      version = options.activated ?? '0.47.0'
      return ok('')
    }
    if (command.startsWith('mise use -g ' + spec)) {
      if (!options.brokenRestore) version = args.at(-1)!.split('@').at(-1)!
      return ok('')
    }
    throw new Error('Unexpected command ' + command)
  }
  return {calls, run, home: '/home/automator'}
}

describe('managed cyi update (CYAU-380)', () => {
  it.each(['0.40.2', '0.43.0', '0.46.0'])('detects %s without writing, verifies the active CLI and converges', version => {
    const machine = host(version)
    expect(cyiUpdatePending(machine)).toBe(true)
    expect(machine.calls.some(c => c.startsWith('mise install'))).toBe(false)
    expect(reconcileCyiPin(machine)).toEqual({outcome: 'updated', changes: ['cyi ' + version + ' → 0.47.0']})
    expect(machine.calls.at(-1)).toBe('cyi --version')
    expect(cyiUpdatePending(machine)).toBe(false)
    expect(reconcileCyiPin(machine)).toEqual({outcome: 'aligned'})
    expect(machine.calls.filter(c => c.startsWith('mise install'))).toHaveLength(1)
    expect(machine.calls.some(c => c.startsWith('mise use'))).toBe(false)
  })

  it('does not probe or install cyi outside the managed service', () => {
    expect(cyiUpdatePending(null)).toBe(false)
    expect(reconcileCyiPin(null)).toEqual({outcome: 'aligned'})
  })

  it('leaves external CLIs, explicit pins, ambiguous ownership and newer versions alone', () => {
    for (const machine of [
      host('0.47.0'), host('0.48.0'), host('0.47.0-beta.1'), host('0.43.0', {selector: '0.43.0'}),
      host('0.43.0', {path: '/usr/local/bin/cyi'}), host('0.43.0', {plugin: 'other'}),
      host('0.43.0', {list: '[]'}), host('0.43.0', {list: 'invalid'}),
    ]) {
      expect(cyiUpdatePending(machine)).toBe(false)
      expect(reconcileCyiPin(machine)).toEqual({outcome: 'aligned'})
      expect(machine.calls.some(c => /^mise (install|use)/.test(c))).toBe(false)
    }
  })

  it('does not rewrite a working selector on an install failure or expose installer output', () => {
    const machine = host('0.43.0', {fail: true})
    const result = reconcileCyiPin(machine)
    expect(result.outcome).toBe('failed')
    expect(JSON.stringify(result)).not.toContain('private')
    expect(machine.calls.some(c => c.startsWith('mise use'))).toBe(false)
  })

  it('verifies restoration when the activated version is wrong', () => {
    for (const brokenRestore of [false, true]) {
      const machine = host('0.40.2', {activated: '0.45.0', brokenRestore})
      expect(reconcileCyiPin(machine).outcome).toBe(brokenRestore ? 'failed' : 'rolled-back')
      expect(machine.calls.slice(-2)).toEqual(['mise use -g ' + spec + '0.40.2', 'cyi --version'])
    }
  })
})
