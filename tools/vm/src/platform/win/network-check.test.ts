import {describe, expect, test} from 'bun:test'
import {fakePfHost, IFCONFIG} from './fake-pf-host'
import type {RunOptions} from '../../proc'
import {expectedAnchor, networkStatus} from './network-check'
import {ANCHOR_PATH} from './pf'

const loadedHost = (overrides: {enabled?: boolean; root?: boolean} = {}) => {
  const expected = expectedAnchor(fakePfHost({root: false}).runner)
  return fakePfHost({root: overrides.root ?? true, enabled: overrides.enabled ?? true, anchors: {[ANCHOR_PATH]: expected}})
}

const ROOT = 0
const USER = 501

describe('networkStatus', () => {
  test('as a normal user it says pf needs root and the check needs the network status service, and runs no pfctl', () => {
    const commands: string[][] = []
    const host = loadedHost({root: false})
    const runner = (command: string[], options?: RunOptions) => (commands.push(command), host.runner(command, options))
    const status = networkStatus(runner, USER)
    expect(status.ready).toBe(false)
    expect(status.ready === false && status.cause).toBe('no-root')
    expect(status.ready === false && status.reason).toContain('without root')
    expect(status.ready === false && status.reason).toContain('network status service')
    expect(commands.filter(command => command[0] === 'pfctl')).toEqual([])
  })

  test('a loaded anchor that matches the host facts, with pf enabled, is ready', () => {
    expect(networkStatus(loadedHost().runner, ROOT).ready).toBe(true)
  })

  test('a host with no anchor is not ready and says the anchor is missing', () => {
    const host = fakePfHost({root: true, enabled: true})
    expect(networkStatus(host.runner, ROOT)).toEqual({ready: false, cause: 'not-loaded', reason: `the pf anchor ${ANCHOR_PATH} does not hold the rules for this host`})
  })

  test('a host with pf disabled is not ready', () => {
    expect(networkStatus(loadedHost({enabled: false}).runner, ROOT)).toEqual({ready: false, cause: 'not-loaded', reason: 'pf is not enabled'})
  })

  test('an anchor loaded for an old bridge name is not ready', () => {
    const host = loadedHost()
    host.setInterfaces(IFCONFIG.replace('bridge101', 'bridge100'))
    expect(networkStatus(host.runner, ROOT).ready).toBe(false)
  })

  test('a user who cannot read /dev/pf gets not ready, with the pfctl error as the reason', () => {
    expect(networkStatus(loadedHost({root: false}).runner, ROOT)).toEqual({ready: false, cause: 'not-loaded', reason: 'pfctl -s info failed: pfctl: /dev/pf: Permission denied'})
  })

  test('a host without the Parallels shared network is not ready', () => {
    const host = fakePfHost({root: true, enabled: true, sharedInfo: 'Network ID: Shared\n'})
    const status = networkStatus(host.runner, ROOT)
    expect(status.ready).toBe(false)
  })
})
