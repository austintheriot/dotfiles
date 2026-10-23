import {describe, expect, test} from 'bun:test'
import {fakePfHost, IFCONFIG} from './fake-pf-host'
import {expectedAnchor, networkReady, networkStatus} from './network-check'
import {ANCHOR_PATH} from './pf'

const loadedHost = (overrides: {enabled?: boolean; root?: boolean} = {}) => {
  const expected = expectedAnchor(fakePfHost({root: false}).runner)
  return fakePfHost({root: overrides.root ?? true, enabled: overrides.enabled ?? true, anchors: {[ANCHOR_PATH]: expected}})
}

describe('networkReady', () => {
  test('a loaded anchor that matches the host facts, with pf enabled, is ready', () => {
    expect(networkReady(loadedHost().runner)).toBe(true)
  })

  test('a host with no anchor is not ready and says the anchor is missing', () => {
    const host = fakePfHost({root: true, enabled: true})
    expect(networkStatus(host.runner)).toEqual({ready: false, reason: `the pf anchor ${ANCHOR_PATH} does not hold the rules for this host`})
  })

  test('a host with pf disabled is not ready', () => {
    expect(networkStatus(loadedHost({enabled: false}).runner)).toEqual({ready: false, reason: 'pf is not enabled'})
  })

  test('an anchor loaded for an old bridge name is not ready', () => {
    const host = loadedHost()
    host.setInterfaces(IFCONFIG.replace('bridge101', 'bridge100'))
    expect(networkReady(host.runner)).toBe(false)
  })

  test('a user who cannot read /dev/pf gets not ready, with the pfctl error as the reason', () => {
    expect(networkStatus(loadedHost({root: false}).runner)).toEqual({ready: false, reason: 'pfctl -s info failed: pfctl: /dev/pf: Permission denied'})
  })

  test('a host without the Parallels shared network is not ready', () => {
    const host = fakePfHost({root: true, enabled: true, sharedInfo: 'Network ID: Shared\n'})
    const status = networkStatus(host.runner)
    expect(status.ready).toBe(false)
  })
})
