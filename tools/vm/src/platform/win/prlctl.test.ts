import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import type {RunOptions, RunResult, Runner} from '../../proc'
import {PRLCTL_TIMEOUT_MS} from '../time-bounds'
import {PRLCTL_EXEC_TIMEOUT_MS} from './exec-core'
import {createRealPrlctl, NOT_SHARING, parsePrlList, parsePrlSharing} from './prlctl'

const fixture = (name: string) => readFileSync(join(import.meta.dir, 'fixtures', name), 'utf8')

const withEntry = (json: string, change: (entry: Record<string, unknown>) => void): string => {
  const parsed: unknown = JSON.parse(json)
  if (!Array.isArray(parsed)) throw new Error('the fixture is not a list')
  const [entry] = parsed
  if (typeof entry !== 'object' || entry === null) throw new Error('the fixture has no entry')
  change(entry)
  return JSON.stringify(parsed)
}

describe('parsePrlList', () => {
  test('parses a suspended VM', () => {
    expect(parsePrlList(fixture('prlctl-list-info-suspended.json'))).toEqual([
      {uuid: '00000000-0000-4000-8000-000000000001', name: 'pr-qa-spike-win', state: 'suspended', description: '', home: '/Users/qauser/Parallels/pr-qa-spike-win.pvm', os: 'windows'}
    ])
  })

  test('parses the OS of a macOS guest, from a fixture whose shape comes from the Windows fixture', () => {
    expect(parsePrlList(fixture('prlctl-list-info-macos-running.json')).map(vm => ({name: vm.name, os: vm.os, state: vm.state}))).toEqual([
      {name: 'pr-qa-spike-macpd-base', os: 'macos', state: 'running'}
    ])
  })

  test('an unknown Parallels OS value parses as other', () => {
    const unknown = withEntry(fixture('prlctl-list-info-stopped.json'), entry => (entry['OS'] = 'freebsd'))
    const absent = withEntry(fixture('prlctl-list-info-stopped.json'), entry => delete entry['OS'])
    expect([...parsePrlList(unknown), ...parsePrlList(absent)].map(vm => vm.os)).toEqual(['other', 'other'])
  })

  test('parses a Linux distribution as linux', () => {
    const json = withEntry(fixture('prlctl-list-info-stopped.json'), entry => (entry['OS'] = 'ubuntu'))
    expect(parsePrlList(json).map(vm => vm.os)).toEqual(['linux'])
  })

  test('parses the running and stopped states', () => {
    expect(parsePrlList(fixture('prlctl-list-info-running.json')).map(vm => vm.state)).toEqual(['running'])
    expect(parsePrlList(fixture('prlctl-list-info-stopped.json')).map(vm => vm.state)).toEqual(['stopped'])
  })

  test('maps a state it does not know to transitioning', () => {
    const json = withEntry(fixture('prlctl-list-info-stopped.json'), entry => (entry['State'] = 'resuming'))
    expect(parsePrlList(json).map(vm => vm.state)).toEqual(['transitioning'])
  })

  test('maps an inherited object key to transitioning, not to a prototype value', () => {
    const json = withEntry(fixture('prlctl-list-info-stopped.json'), entry => (entry['State'] = 'constructor'))
    expect(parsePrlList(json).map(vm => vm.state)).toEqual(['transitioning'])
  })

  test('refuses output that is not a VM list with exit 69', () => {
    for (const json of ['not json', '{}', '[{"ID": 3}]']) expect(vmErrorFrom(() => parsePrlList(json)).exitCode).toBe(EXIT.unavailable)
  })
})

describe('parsePrlSharing', () => {
  test('parses shares, switches, and devices', () => {
    const sharing = parsePrlSharing(fixture('prlctl-list-info-suspended.json'), fixture('config-suspended.pvs'))
    expect(sharing.hostShares).toEqual([{name: 'vmbrowser', path: '/Users/qauser/vm-xfer-root/share', writable: true}])
    expect(sharing.switches).toMatchObject({
      'Host Shared Folders/enabled': false,
      'Host defined sharing': false,
      'Miscellaneous Sharing/Shared clipboard mode': false,
      'Miscellaneous Sharing/Shared cloud': false,
      'Print Management/Synchronize with host printers': true,
      'USB and Bluetooth/Automatic sharing cameras': true,
      'Shared Applications/enabled': true,
      'Advanced/Share host location': true
    })
    expect(sharing.devices).toEqual([
      {kind: 'cpu', connected: true},
      {kind: 'memory', connected: true},
      {kind: 'video', connected: true},
      {kind: 'memory_quota', connected: true},
      {kind: 'hdd0', connected: true},
      {kind: 'cdrom0', connected: false},
      {kind: 'usb', connected: true},
      {kind: 'net0', connected: true, type: 'shared'},
      {kind: 'sound0', connected: true},
      {kind: 'sound0/input', connected: true}
    ])
    expect(sharing.macAddress).toBe('001C42000001')
    expect(sharing.smbiosUuid).toBe('00000000-0000-4000-8000-000000000002')
  })

  test('a switch in a section the parser does not know is reported', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Host Bridge 2027'] = {'Share host keychain': 'on'}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).switches['Host Bridge 2027/Share host keychain']).toBe(true)
  })

  test('a new top-level switch is reported, and Unknown reads as on', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Host sharing 2027'] = 'Unknown'))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).switches['Host sharing 2027']).toBe(true)
  })

  test('a nested switch inside a known section is reported with its full path', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Miscellaneous Sharing'] = {'Shared clipboard mode': 'off', 'Shared cloud': 'off', Drives: {'iCloud Drive': 'on'}}
    })
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).switches['Miscellaneous Sharing/Drives/iCloud Drive']).toBe(true)
  })

  test('a numeric 1 is on and a numeric 0 is off', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Miscellaneous Sharing'] = {'Shared clipboard mode': 1, 'Shared cloud': 0}
    })
    const switches = parsePrlSharing(json, fixture('config-suspended.pvs')).switches
    expect([switches['Miscellaneous Sharing/Shared clipboard mode'], switches['Miscellaneous Sharing/Shared cloud']]).toEqual([true, false])
  })

  test('a hardware entry with no enabled field counts as connected', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Hardware'] = {camera0: {device: 'FaceTime HD Camera'}}
    })
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([{kind: 'camera0', connected: true}])
  })

  test('a network adapter carries its type, and a missing type stays missing', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Hardware'] = {net0: {enabled: true, type: 'bridged'}, net1: {enabled: true}}
    })
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([
      {kind: 'net0', connected: true, type: 'bridged'},
      {kind: 'net1', connected: true}
    ])
  })

  test('settings that share nothing are not reported, and identity fields are not switches', () => {
    const switches = parsePrlSharing(fixture('prlctl-list-info-suspended.json'), fixture('config-suspended.pvs')).switches
    const on = Object.entries(switches).filter(([, value]) => value).map(([name]) => name)
    expect(on).not.toContain('Security/TPM enabled')
    expect(on).not.toContain('Time Synchronization/enabled')
    expect(on).not.toContain('State')
  })

  test('a string value in a new section is reported whatever the field name', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Clipboard'] = {mode: 'bidirectional'}
      entry['Shared Camera'] = {Camera: 'host'}
    })
    const switches = parsePrlSharing(json, fixture('config-suspended.pvs')).switches
    expect([switches['Clipboard/mode'], switches['Shared Camera/Camera']]).toEqual([true, true])
  })

  test('a number other than 0 is on', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Miscellaneous Sharing'] = {'Shared clipboard mode': 2, 'Shared cloud': 0}))
    const switches = parsePrlSharing(json, fixture('config-suspended.pvs')).switches
    expect([switches['Miscellaneous Sharing/Shared clipboard mode'], switches['Miscellaneous Sharing/Shared cloud']]).toEqual([true, false])
  })

  test('an unknown string value is on, and each explicit off value is off', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Advanced'] = {'Drag and drop': 'both', a: 'off', b: 'false', c: '0', d: 'disabled', e: 'none', f: 'no', g: '', h: null}
    })
    const switches = parsePrlSharing(json, fixture('config-suspended.pvs')).switches
    expect(Object.entries(switches).filter(([name]) => name.startsWith('Advanced/'))).toEqual([
      ['Advanced/Drag and drop', true],
      ['Advanced/a', false],
      ['Advanced/b', false],
      ['Advanced/c', false],
      ['Advanced/d', false],
      ['Advanced/e', false],
      ['Advanced/f', false],
      ['Advanced/g', false],
      ['Advanced/h', false]
    ])
  })

  test('a field inside a device entry that the parser does not know is reported', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Hardware'] = {usb: {enabled: true, autoconnect: 'host'}}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).switches['Hardware/usb/autoconnect']).toBe(true)
  })

  test('the known fields of the measured devices are not reported', () => {
    const switches = parsePrlSharing(fixture('prlctl-list-info-suspended.json'), fixture('config-suspended.pvs')).switches
    expect(Object.entries(switches).filter(([name, on]) => name.startsWith('Hardware/') && on)).toEqual([])
  })

  test('a mixer that is not a string still gives a connected host microphone', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Hardware'] = {sound0: {enabled: true, output: 'Default', mixer: 7}}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([
      {kind: 'sound0', connected: true},
      {kind: 'sound0/input', connected: true}
    ])
  })

  test('an enabled value that is not a boolean counts as connected', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Hardware'] = {serial0: {enabled: 'no'}}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([{kind: 'serial0', connected: true}])
  })

  test('an identity key that becomes an object is walked', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Template'] = {'Share host drives': 'on'}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).switches['Template/Share host drives']).toBe(true)
  })

  test('the timezone field is excluded in both polarities', () => {
    const timezone = (value: string) =>
      withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['Time Synchronization'] = {enabled: true, 'Timezone synchronization disabled': value}))
    for (const value of ['on', 'off']) expect(parsePrlSharing(timezone(value), fixture('config-suspended.pvs')).switches['Time Synchronization/Timezone synchronization disabled']).toBeUndefined()
  })

  test('every excluded path carries a reason', () => {
    expect(Object.entries(NOT_SHARING).filter(([, reason]) => reason.trim().length < 10)).toEqual([])
  })

  test('a sound device with no mixer has no host microphone entry', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Hardware'] = {sound0: {enabled: true, output: 'Default'}}
    })
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([{kind: 'sound0', connected: true}])
  })

  test('a disabled sound device reads its host microphone as not connected', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Hardware'] = {sound0: {enabled: false, output: 'Default', mixer: 'Default'}}
    })
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).devices).toEqual([
      {kind: 'sound0', connected: false},
      {kind: 'sound0/input', connected: false}
    ])
  })

  test('reads the host share switch after a run, and Unknown host defined sharing is off when config.pvs shares no Mac disk and no home folder', () => {
    const sharing = parsePrlSharing(fixture('prlctl-list-info-stopped-after-run.json'), fixture('config-stopped.pvs'))
    expect(sharing.switches['Host Shared Folders/enabled']).toBe(true)
    expect(sharing.switches['Host defined sharing']).toBe(false)
  })

  const UNKNOWN_HOST_DEFINED = fixture('prlctl-list-info-stopped-after-run.json')
  const hostDefinedWith = (configPvs: string) => parsePrlSharing(UNKNOWN_HOST_DEFINED, configPvs).switches['Host defined sharing']

  test('Unknown host defined sharing stays on when config.pvs shares all Mac disks or the home folder', () => {
    expect(hostDefinedWith(fixture('config-stopped.pvs').replace('<ShareAllMacDisks>0</ShareAllMacDisks>', '<ShareAllMacDisks>1</ShareAllMacDisks>'))).toBe(true)
    expect(hostDefinedWith(fixture('config-stopped.pvs').replace('<ShareUserHomeDir>0</ShareUserHomeDir>', '<ShareUserHomeDir>1</ShareUserHomeDir>'))).toBe(true)
  })

  test('Unknown host defined sharing stays on when config.pvs does not name both fields', () => {
    expect(hostDefinedWith(fixture('config-stopped.pvs').replace('<ShareUserHomeDir>0</ShareUserHomeDir>', ''))).toBe(true)
    expect(hostDefinedWith(fixture('config-stopped.pvs').replace(/<HostSharing[\s\S]*<\/HostSharing>/, ''))).toBe(true)
  })

  test('a host defined sharing value other than Off or Unknown stays on, whatever config.pvs says', () => {
    const json = withEntry(UNKNOWN_HOST_DEFINED, entry => (entry['Host defined sharing'] = 'Home'))
    expect(parsePrlSharing(json, fixture('config-stopped.pvs')).switches['Host defined sharing']).toBe(true)
  })

  test('parses the SMBIOS serial', () => {
    expect(parsePrlSharing(fixture('prlctl-list-info-suspended.json'), fixture('config-suspended.pvs')).smbiosSerial).toBe('')
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => (entry['SMBIOS settings'] = {'System serial number': 'Parallels-00 00 00 02'}))
    expect(parsePrlSharing(json, fixture('config-suspended.pvs')).smbiosSerial).toBe('Parallels-00 00 00 02')
  })

  test('an unknown switch name parses as a switch, not an error', () => {
    const json = withEntry(fixture('prlctl-list-info-suspended.json'), entry => {
      entry['Miscellaneous Sharing'] = {'Shared clipboard mode': 'bidirectional', newFeature2027: 'on'}
    })
    const sharing = parsePrlSharing(json, fixture('config-suspended.pvs'))
    expect(sharing.switches['Miscellaneous Sharing/newFeature2027']).toBe(true)
    expect(sharing.switches['Miscellaneous Sharing/Shared clipboard mode']).toBe(true)
  })

  test('refuses a list that does not hold exactly one VM with exit 69', () => {
    const pvs = fixture('config-suspended.pvs')
    expect(vmErrorFrom(() => parsePrlSharing('[]', pvs)).exitCode).toBe(EXIT.unavailable)
    const one = fixture('prlctl-list-info-suspended.json').trim().slice(1, -1)
    expect(vmErrorFrom(() => parsePrlSharing(`[${one}, ${one}]`, pvs)).exitCode).toBe(EXIT.unavailable)
  })

  test('reads <SourceVmUuid> of a registered copy as the SMBIOS UUID', () => {
    const sharing = parsePrlSharing(fixture('prlctl-list-info-stopped-after-run.json'), fixture('config-copy-with-vm-xfer.pvs'))
    expect(sharing.smbiosUuid).toBe('00000000-0000-4000-8000-000000000002')
  })

  test('refuses a config with no SMBIOS UUID with exit 69', () => {
    expect(vmErrorFrom(() => parsePrlSharing(fixture('prlctl-list-info-suspended.json'), '<ParallelsVirtualMachine/>')).exitCode).toBe(EXIT.unavailable)
  })
})

const hungRunner = (bounds: (number | undefined)[]): Runner => (_command: string[], options?: RunOptions): RunResult => {
  bounds.push(options?.timeoutMs)
  return {code: 1, stdout: '', stderr: '', timedOut: true}
}

describe('createRealPrlctl', () => {
  test('a prlctl call past its bound throws exit 69 and names the verb and the bound', () => {
    const bounds: (number | undefined)[] = []
    const error = vmErrorFrom(() => createRealPrlctl(hungRunner(bounds)).list())
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('prlctl list')
    expect(error.message).toContain(`${PRLCTL_TIMEOUT_MS / 1000} s`)
    expect(bounds).toEqual([PRLCTL_TIMEOUT_MS])
  })

  test('an execSync past its bound throws exit 69 and names the verb and the bound', () => {
    const bounds: (number | undefined)[] = []
    const error = vmErrorFrom(() => createRealPrlctl(hungRunner(bounds)).execSync('00000000-0000-4000-8000-000000000001', 'system', ['C:\\vm\\tool.exe']))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('prlctl exec')
    expect(error.message).toContain(`${PRLCTL_EXEC_TIMEOUT_MS / 1000} s`)
    expect(bounds).toEqual([PRLCTL_EXEC_TIMEOUT_MS])
  })

  test('the image settings map to the prlctl set flags the spec names', () => {
    const commands: string[][] = []
    const recording: Runner = command => {
      commands.push(command)
      return {code: 0, stdout: '', stderr: ''}
    }
    const prlctl = createRealPrlctl(recording)
    const uuid = '00000000-0000-4000-8000-000000000001'
    prlctl.set(uuid, {kind: 'setting', setting: 'tools-autoupdate', on: false})
    prlctl.set(uuid, {kind: 'setting', setting: 'pause-idle', on: false})
    prlctl.set(uuid, {kind: 'setting', setting: 'high-resolution', on: false})
    expect(commands).toEqual([
      ['prlctl', 'set', uuid, '--tools-autoupdate', 'no', '--auto-share-gamepad', 'off'],
      ['prlctl', 'set', uuid, '--pause-idle', 'off', '--auto-share-gamepad', 'off'],
      ['prlctl', 'set', uuid, '--high-resolution', 'off', '--auto-share-gamepad', 'off']
    ])
  })

  test('a device change uses --device-set, which the real prlctl accepts on a stopped VM and on a running one', () => {
    const commands: string[][] = []
    const recording: Runner = command => {
      commands.push(command)
      return {code: 0, stdout: '', stderr: ''}
    }
    const prlctl = createRealPrlctl(recording)
    const uuid = '00000000-0000-4000-8000-000000000001'
    prlctl.set(uuid, {kind: 'device', device: 'sound0', connected: false})
    prlctl.set(uuid, {kind: 'device', device: 'sound0', connected: true})
    expect(commands).toEqual([
      ['prlctl', 'set', uuid, '--device-set', 'sound0', '--disconnect', '--auto-share-gamepad', 'off'],
      ['prlctl', 'set', uuid, '--device-set', 'sound0', '--connect', '--auto-share-gamepad', 'off']
    ])
  })

  test('every config write keeps gamepad sharing off, because Parallels turns it back on at any other write', () => {
    const commands: string[][] = []
    const recording: Runner = command => {
      commands.push(command)
      return {code: 0, stdout: '', stderr: ''}
    }
    const prlctl = createRealPrlctl(recording)
    const uuid = '00000000-0000-4000-8000-000000000001'
    prlctl.set(uuid, {kind: 'switch', switch: 'USB and Bluetooth/Automatic sharing gamepads', on: false})
    prlctl.set(uuid, {kind: 'switch', switch: 'USB and Bluetooth/Automatic sharing cameras', on: false})
    prlctl.start(uuid, true)
    expect(commands).toEqual([
      ['prlctl', 'set', uuid, '--auto-share-gamepad', 'off'],
      ['prlctl', 'set', uuid, '--auto-share-camera', 'off', '--auto-share-gamepad', 'off'],
      ['prlctl', 'set', uuid, '--startup-view', 'window', '--auto-share-gamepad', 'off'],
      ['prlctl', 'start', uuid]
    ])
  })

  const resumeCommands = (window: boolean): string[][] => {
    const commands: string[][] = []
    const recording: Runner = command => {
      commands.push(command)
      return {code: 0, stdout: command[1] === 'list' ? fixture('prlctl-list-info-suspended.json') : '', stderr: ''}
    }
    createRealPrlctl(recording).resume('00000000-0000-4000-8000-000000000001', window)
    return commands.filter(command => command[1] !== 'list')
  }

  test('a headless resume only resumes, because the clone copy starts headless', () => {
    expect(resumeCommands(false)).toEqual([['prlctl', 'resume', '00000000-0000-4000-8000-000000000001']])
  })

  test('a resume with a window sets the window view on the running VM and opens its bundle, which 20b measured to show the window', () => {
    const uuid = '00000000-0000-4000-8000-000000000001'
    expect(resumeCommands(true)).toEqual([
      ['prlctl', 'resume', uuid],
      ['prlctl', 'set', uuid, '--startup-view', 'window', '--auto-share-gamepad', 'off'],
      ['/usr/bin/open', '/Users/qauser/Parallels/pr-qa-spike-win.pvm']
    ])
  })
})
