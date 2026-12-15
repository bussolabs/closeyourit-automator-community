import * as os from 'node:os'
import {describe, expect, it} from 'vitest'
import {collectHostIdentifiers, HOST_PLACEHOLDERS, redactForBundle, redactHostData, type HostIdentifiers} from '../src/lib/host-redaction'

// CYAU-292: what identifies the machine must not leave it inside a log bundle.
const ids: HostIdentifiers = {
  hostnames: ['build-box-07.lan.example', 'build-box-07'],
  machineIds: ['0123456789abcdef0123456789abcdef'],
  fingerprints: ['5f0c2d4e-8a1b-4c3d-9e7f-112233445566', 'host-id-9876'],
  addresses: ['192.168.1.42', 'fe80::1ff:fe23:4567:890a', '52:54:00:ab:cd:ef'],
}

describe('redactHostData', () => {
  it('replaces the host name, short and full, with a placeholder', () => {
    const safe = redactHostData('ssh build-box-07.lan.example ok; prompt BUILD-BOX-07$', ids)
    expect(safe).toBe(`ssh ${HOST_PLACEHOLDERS.hostname} ok; prompt ${HOST_PLACEHOLDERS.hostname}$`)
  })

  it('removes known host names even in compound names', () => {
    expect(redactHostData('build-box-070 build-box-07x', ids)).toBe('[HOSTNAME]0 [HOSTNAME]x')
  })

  it('replaces the machine id in any case', () => {
    expect(redactHostData('machine 0123456789ABCDEF0123456789ABCDEF', ids)).toBe(`machine ${HOST_PLACEHOLDERS.machineId}`)
  })

  it('replaces the registration fingerprint and the host id', () => {
    const safe = redactHostData('fingerprint=5f0c2d4e-8a1b-4c3d-9e7f-112233445566 host_id=host-id-9876', ids)
    expect(safe).toBe(`fingerprint=${HOST_PLACEHOLDERS.fingerprint} host_id=${HOST_PLACEHOLDERS.fingerprint}`)
  })

  it('replaces IPv4, IPv6 and MAC addresses, the machine\'s and any other', () => {
    const safe = redactHostData(
      'from 192.168.1.42 to 10.0.0.7:443 via fe80::1ff:fe23:4567:890a and 2001:db8::8a2e:370:7334, mac 52:54:00:ab:cd:ef / AA-BB-CC-DD-EE-FF',
      ids,
    )
    expect(safe).toBe(
      `from ${HOST_PLACEHOLDERS.ip} to ${HOST_PLACEHOLDERS.ip}:443 via ${HOST_PLACEHOLDERS.ip} and ${HOST_PLACEHOLDERS.ip}, `
        + `mac ${HOST_PLACEHOLDERS.mac} / ${HOST_PLACEHOLDERS.mac}`,
    )
  })

  it('replaces an IPv6 ending in an IPv4 whole, with no part of the address left behind', () => {
    const none: HostIdentifiers = {hostnames: [], machineIds: [], fingerprints: [], addresses: []}
    const cases: Array<[string, string]> = [
      ['peer ::ffff:192.168.1.42 closed', `peer ${HOST_PLACEHOLDERS.ip} closed`],
      ['peer ::FFFF:10.20.30.40', `peer ${HOST_PLACEHOLDERS.ip}`],
      ['nat64 64:ff9b::198.51.100.7.', `nat64 ${HOST_PLACEHOLDERS.ip}.`],
      ['full 2001:db8:0:0:0:0:203.0.113.5 ok', `full ${HOST_PLACEHOLDERS.ip} ok`],
      ['compat ::203.0.113.9', `compat ${HOST_PLACEHOLDERS.ip}`],
      ['translated ::ffff:0:192.0.2.1', `translated ${HOST_PLACEHOLDERS.ip}`],
      ['url [::ffff:172.16.5.4]:8443', `url [${HOST_PLACEHOLDERS.ip}]:8443`],
    ]
    for (const [text, expected] of cases) expect(redactHostData(text, none)).toBe(expected)
  })

  it('leaves clock times, versions and code paths readable', () => {
    const text = 'at 10:00:00.123Z release v0.49.2 call Module::Class and std::io'
    expect(redactHostData(text, ids)).toBe(text)
  })

  it('with no identifiers it still removes network addresses', () => {
    expect(redactHostData('peer 172.16.0.1', {hostnames: [], machineIds: [], fingerprints: [], addresses: []}))
      .toBe(`peer ${HOST_PLACEHOLDERS.ip}`)
  })
})

describe('redactForBundle', () => {
  it('removes secrets first, then the machine', () => {
    const token = `cyi_ah_${'A'.repeat(24)}`
    expect(redactForBundle(`token ${token} on build-box-07`, ids)).toBe(`token [REDACTED] on ${HOST_PLACEHOLDERS.hostname}`)
  })
})

describe('collectHostIdentifiers', () => {
  it('reads host name, machine id, fingerprint claim, secrets and interface addresses', () => {
    const collected = collectHostIdentifiers({
      hostname: () => 'box.example.org',
      readFile: (file) => {
        if (file === '/etc/machine-id') return '0123456789abcdef0123456789abcdef\n'
        if (file.endsWith('.host-fingerprint')) return 'claimed-fingerprint\n'
        throw new Error('ENOENT')
      },
      secrets: () => ({hostFingerprint: 'claimed-fingerprint', host: {id: 'host-1'}}),
      networkAddresses: () => ['10.1.2.3', '10.1.2.3'],
    })
    expect(collected).toEqual({
      hostnames: ['box.example.org', 'box'],
      machineIds: ['0123456789abcdef0123456789abcdef'],
      fingerprints: ['claimed-fingerprint', 'host-1'],
      addresses: ['10.1.2.3'],
    })
  })

  it('by default reads the real host name and interface addresses', () => {
    const collected = collectHostIdentifiers({
      readFile: () => {
        throw new Error('ENOENT')
      },
      secrets: () => ({}),
    })
    expect(collected.hostnames[0]).toBe(os.hostname())
    expect(collected.addresses.every((address) => address.includes('.') || address.includes(':'))).toBe(true)
  })

  it('never throws on an unreadable source', () => {
    const collected = collectHostIdentifiers({
      hostname: () => {
        throw new Error('no name')
      },
      readFile: () => {
        throw new Error('ENOENT')
      },
      secrets: () => {
        throw new Error('no secrets')
      },
      networkAddresses: () => {
        throw new Error('no interfaces')
      },
    })
    expect(collected).toEqual({hostnames: [], machineIds: [], fingerprints: [], addresses: []})
  })
})
