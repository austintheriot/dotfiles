import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {
  ABORTED_EXIT_CODE,
  boundedExecArgv,
  switchFlag,
  type IByteSink,
  type IPrlctl,
  type PrlChange,
  type PrlExecResult,
  type PrlExecStream,
  type PrlSharing,
  type PrlState,
  type PrlStopMode,
  type PrlUser,
  type PrlVm
} from './prlctl'

export type FakeVm = {uuid: string; name: string; state: PrlState; description: string; home: string; sharing: PrlSharing; window: boolean}
// A bundle on disk that is not registered yet, such as a `cp -c -R` copy of a base. It keeps the source's SMBIOS UUID and MAC.
export type FakeBundle = Omit<FakeVm, 'uuid' | 'window'>

export interface IFakeGuest {
  run(user: PrlUser, argv: readonly string[], stdin: Uint8Array | undefined): PrlExecResult
  serve(argv: readonly string[]): {toGuest: IByteSink; fromGuest: ReadableStream<Uint8Array>; exited: Promise<number>}
}

export type GuestCall = {user: PrlUser; argv: readonly string[]; stdin: Uint8Array | undefined; share: Map<string, Uint8Array>}
export type GuestProgram = (call: GuestCall) => {code: number; stdout?: Uint8Array; stderr?: string}
export type GuestServer = (input: ReadableStream<Uint8Array>) => {output: ReadableStream<Uint8Array>; exited: Promise<number>}

// before-guest is the measured flake (the guest command never started). after-guest is the harder case: the guest ran.
export type ExecFlake = 'before-guest' | 'after-guest'
// The bundles on disk outside the fake, such as copies an IBundleStore made. register reads a bundle from here,
// and unregisterAndDelete removes it here, as prlctl delete removes the bundle directory.
export interface IFakeDisk {
  read(home: string): FakeBundle | undefined
  remove(home: string): void
}
// after-registering models the real register that times out, or that cannot find the new VM in the list,
// after Parallels registered the bundle.
export type RegisterFault = 'after-registering'
export type FakePrlctlOptions = {
  execFlake?: (call: number) => ExecFlake | undefined
  guest?: IFakeGuest
  bundles?: readonly FakeBundle[]
  disk?: IFakeDisk
  registerFault?: RegisterFault
}

const NOTHING = new Uint8Array()
// The text Parallels printed for the exec flake in Tasks 1 and 2.
const FLAKE_TEXT = 'Failed to execute the command: PrlJob_GetRetCode: Invalid argument\n'
const SUSPENDED_TEXT = 'This virtual machine is suspended. To be able to edit the configuration of this virtual machine, you need to stop it.'

const withoutTrailingSlash = (path: string) => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path)

const uuidFor = (name: string): string => {
  const hash = [...name].reduce((sum, character) => (sum * 31 + (character.codePointAt(0) ?? 0)) % 0x1000000000000, 7)
  return `00000000-0000-4000-8000-${hash.toString(16).padStart(12, '0')}`
}

export function fakeVm(overrides: Partial<FakeVm> & {name: string}): FakeVm {
  const uuid = overrides.uuid ?? uuidFor(overrides.name)
  const sharing: PrlSharing = {
    hostShares: [],
    switches: {},
    devices: [
      {kind: 'net0', connected: true},
      {kind: 'sound0', connected: true}
    ],
    macAddress: '001C42000001',
    smbiosUuid: uuid,
    smbiosSerial: ''
  }
  return {uuid, state: 'stopped', description: '', home: `/vms/${overrides.name}.pvm`, sharing, window: false, ...overrides}
}

function bytePipe(): {sink: IByteSink; stream: ReadableStream<Uint8Array>} {
  const controls: ReadableStreamDefaultController<Uint8Array>[] = []
  const state = {ended: false}
  const stream = new ReadableStream<Uint8Array>({start: controller => void controls.push(controller)})
  const sink: IByteSink = {
    write: bytes => controls.forEach(controller => controller.enqueue(bytes.slice())),
    end: () => {
      if (state.ended) return
      state.ended = true
      controls.forEach(controller => controller.close())
    }
  }
  return {sink, stream}
}

const closedStream = () => new ReadableStream<Uint8Array>({start: controller => controller.close()})
const ignoredSink: IByteSink = {write: () => undefined, end: () => undefined}

const lookup = <Value>(table: Readonly<Record<string, Value>>, key: string | undefined): Value | undefined =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined

export function memoryGuest(setup: {
  programs?: Readonly<Record<string, GuestProgram>>
  servers?: Readonly<Record<string, GuestServer>>
  share?: Map<string, Uint8Array>
}): IFakeGuest & {share: Map<string, Uint8Array>} {
  const share = setup.share ?? new Map<string, Uint8Array>()
  const run = (user: PrlUser, argv: readonly string[], stdin: Uint8Array | undefined): PrlExecResult => {
    const program = lookup(setup.programs ?? {}, argv[0])
    if (program === undefined) return {hostCode: 1, stdout: NOTHING, stderr: `'${argv[0] ?? ''}' is not recognized as an internal or external command\n`}
    const result = program({user, argv, stdin, share})
    return {hostCode: result.code, stdout: result.stdout ?? NOTHING, stderr: result.stderr ?? ''}
  }
  const serve = (argv: readonly string[]) => {
    const pipe = bytePipe()
    const server = lookup(setup.servers ?? {}, argv[0])
    if (server === undefined) return {toGuest: pipe.sink, fromGuest: closedStream(), exited: Promise.resolve(1)}
    const {output, exited} = server(pipe.stream)
    return {toGuest: pipe.sink, fromGuest: output, exited}
  }
  return {run, serve, share}
}

const refuse = (message: string) => new VmError(message, EXIT.unavailable)

const flaked = (): PrlExecResult => ({hostCode: 255, stdout: NOTHING, stderr: FLAKE_TEXT})

const notRunning = (uuid: string): PrlExecResult => ({hostCode: 255, stdout: NOTHING, stderr: `Failed to execute the command: the virtual machine ${uuid} is not running\n`})

function changed(vm: FakeVm, change: PrlChange, others: readonly FakeVm[]): FakeVm {
  const sharing = vm.sharing
  switch (change.kind) {
    case 'name':
      if (others.some(other => other.name === change.name)) throw refuse(`the name "${change.name}" is already in use`)
      return {...vm, name: change.name}
    case 'description':
      return {...vm, description: change.text}
    case 'mac-address':
      return {...vm, sharing: {...sharing, macAddress: change.mac}}
    case 'share-add':
      if (sharing.hostShares.some(share => share.name === change.name)) throw refuse(`the shared folder "${change.name}" already exists`)
      return {...vm, sharing: {...sharing, hostShares: [...sharing.hostShares, {name: change.name, path: change.path, writable: true}]}}
    case 'share-remove':
      if (!sharing.hostShares.some(share => share.name === change.name)) throw refuse(`the shared folder "${change.name}" does not exist`)
      return {...vm, sharing: {...sharing, hostShares: sharing.hostShares.filter(share => share.name !== change.name)}}
    case 'switch':
      switchFlag(change.switch, change.on)
      return {...vm, sharing: {...sharing, switches: {...sharing.switches, [change.switch]: change.on}}}
    case 'device':
      if (!sharing.devices.some(device => device.kind === change.device)) throw refuse(`the device "${change.device}" does not exist`)
      return {...vm, sharing: {...sharing, devices: sharing.devices.map(device => (device.kind === change.device ? {...device, connected: change.connected} : device))}}
  }
}

function stoppedState(state: PrlState, mode: PrlStopMode): PrlState {
  if (state === 'suspended') return mode === 'drop-state' ? 'stopped' : 'suspended'
  return 'stopped'
}

const toPrlVm = (vm: FakeVm): PrlVm => ({uuid: vm.uuid, name: vm.name, state: vm.state, description: vm.description, home: vm.home})

export function fakePrlctl(seed: readonly FakeVm[], options: FakePrlctlOptions = {}): IPrlctl & {vms(): readonly FakeVm[]} {
  const vms = new Map<string, FakeVm>()
  const bundles = new Map<string, FakeBundle>()
  const guest = options.guest ?? memoryGuest({})
  const counters = {exec: 0, registered: 0}

  for (const vm of seed) {
    if (vms.has(vm.uuid) || [...vms.values()].some(other => other.name === vm.name)) throw new Error(`the fake prlctl seed repeats ${vm.uuid} or ${vm.name}`)
    const copy = structuredClone({...vm, home: withoutTrailingSlash(vm.home)})
    vms.set(copy.uuid, copy)
    bundles.set(copy.home, copy)
  }
  for (const bundle of options.bundles ?? []) bundles.set(withoutTrailingSlash(bundle.home), structuredClone({...bundle, home: withoutTrailingSlash(bundle.home)}))

  const vmFor = (uuid: string): FakeVm => {
    const vm = vms.get(uuid)
    if (vm === undefined) throw refuse(`the virtual machine ${uuid} does not exist`)
    return vm
  }
  const others = (uuid: string) => [...vms.values()].filter(vm => vm.uuid !== uuid)

  const nextUuid = (): string => {
    counters.registered += 1
    const candidate = `00000000-0000-4000-9000-${counters.registered.toString(16).padStart(12, '0')}`
    return vms.has(candidate) ? nextUuid() : candidate
  }

  const register = (bundlePath: string): string => {
    const home = withoutTrailingSlash(bundlePath)
    if ([...vms.values()].some(vm => vm.home === home)) throw refuse(`the virtual machine at ${home} is already registered`)
    const bundle = bundles.get(home) ?? options.disk?.read(home)
    if (bundle === undefined) throw refuse(`no virtual machine bundle at ${home}`)
    if ([...vms.values()].some(vm => vm.name === bundle.name)) throw refuse(`the name "${bundle.name}" is already in use`)
    const uuid = nextUuid()
    vms.set(uuid, {...structuredClone(bundle), uuid, window: false})
    if (options.registerFault === 'after-registering') throw refuse(`prlctl register ${home} ran longer than its 60 s bound, so vm killed it`)
    return uuid
  }

  const set = (uuid: string, change: PrlChange) => {
    const vm = vmFor(uuid)
    if (vm.state === 'suspended') throw refuse(`Failed to apply settings: ${SUSPENDED_TEXT}`)
    vms.set(uuid, changed(vm, change, others(uuid)))
  }

  const moveState = (uuid: string, from: readonly PrlState[], to: PrlState, verb: string, window?: boolean) => {
    const vm = vmFor(uuid)
    if (!from.includes(vm.state)) throw refuse(`cannot ${verb} the virtual machine ${uuid}: it is ${vm.state}`)
    vms.set(uuid, {...vm, state: to, window: window ?? vm.window})
  }

  const runInGuest = (uuid: string, user: PrlUser, argv: readonly string[], stdin: Uint8Array | undefined): PrlExecResult => {
    boundedExecArgv(argv)
    counters.exec += 1
    const call = counters.exec
    if (vms.get(uuid)?.state !== 'running') return notRunning(uuid)
    const flake = options.execFlake?.(call)
    if (flake === 'before-guest') return flaked()
    const result = guest.run(user, argv, stdin)
    return flake === 'after-guest' ? flaked() : result
  }

  const execStream = (uuid: string, _user: 'system', argv: readonly string[], signal?: AbortSignal): PrlExecStream => {
    boundedExecArgv(argv)
    if (vms.get(uuid)?.state !== 'running') return {stdin: ignoredSink, stdout: closedStream(), exited: Promise.resolve(255)}
    const {toGuest, fromGuest, exited} = guest.serve(argv)
    if (signal === undefined) return {stdin: toGuest, stdout: fromGuest, exited}
    const aborted = new Promise<number>(resolve => {
      const stop = () => {
        toGuest.end()
        resolve(ABORTED_EXIT_CODE)
      }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, {once: true})
    })
    return {stdin: toGuest, stdout: fromGuest, exited: Promise.race([exited, aborted])}
  }

  return {
    list: () => [...vms.values()].map(toPrlVm),
    sharing: uuid => structuredClone(vmFor(uuid).sharing),
    register,
    set,
    // A suspended VM refuses `set --startup-view`, so a resume comes back in the view it was suspended in.
    resume: uuid => moveState(uuid, ['suspended', 'paused'], 'running', 'resume'),
    start: (uuid, window) => moveState(uuid, ['stopped'], 'running', 'start', window),
    suspend: uuid => moveState(uuid, ['running'], 'suspended', 'suspend'),
    stop: (uuid, mode) => {
      const vm = vmFor(uuid)
      vms.set(uuid, {...vm, state: stoppedState(vm.state, mode)})
    },
    // Not measured: real prlctl delete of a running or suspended VM. The fake refuses it, so callers stop first.
    unregisterAndDelete: uuid => {
      const vm = vmFor(uuid)
      if (vm.state !== 'stopped') throw refuse(`cannot delete the virtual machine ${uuid}: it is ${vm.state}`)
      vms.delete(uuid)
      bundles.delete(vm.home)
      options.disk?.remove(vm.home)
    },
    exec: async (uuid, user, argv, stdin) => runInGuest(uuid, user, argv, stdin),
    execSync: (uuid, user, argv, stdin) => runInGuest(uuid, user, argv, stdin),
    execStream,
    capture: uuid => void vmFor(uuid),
    wakeDisplay: uuid => void vmFor(uuid),
    vms: () => structuredClone([...vms.values()])
  }
}
