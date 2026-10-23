import {describe, expect, test} from 'bun:test'
import {EXIT} from '../src/config'
import {vmErrorFrom} from '../src/test-support/vm-error'
import {fakePfHost} from '../src/platform/win/fake-pf-host'
import {expectedAnchor, networkReady} from '../src/platform/win/network-check'
import {ANCHOR_FILE, ANCHOR_PATH} from '../src/platform/win/pf'
import {setupNetwork} from './win-network'

const ROOT = 0
const USER = 501

function world(options: {tty?: boolean; uid?: number} = {}) {
  const host = fakePfHost({root: (options.uid ?? ROOT) === ROOT})
  const run = () => setupNetwork({runner: host.runner, stdinIsTty: options.tty ?? true, uid: options.uid ?? ROOT, writeFile: host.writeFile})
  return {host, run}
}

describe('vm setup network', () => {
  test('root in a terminal leaves the anchor file written, the anchor loaded, pf enabled, and the network ready', () => {
    const {host, run} = world()
    run()
    const expected = expectedAnchor(host.runner)
    expect(host.files().get(ANCHOR_FILE)).toBe(expected)
    expect(host.anchor(ANCHOR_PATH)).toBe(expected)
    expect(host.enabled()).toBe(true)
    expect(networkReady(host.runner)).toBe(true)
  })

  test('without a terminal it refuses with the usage code and changes nothing', () => {
    const {host, run} = world({tty: false})
    const error = vmErrorFrom(run)
    expect(error.exitCode).toBe(EXIT.usage)
    expect(error.message).toContain('terminal')
    expect([host.files().size, host.anchor(ANCHOR_PATH), host.enabled()]).toEqual([0, undefined, false])
  })

  test('without root it refuses with the usage code, names sudo, and changes nothing', () => {
    const {host, run} = world({uid: USER})
    const error = vmErrorFrom(run)
    expect(error.exitCode).toBe(EXIT.usage)
    expect(error.message).toContain('sudo vm setup network')
    expect([host.files().size, host.anchor(ANCHOR_PATH), host.enabled()]).toEqual([0, undefined, false])
  })

  test('a second run leaves the same anchor', () => {
    const {host, run} = world()
    run()
    const first = host.anchor(ANCHOR_PATH)
    run()
    expect(host.anchor(ANCHOR_PATH)).toBe(first)
  })
})
