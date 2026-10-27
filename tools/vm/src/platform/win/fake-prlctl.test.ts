import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {vmErrorFrom} from '../../test-support/vm-error'
import {fakePrlctl, fakeVm, memoryGuest, type FakeBundle, type GuestProgram, type GuestServer} from './fake-prlctl'
import type {PrlChange} from './prlctl'

const TOOL = 'C:\\ProgramData\\vm\\vm-tool.exe'
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

const writeStdinToShare: GuestProgram = ({user, argv, stdin, share}) => {
  share.set(argv[1] ?? 'unnamed', stdin ?? new Uint8Array())
  return {code: 0, stdout: encode(user)}
}

const echo: GuestServer = input => ({output: input, exited: Promise.resolve(0)})

const copyOf = (source: ReturnType<typeof fakeVm>, home: string, name: string): FakeBundle => ({
  name,
  state: source.state,
  description: source.description,
  home,
  os: source.os,
  sharing: source.sharing
})

const readAll = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())

describe('fakePrlctl', () => {
  test('a suspended VM refuses every change', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', state: 'suspended'})
    const prlctl = fakePrlctl([base])
    const changes: PrlChange[] = [
      {kind: 'name', name: 'pr-qa-1-win'},
      {kind: 'description', text: 'vm-source=pr-qa-base-win-1'},
      {kind: 'mac-address', mac: '001C42000009'},
      {kind: 'share-add', name: 'vm-xfer', path: '/tmp/share'},
      {kind: 'share-remove', name: 'vm-xfer'},
      {kind: 'switch', switch: 'Miscellaneous Sharing/Shared clipboard mode', on: false},
      {kind: 'device', device: 'sound0', connected: false}
    ]
    for (const change of changes) expect(vmErrorFrom(() => prlctl.set(base.uuid, change)).exitCode).toBe(EXIT.unavailable)
    expect(prlctl.vms()).toEqual([base])
  })

  test('a running VM takes each change', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const prlctl = fakePrlctl([vm])
    prlctl.set(vm.uuid, {kind: 'share-add', name: 'vm-xfer', path: '/tmp/share'})
    prlctl.set(vm.uuid, {kind: 'switch', switch: 'Miscellaneous Sharing/Shared clipboard mode', on: false})
    prlctl.set(vm.uuid, {kind: 'device', device: 'sound0', connected: false})
    prlctl.set(vm.uuid, {kind: 'mac-address', mac: '001C42000009'})
    const sharing = prlctl.sharing(vm.uuid)
    expect(sharing.hostShares).toContainEqual({name: 'vm-xfer', path: '/tmp/share', writable: true})
    expect(sharing.switches['Miscellaneous Sharing/Shared clipboard mode']).toBe(false)
    expect(sharing.devices).toContainEqual({kind: 'sound0', connected: false})
    expect(sharing.macAddress).toBe('001C42000009')
  })

  test('a switch with no known prlctl set flag is refused, as the real prlctl boundary refuses it', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const prlctl = fakePrlctl([vm])
    expect(vmErrorFrom(() => prlctl.set(vm.uuid, {kind: 'switch', switch: 'Miscellaneous Sharing/newFeature2027', on: false})).exitCode).toBe(EXIT.software)
  })

  test('register of a copy gives a new VM UUID and keeps the source registered', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', state: 'suspended', home: '/vms/pr-qa-base-win-1.pvm'})
    const prlctl = fakePrlctl([base], {bundles: [copyOf(base, '/vms/pr-qa-7-win.pvm', 'pr-qa-7-win')]})
    const uuid = prlctl.register('/vms/pr-qa-7-win.pvm')
    expect(uuid).not.toBe(base.uuid)
    expect(prlctl.list().map(vm => [vm.name, vm.state])).toEqual([
      ['pr-qa-base-win-1', 'suspended'],
      ['pr-qa-7-win', 'suspended']
    ])
    expect(prlctl.sharing(uuid).smbiosUuid).toBe(base.sharing.smbiosUuid)
    expect(prlctl.sharing(uuid).macAddress).toBe(base.sharing.macAddress)
  })

  test('register of an already registered bundle path fails', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', home: '/vms/pr-qa-base-win-1.pvm'})
    const prlctl = fakePrlctl([base])
    expect(vmErrorFrom(() => prlctl.register('/vms/pr-qa-base-win-1.pvm/')).exitCode).toBe(EXIT.unavailable)
    expect(prlctl.vms()).toEqual([base])
  })

  test('register of a duplicate name fails', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', home: '/vms/pr-qa-base-win-1.pvm'})
    const prlctl = fakePrlctl([base], {bundles: [copyOf(base, '/vms/copy.pvm', 'pr-qa-base-win-1')]})
    expect(vmErrorFrom(() => prlctl.register('/vms/copy.pvm')).exitCode).toBe(EXIT.unavailable)
    expect(prlctl.vms()).toEqual([base])
  })

  test('register of a path with no bundle fails', () => {
    const prlctl = fakePrlctl([])
    expect(vmErrorFrom(() => prlctl.register('/vms/missing.pvm')).exitCode).toBe(EXIT.unavailable)
  })

  test('stop --kill leaves a suspended VM suspended, and --drop-state stops it', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', state: 'suspended'})
    const prlctl = fakePrlctl([base])
    prlctl.stop(base.uuid, 'kill')
    expect(prlctl.list().map(vm => vm.state)).toEqual(['suspended'])
    prlctl.stop(base.uuid, 'drop-state')
    expect(prlctl.list().map(vm => vm.state)).toEqual(['stopped'])
  })

  test('start, suspend, and resume move the VM through its states, a headless resume keeps the saved view, and a window resume shows the window', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'stopped'})
    const prlctl = fakePrlctl([vm])
    prlctl.start(vm.uuid, false)
    expect(prlctl.vms().map(each => [each.state, each.window])).toEqual([['running', false]])
    prlctl.suspend(vm.uuid)
    expect(prlctl.list().map(each => each.state)).toEqual(['suspended'])
    prlctl.resume(vm.uuid, false)
    expect(prlctl.vms().map(each => [each.state, each.window])).toEqual([['running', false]])
    prlctl.suspend(vm.uuid)
    prlctl.resume(vm.uuid, true)
    expect(prlctl.vms().map(each => [each.state, each.window])).toEqual([['running', true]])
  })

  test('unregisterAndDelete removes the VM and its bundle', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', home: '/vms/pr-qa-1-win.pvm'})
    const prlctl = fakePrlctl([vm])
    prlctl.unregisterAndDelete(vm.uuid)
    expect(prlctl.vms()).toEqual([])
    expect(vmErrorFrom(() => prlctl.register('/vms/pr-qa-1-win.pvm')).exitCode).toBe(EXIT.unavailable)
  })

  test('unregisterAndDelete refuses a VM that is not stopped and keeps it', () => {
    const running = fakeVm({name: 'pr-qa-1-win', state: 'running', home: '/vms/pr-qa-1-win.pvm'})
    const suspended = fakeVm({name: 'pr-qa-2-win', state: 'suspended', home: '/vms/pr-qa-2-win.pvm'})
    const prlctl = fakePrlctl([running, suspended])
    expect(vmErrorFrom(() => prlctl.unregisterAndDelete(running.uuid)).exitCode).toBe(EXIT.unavailable)
    expect(vmErrorFrom(() => prlctl.unregisterAndDelete(suspended.uuid)).exitCode).toBe(EXIT.unavailable)
    expect(prlctl.list().map(vm => [vm.name, vm.state])).toEqual([
      ['pr-qa-1-win', 'running'],
      ['pr-qa-2-win', 'suspended']
    ])
  })

  test('a register fault registers the bundle and then throws', () => {
    const base = fakeVm({name: 'pr-qa-base-win-1', state: 'suspended', home: '/vms/pr-qa-base-win-1.pvm'})
    const prlctl = fakePrlctl([base], {bundles: [copyOf(base, '/vms/pr-qa-7-win.pvm', 'pr-qa-7-win')], registerFault: 'after-registering'})
    expect(vmErrorFrom(() => prlctl.register('/vms/pr-qa-7-win.pvm')).exitCode).toBe(EXIT.unavailable)
    expect(prlctl.list().map(vm => vm.name)).toEqual(['pr-qa-base-win-1', 'pr-qa-7-win'])
  })

  test('exec as desktop writes into the shared in-memory folder', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}})
    const prlctl = fakePrlctl([vm], {guest})
    const result = await prlctl.exec(vm.uuid, 'desktop', [TOOL, 'runs/a/command'], encode('dir'))
    expect(result.hostCode).toBe(0)
    expect(decode(result.stdout)).toBe('desktop')
    expect(decode(guest.share.get('runs/a/command'))).toBe('dir')
  })

  test('execSync as desktop writes into the same folder and returns at once', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}})
    const prlctl = fakePrlctl([vm], {guest})
    const result = prlctl.execSync(vm.uuid, 'desktop', [TOOL, 'runs/b/command'], encode('ver'))
    expect(result.hostCode).toBe(0)
    expect(decode(result.stdout)).toBe('desktop')
    expect(decode(guest.share.get('runs/b/command'))).toBe('ver')
  })

  test('exec on a VM that is not running fails on the host and runs nothing in the guest', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'suspended'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}})
    const prlctl = fakePrlctl([vm], {guest})
    expect(prlctl.execSync(vm.uuid, 'system', [TOOL, 'runs/c/command']).hostCode).not.toBe(0)
    expect(guest.share.size).toBe(0)
  })

  test('the flake option returns 255 after the guest side ran, on exec and execSync', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}})
    const prlctl = fakePrlctl([vm], {guest, execFlake: call => (call <= 2 ? 'after-guest' : undefined)})
    const flakedAsync = await prlctl.exec(vm.uuid, 'system', [TOOL, 'first'])
    const flakedSync = prlctl.execSync(vm.uuid, 'system', [TOOL, 'second'])
    const passed = prlctl.execSync(vm.uuid, 'system', [TOOL, 'third'])
    for (const flaked of [flakedAsync, flakedSync]) {
      expect(flaked.hostCode).toBe(255)
      expect(flaked.stdout.length).toBe(0)
      expect(flaked.stderr).toContain('Invalid argument')
    }
    expect(passed.hostCode).toBe(0)
    expect([...guest.share.keys()]).toEqual(['first', 'second', 'third'])
  })

  test('a before-guest flake returns 255 and runs nothing in the guest, on exec and execSync', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}})
    const prlctl = fakePrlctl([vm], {guest, execFlake: call => (call <= 2 ? 'before-guest' : undefined)})
    const flakedAsync = await prlctl.exec(vm.uuid, 'system', [TOOL, 'first'])
    const flakedSync = prlctl.execSync(vm.uuid, 'system', [TOOL, 'second'])
    for (const flaked of [flakedAsync, flakedSync]) {
      expect(flaked.hostCode).toBe(255)
      expect(flaked.stdout.length).toBe(0)
      expect(flaked.stderr).toContain('Invalid argument')
    }
    expect(guest.share.size).toBe(0)
    expect(prlctl.execSync(vm.uuid, 'system', [TOOL, 'third']).hostCode).toBe(0)
    expect([...guest.share.keys()]).toEqual(['third'])
  })

  test('aborting an execStream ends it even when the guest side never exits', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const hung: GuestServer = input => ({output: input, exited: new Promise<number>(() => undefined)})
    const prlctl = fakePrlctl([vm], {guest: memoryGuest({servers: {[TOOL]: hung}})})
    const abort = new AbortController()
    const stream = prlctl.execStream(vm.uuid, 'system', [TOOL, 'relay'], abort.signal)
    stream.stdin.write(encode('ping'))
    abort.abort()
    expect(decode(await readAll(stream.stdout))).toBe('ping')
    expect(await stream.exited).not.toBe(0)
  })

  test('execStream bytes round trip through the fake guest', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const prlctl = fakePrlctl([vm], {guest: memoryGuest({servers: {[TOOL]: echo}})})
    const stream = prlctl.execStream(vm.uuid, 'system', [TOOL, 'relay'])
    stream.stdin.write(encode('ping '))
    stream.stdin.write(encode('pong'))
    stream.stdin.end()
    expect(decode(await readAll(stream.stdout))).toBe('ping pong')
    expect(await stream.exited).toBe(0)
  })

  test('argv over 1 KB throws EXIT.software before the guest side runs', async () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const guest = memoryGuest({programs: {[TOOL]: writeStdinToShare}, servers: {[TOOL]: echo}})
    const prlctl = fakePrlctl([vm], {guest})
    const argv = [TOOL, 'x'.repeat(1024)]
    expect(vmErrorFrom(() => prlctl.execSync(vm.uuid, 'system', argv)).exitCode).toBe(EXIT.software)
    expect(vmErrorFrom(() => prlctl.execStream(vm.uuid, 'system', argv)).exitCode).toBe(EXIT.software)
    const rejection = await prlctl.exec(vm.uuid, 'system', argv).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(rejection instanceof VmError ? rejection.exitCode : rejection).toBe(EXIT.software)
    expect(guest.share.size).toBe(0)
  })

  test('vms returns copies, so a caller cannot change the fake by editing the result', () => {
    const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
    const prlctl = fakePrlctl([vm])
    const [listed] = prlctl.vms()
    if (listed === undefined) throw new Error('the fake lists no VM')
    listed.state = 'stopped'
    expect(prlctl.list().map(each => each.state)).toEqual(['running'])
  })
})
