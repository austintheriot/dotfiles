import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {ISOLATION_CHANGES, isolationDecision, LAUNCH_ALLOWANCE, type Allowance} from './isolation'
import {parsePrlSharing, switchFlag, type PrlChange, type PrlSharing} from './prlctl'

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')
const XFER = {name: 'vm-xfer', path: '/xfer/pr-qa-7-win', writable: true}
const NO_MIC: Allowance = {shareName: 'vm-xfer', mic: 'none'}

function sharing(overrides: Partial<PrlSharing> = {}): PrlSharing {
  return {
    hostShares: [XFER],
    switches: {'Miscellaneous Sharing/Shared clipboard mode': false, 'Shared Profile/enabled': false},
    devices: [
      {kind: 'hdd0', connected: true},
      {kind: 'net0', connected: true, type: 'shared'},
      {kind: 'sound0', connected: true},
      {kind: 'sound0/input', connected: false}
    ],
    macAddress: '001C42000001',
    smbiosUuid: '00000000-0000-4000-8000-000000000002',
    smbiosSerial: '',
    ...overrides
  }
}

const withSwitch = (name: string, on: boolean) => sharing({switches: {...sharing().switches, [name]: on}})
const withMic = (connected: boolean) => sharing({devices: sharing().devices.map(device => (device.kind === 'sound0/input' ? {...device, connected} : device))})

const applied = (base: PrlSharing, changes: readonly PrlChange[]): PrlSharing => ({
  ...base,
  switches: {...base.switches, ...Object.fromEntries(changes.flatMap(change => (change.kind === 'switch' ? [[change.switch, change.on]] : [])))}
})

describe('isolationDecision', () => {
  test('the allowed share alone passes', () => {
    expect(isolationDecision(sharing(), NO_MIC)).toEqual({ok: true})
  })

  test('an enabled clipboard fails and names the clipboard', () => {
    expect(isolationDecision(withSwitch('Miscellaneous Sharing/Shared clipboard mode', true), NO_MIC)).toEqual({ok: false, enabled: ['Miscellaneous Sharing/Shared clipboard mode']})
  })

  test('a switch the code does not know fails when it is on', () => {
    expect(isolationDecision(withSwitch('Miscellaneous Sharing/newFeature2027', true), NO_MIC)).toEqual({ok: false, enabled: ['Miscellaneous Sharing/newFeature2027']})
  })

  test('a switch the code does not know passes when it is off', () => {
    expect(isolationDecision(withSwitch('Miscellaneous Sharing/newFeature2027', false), NO_MIC)).toEqual({ok: true})
  })

  test('a connected host microphone passes when mic is host', () => {
    expect(isolationDecision(withMic(true), {shareName: 'vm-xfer', mic: 'host'})).toEqual({ok: true})
  })

  test('a connected host microphone fails when mic is loopback or none', () => {
    const refusal = {ok: false, enabled: ['host microphone sound0/input']}
    expect(isolationDecision(withMic(true), {shareName: 'vm-xfer', mic: 'loopback'})).toEqual(refusal)
    expect(isolationDecision(withMic(true), NO_MIC)).toEqual(refusal)
  })

  test('a host share other than the allowed one fails and names the share', () => {
    const shares = sharing({hostShares: [XFER, {name: 'Home', path: '/Users/qauser', writable: true}]})
    expect(isolationDecision(shares, NO_MIC)).toEqual({ok: false, enabled: ['host share Home']})
  })

  test('a connected device of a kind the code does not know fails', () => {
    const devices = sharing({devices: [...sharing().devices, {kind: 'serial0', connected: true}, {kind: 'camera0', connected: false}]})
    expect(isolationDecision(devices, NO_MIC)).toEqual({ok: false, enabled: ['device serial0']})
  })

  test('a connected bridged or host-only adapter fails and names its type', () => {
    const adapter = (type: string) => sharing({devices: sharing().devices.map(device => (device.kind === 'net0' ? {...device, type} : device))})
    expect(isolationDecision(adapter('bridged'), NO_MIC)).toEqual({ok: false, enabled: ['network adapter net0 (bridged)']})
    expect(isolationDecision(adapter('host-only'), NO_MIC)).toEqual({ok: false, enabled: ['network adapter net0 (host-only)']})
  })

  test('a connected adapter with no type fails', () => {
    const untyped = sharing({devices: sharing().devices.map(device => (device.kind === 'net0' ? {kind: 'net0', connected: true} : device))})
    expect(isolationDecision(untyped, NO_MIC)).toEqual({ok: false, enabled: ['network adapter net0 (no type)']})
  })

  test('a second adapter net1 that is not shared fails, and a disconnected one passes', () => {
    const second = (connected: boolean) => sharing({devices: [...sharing().devices, {kind: 'net1', connected, type: 'bridged'}]})
    expect(isolationDecision(second(true), NO_MIC)).toEqual({ok: false, enabled: ['network adapter net1 (bridged)']})
    expect(isolationDecision(second(false), NO_MIC)).toEqual({ok: true})
  })

  test('a switch in a section the code does not know fails, read through the parser', () => {
    const json = JSON.stringify([{...JSON.parse(fixture('prlctl-list-info-stopped-copy-one-pass.json'))[0], 'Host Bridge 2027': {'Share host keychain': 'on'}}])
    const decision = isolationDecision(parsePrlSharing(json, fixture('config-stopped.pvs')), {shareName: 'vm-xfer', mic: 'host'})
    expect(decision.ok ? [] : decision.enabled).toContain('Host Bridge 2027/Share host keychain')
  })

  test('a new section with a non-boolean string value fails, read through the parser', () => {
    const json = JSON.stringify([{...JSON.parse(fixture('prlctl-list-info-stopped-copy-one-pass.json'))[0], Clipboard: {mode: 'bidirectional'}, 'Shared Camera': {Camera: 'host'}}])
    const decision = isolationDecision(parsePrlSharing(json, fixture('config-stopped.pvs')), {shareName: 'vm-xfer', mic: 'host'})
    expect(decision.ok ? [] : decision.enabled).toEqual(expect.arrayContaining(['Clipboard/mode', 'Shared Camera/Camera']))
  })

  test('a hardware entry with no enabled field fails as a connected device', () => {
    expect(isolationDecision(sharing({devices: [...sharing().devices, {kind: 'camera0', connected: true}]}), NO_MIC)).toEqual({ok: false, enabled: ['device camera0']})
  })

  test('Shared Applications/enabled fails: the allowance names only the host folder switch and the one share', () => {
    expect(isolationDecision(withSwitch('Shared Applications/enabled', true), NO_MIC)).toEqual({ok: false, enabled: ['Shared Applications/enabled']})
  })

  test('predefined host shares fail, including the Unknown value Parallels prints after a running share change', () => {
    expect(isolationDecision(withSwitch('Host defined sharing', true), NO_MIC)).toEqual({ok: false, enabled: ['Host defined sharing']})
  })

  test('the host folder switch passes, because the one allowed share needs it', () => {
    expect(isolationDecision(withSwitch('Host Shared Folders/enabled', true), NO_MIC)).toEqual({ok: true})
  })

  test('the launch allowance is the vm-xfer share with no microphone', () => {
    expect(LAUNCH_ALLOWANCE).toEqual({shareName: 'vm-xfer', mic: 'none'})
  })
})

describe('the measured base', () => {
  test('the stopped copy of the base fails and names each enabled sharing switch and the host microphone', () => {
    const copy = parsePrlSharing(fixture('prlctl-list-info-stopped-copy-shared.json'), fixture('config-stopped.pvs'))
    const decision = isolationDecision(copy, NO_MIC)
    expect(decision.ok).toBe(false)
    expect(decision.ok ? [] : decision.enabled).toEqual(
      expect.arrayContaining([
        'Miscellaneous Sharing/Shared clipboard mode',
        'Miscellaneous Sharing/Shared cloud',
        'Shared Profile/enabled',
        'Guest Shared Folders/enabled',
        'SmartMount/enabled',
        'Shared Applications/Guest-to-host apps sharing',
        'USB and Bluetooth/Automatic sharing cameras',
        'Advanced/Share host location',
        'host microphone sound0/input'
      ])
    )
  })

  test('after one pass of the changes, the copy still fails on the gamepad switch the real prlctl left on and on Shared Applications', () => {
    const copy = parsePrlSharing(fixture('prlctl-list-info-stopped-copy-one-pass.json'), fixture('config-stopped.pvs'))
    expect(isolationDecision(copy, {shareName: 'vm-xfer', mic: 'host'})).toEqual({ok: false, enabled: ['USB and Bluetooth/Automatic sharing gamepads', 'Shared Applications/enabled']})
  })

  test('after the measured second gamepad change, the copy fails only on the measured findings: Shared Applications and the host input', () => {
    const copy = parsePrlSharing(fixture('prlctl-list-info-stopped-copy-one-pass.json'), fixture('config-stopped.pvs'))
    const retried = applied(copy, ISOLATION_CHANGES.filter(change => change.switch === 'USB and Bluetooth/Automatic sharing gamepads'))
    expect(isolationDecision(retried, NO_MIC)).toEqual({ok: false, enabled: ['Shared Applications/enabled', 'host microphone sound0/input']})
  })
})

describe('ISOLATION_CHANGES', () => {
  test('every change turns a switch off that a real prlctl set flag can turn off', () => {
    expect(ISOLATION_CHANGES.length).toBeGreaterThan(0)
    for (const change of ISOLATION_CHANGES) {
      expect(change).toMatchObject({kind: 'switch', on: false})
      expect(() => switchFlag(change.switch, change.on)).not.toThrow()
    }
  })

  test('the changes cover predefined shares, the profile, guest shares, apps, SmartMount, clipboard, cloud, camera, USB, printers, gamepads, and location', () => {
    const names = ISOLATION_CHANGES.map(change => change.switch)
    expect(names).toEqual(
      expect.arrayContaining([
        'Host defined sharing',
        'Shared Profile/enabled',
        'Guest Shared Folders/enabled',
        'Shared Applications/Host-to-guest apps sharing',
        'Shared Applications/Guest-to-host apps sharing',
        'SmartMount/enabled',
        'Miscellaneous Sharing/Shared clipboard mode',
        'Miscellaneous Sharing/Shared cloud',
        'USB and Bluetooth/Automatic sharing cameras',
        'USB and Bluetooth/Automatic sharing smart cards',
        'USB and Bluetooth/Automatic sharing gamepads',
        'Print Management/Synchronize with host printers',
        'Advanced/Share host location'
      ])
    )
  })
})
