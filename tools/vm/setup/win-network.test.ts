import {describe, expect, test} from 'bun:test'
import {EXIT} from '../src/config'
import {vmErrorFrom} from '../src/test-support/vm-error'
import {fakePfHost} from '../src/platform/win/fake-pf-host'
import {expectedAnchor, networkStatus} from '../src/platform/win/network-check'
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
    expect(networkStatus(host.runner, ROOT).ready).toBe(true)
  })

  test('says what it did, and says that vm up win and vm doctor, as a normal user, still cannot check the rules', () => {
    const {run} = world()
    const printed = run()
    expect(printed).toContain(`loaded ${ANCHOR_FILE} into the pf anchor ${ANCHOR_PATH}`)
    expect(printed).toContain('enabled pf')
    expect(printed).toContain('cannot read pf without root')
    expect(printed).toContain('vm up win still exits 78')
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
