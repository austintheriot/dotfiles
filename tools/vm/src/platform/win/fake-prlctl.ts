import {appendFileSync, existsSync, readFileSync, renameSync, utimesSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorCode, VmError} from '../../errors'
import type {GuestOs} from '../../host-guests-core'
import {
  HEARTBEAT_MS,
  SCRIPT_POSTLUDE,
  scriptPrelude,
  elevatedMayRegister,
  exitRecordFrom,
  heartbeatAfterFailure,
  launcherExitCode,
  parseLauncherArgv,
  parseLauncherRecord,
  renderExitRecord,
  renderLauncherRecord,
  runFiles,
  stopDecision,
  taskFinished,
  type RunFiles,
  type RunId
} from './exec-core'
import {
  ABORTED_EXIT_CODE,
  boundedExecArgv,
  stderrTail,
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

export type FakeVm = {
  uuid: string
  name: string
  state: PrlState
  description: string
  home: string
  os: GuestOs
  sharing: PrlSharing
  window: boolean
  settings?: Readonly<Record<string, boolean>>
}
// A bundle on disk that is not registered yet, such as a `cp -c -R` copy of a base. It keeps the source's SMBIOS UUID and MAC.
export type FakeBundle = Omit<FakeVm, 'uuid' | 'window'>

export interface IFakeGuest {
  run(user: PrlUser, argv: readonly string[], stdin: Uint8Array | undefined): PrlExecResult
  serve(argv: readonly string[]): {toGuest: IByteSink; fromGuest: ReadableStream<Uint8Array>; stderr: Promise<string>; exited: Promise<number>}
}

export type GuestCall = {user: PrlUser; argv: readonly string[]; stdin: Uint8Array | undefined; share: Map<string, Uint8Array>}
export type GuestProgram = (call: GuestCall) => {code: number; stdout?: Uint8Array; stderr?: string}
export type GuestServer = (input: ReadableStream<Uint8Array>, argv: readonly string[]) => {output: ReadableStream<Uint8Array>; exited: Promise<number>; stderr?: Promise<string>}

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
  // The real prlctl left the gamepads switch on after the first change of a full isolate pass (Task 11). The fake ignores
  // the first set of each named switch, so a caller must read back and set it again.
  ignoreFirstSwitchSet?: readonly string[]
  // Task 16 saw --device-disconnect exit nonzero on a device already disconnected. --device-set exited 0 on a repeat in 20b,
  // but this option keeps the worst case, so a caller must still read the state before it changes a device.
  refuseUnchangedDevice?: boolean
  // The real prlctl refused a host share whose folder does not exist (20b, 2026-10-27). Opt-in, because tests share made-up paths.
  refuseMissingSharePath?: boolean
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
      {kind: 'net0', connected: true, type: 'shared'},
      {kind: 'sound0', connected: true}
    ],
    macAddress: '001C42000001',
    smbiosUuid: uuid,
    smbiosSerial: ''
  }
  return {uuid, state: 'stopped', description: '', home: `/vms/${overrides.name}.pvm`, os: 'windows', sharing, window: false, ...overrides}
}

// A real pipe hands a large write to the reader in pieces, so the fake does too, in both directions.
const PIPE_CHUNK_BYTES = 16 * 1024

const pieces = (bytes: Uint8Array): Uint8Array[] =>
  Array.from({length: Math.ceil(bytes.length / PIPE_CHUNK_BYTES)}, (_, index) => bytes.slice(index * PIPE_CHUNK_BYTES, (index + 1) * PIPE_CHUNK_BYTES))

const inPieces = (stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> =>
  stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({transform: (chunk, controller) => pieces(chunk).forEach(piece => controller.enqueue(piece))}))

function bytePipe(): {sink: IByteSink; stream: ReadableStream<Uint8Array>} {
  const controls: ReadableStreamDefaultController<Uint8Array>[] = []
  const state = {ended: false}
  const stream = new ReadableStream<Uint8Array>({start: controller => void controls.push(controller)})
  const sink: IByteSink = {
    write: bytes => controls.forEach(controller => pieces(bytes).forEach(piece => controller.enqueue(piece))),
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
    if (server === undefined) return {toGuest: pipe.sink, fromGuest: closedStream(), stderr: Promise.resolve(`'${argv[0] ?? ''}' is not recognized\n`), exited: Promise.resolve(1)}
    const {output, exited, stderr} = server(pipe.stream, argv)
    return {toGuest: pipe.sink, fromGuest: inPieces(output), stderr: stderr ?? Promise.resolve(''), exited}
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
      // The read-back derives <kind>/input from the sound device's own state, so the host input follows the device.
      return {...vm, sharing: {...sharing, devices: sharing.devices.map(device => (device.kind === change.device || device.kind === `${change.device}/input` ? {...device, connected: change.connected} : device))}}
    case 'setting':
      return {...vm, settings: {...vm.settings, [change.setting]: change.on}}
  }
}

function stoppedState(state: PrlState, mode: PrlStopMode): PrlState {
  if (state === 'suspended') return mode === 'drop-state' ? 'stopped' : 'suspended'
  return 'stopped'
}

const toPrlVm = (vm: FakeVm): PrlVm => ({uuid: vm.uuid, name: vm.name, state: vm.state, description: vm.description, home: vm.home, os: vm.os})

export function fakePrlctl(seed: readonly FakeVm[], options: FakePrlctlOptions = {}): IPrlctl & {vms(): readonly FakeVm[]} {
  const vms = new Map<string, FakeVm>()
  const bundles = new Map<string, FakeBundle>()
  const guest = options.guest ?? memoryGuest({})
  const counters = {exec: 0, registered: 0}
  const stickySwitches = new Set(options.ignoreFirstSwitchSet ?? [])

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
    if (change.kind === 'switch' && stickySwitches.delete(change.switch)) return
    if (change.kind === 'device' && options.refuseUnchangedDevice === true && vm.sharing.devices.some(device => device.kind === change.device && device.connected === change.connected))
      throw refuse(`Failed to ${change.connected ? 'connect' : 'disconnect'} the device "${change.device}": it is already ${change.connected ? 'connected' : 'disconnected'}`)
    if (change.kind === 'share-add' && options.refuseMissingSharePath === true && !existsSync(change.path)) throw refuse(`Unable to use '${change.path}' because it does not exist.`)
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
    if (vms.get(uuid)?.state !== 'running') return {stdin: ignoredSink, stdout: closedStream(), stderr: Promise.resolve(notRunning(uuid).stderr), exited: Promise.resolve(255)}
    const served = guest.serve(argv)
    const {toGuest, fromGuest, exited} = served
    const stderr = served.stderr.then(stderrTail)
    if (signal === undefined) return {stdin: toGuest, stdout: fromGuest, stderr, exited}
    const aborted = new Promise<number>(resolve => {
      const stop = () => {
        toGuest.end()
        resolve(ABORTED_EXIT_CODE)
      }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, {once: true})
    })
    return {stdin: toGuest, stdout: fromGuest, stderr, exited: Promise.race([exited, aborted])}
  }

  return {
    list: () => [...vms.values()].map(toPrlVm),
    sharing: uuid => structuredClone(vmFor(uuid).sharing),
    register,
    set,
    // A suspended VM refuses `set --startup-view`, so a headless resume comes back in the view it was suspended in. A
    // resume with a window shows it, as the real resume does after the resume.
    resume: (uuid, window) => moveState(uuid, ['suspended', 'paused'], 'running', 'resume', window ? true : undefined),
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

export type FakeTime = {
  clock(): number
  sleep(ms: number): Promise<void>
  sleepSync(ms: number): void
  at(time: number, action: () => void): void
  // The guest stops, as in a VM suspend: the host clock runs on, and no guest event runs until resumeGuest.
  suspendGuest(): void
  resumeGuest(): void
  // The host and the guest both stop for ms, as in a Mac sleep: the clock moves on, and every guest event moves with it.
  jump(ms: number): void
}

// Each sleep moves the clock forward and runs the guest events that fall due, in time order.
export function fakeTime(start: number): FakeTime {
  const state: {now: number; order: number; suspendedAt: number | undefined} = {now: start, order: 0, suspendedAt: undefined}
  const events: {time: number; order: number; action: () => void}[] = []
  const suspendGuest = () => {
    state.suspendedAt = state.suspendedAt ?? state.now
  }
  const resumeGuest = () => {
    if (state.suspendedAt === undefined) return
    const shift = state.now - state.suspendedAt
    for (const event of events) event.time += shift
    state.suspendedAt = undefined
  }
  const advance = (ms: number) => {
    const target = state.now + ms
    for (;;) {
      if (state.suspendedAt !== undefined) break
      events.sort((left, right) => left.time - right.time || left.order - right.order)
      const next = events[0]
      if (next === undefined || next.time > target) break
      events.shift()
      state.now = Math.max(state.now, next.time)
      next.action()
    }
    state.now = target
  }
  return {
    clock: () => state.now,
    sleep: async ms => {
      advance(ms)
      await new Promise(resolve => setImmediate(resolve))
    },
    sleepSync: advance,
    at: (time, action) => {
      state.order += 1
      events.push({time, order: state.order, action})
    },
    suspendGuest,
    resumeGuest,
    jump: ms => {
      const wasSuspended = state.suspendedAt !== undefined
      suspendGuest()
      state.now += ms
      if (!wasSuspended) resumeGuest()
    }
  }
}

// postlude: the script reached the postlude, which writes the code file. explicit-exit: user text ran `exit N` or the process
// crashed, so only the process exit code carries the full value.
export type FakeCommandEnding = 'postlude' | 'explicit-exit'
export type FakeCommand = {code: number; stdout?: string | Uint8Array; stderr?: string; ending?: FakeCommandEnding; durationMs?: number; lateStdout?: string}
export type FakeCommandCall = {body: string; stdin: Uint8Array | undefined; elevated: boolean}
export type FakeShare = {hostDir: string; guestUnc: string}
export type LauncherModel = {program: GuestProgram; liveRuns(): string[]; tasks(): string[]; launcherStarts(): number; killLaunchers(): void}

// The fake guest appends each command body it starts to this file in the share root, so a test counts real runs.
export const FAKE_EFFECTS_FILE = 'effects.log'
const DEFAULT_START_DELAY_MS = 400
const DEFAULT_DURATION_MS = 1000
const LATE_OUTPUT_DELAY_MS = 30

const startsWithBytes = (bytes: Uint8Array, prefix: Uint8Array) => bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte)

const parseScript = (script: Uint8Array): {cwd: 'checkout' | 'home'; body: string} => {
  const cwd = startsWithBytes(script, scriptPrelude('checkout')) ? 'checkout' : 'home'
  const start = scriptPrelude(cwd).length
  const end = script.length - SCRIPT_POSTLUDE.length
  return {cwd, body: new TextDecoder().decode(script.subarray(start, Math.max(start, end)))}
}

const NO_WORKTREE: FakeCommand = {code: EXIT.noInput, stderr: "vm: the guest worktree is missing: Cannot find path 'C:\\Users\\qa\\wt' because it does not exist.\n", durationMs: 50}

const bytesOf = (output: string | Uint8Array | undefined): Uint8Array => (typeof output === 'string' ? new TextEncoder().encode(output) : (output ?? NOTHING))

// A model of guest/win/vm-launcher.ts on the share folder. Every guest write stamps the fake clock as the modification time,
// as the real share stamps the host clock on a guest write.
export function launcherModel(setup: {time: FakeTime; shares: readonly FakeShare[]; commands: (call: FakeCommandCall) => FakeCommand; startDelayMs?: number; worktree?: boolean}): LauncherModel {
  const live = new Map<string, {cancelled: boolean}>()
  const tasks = new Set<RunId>()
  const processes = new Map<number, {creationTime: string; runId: string}>()
  const counters = {starts: 0, pid: 1000}
  const end = (runId: string) => {
    const run = live.get(runId)
    if (run !== undefined) run.cancelled = true
    live.delete(runId)
    for (const [pid, process] of processes) if (process.runId === runId) processes.delete(pid)
  }
  const startDelayMs = setup.startDelayMs ?? DEFAULT_START_DELAY_MS

  const stamp = (path: string) => {
    const seconds = setup.time.clock() / 1000
    utimesSync(path, seconds, seconds)
  }
  const replace = (path: string, bytes: Uint8Array | string) => {
    writeFileSync(path, bytes)
    stamp(path)
  }
  const append = (path: string, bytes: Uint8Array) => {
    appendFileSync(path, bytes)
    stamp(path)
  }
  const sizeOf = (path: string) => (existsSync(path) ? readFileSync(path).length : 0)

  const finish = (files: RunFiles, command: FakeCommand, late: Uint8Array) => {
    if (command.ending !== 'explicit-exit') replace(files.code, `${command.code}`)
    const exit = launcherExitCode({processCode: command.code, codeFile: existsSync(files.code) ? readFileSync(files.code, 'utf8') : undefined, spawnCode: command.code & 0xff})
    replace(`${files.exit}.tmp`, renderExitRecord(exitRecordFrom(exit, {stdoutBytes: sizeOf(files.stdout) + late.length, stderrBytes: sizeOf(files.stderr)})))
    renameSync(`${files.exit}.tmp`, files.exit)
    stamp(files.exit)
  }

  const heartbeat = (files: RunFiles, runId: string, run: {cancelled: boolean}, count: number) => {
    if (run.cancelled || existsSync(files.exit)) return
    try {
      replace(files.status, `started ${count}\n`)
    } catch (error) {
      if (heartbeatAfterFailure({errorCode: errorCode(error), runFolderExists: existsSync(files.dir)}) === 'exit') {
        end(runId)
        return
      }
    }
    setup.time.at(setup.time.clock() + HEARTBEAT_MS, () => heartbeat(files, runId, run, count + 1))
  }

  const start = (share: FakeShare, files: RunFiles, runId: string, elevated: boolean) => {
    if (!existsSync(files.dir) || existsSync(files.status)) return
    replace(files.status, 'started 0\n')
    counters.pid += 4
    const record = {pid: counters.pid, creationTime: `${setup.time.clock()}`}
    processes.set(record.pid, {creationTime: record.creationTime, runId})
    replace(`${files.launcher}.tmp`, renderLauncherRecord(record))
    renameSync(`${files.launcher}.tmp`, files.launcher)
    const run = {cancelled: false}
    live.set(runId, run)
    const stdin = existsSync(files.stdin) ? new Uint8Array(readFileSync(files.stdin)) : undefined
    const {cwd, body} = parseScript(new Uint8Array(readFileSync(files.script)))
    const runs = cwd === 'home' || setup.worktree !== false
    if (runs) appendFileSync(join(share.hostDir, FAKE_EFFECTS_FILE), `${body}\n`)
    const command = runs ? setup.commands({body, stdin, elevated}) : NO_WORKTREE
    append(files.stdout, bytesOf(command.stdout))
    append(files.stderr, bytesOf(command.stderr))
    setup.time.at(setup.time.clock() + HEARTBEAT_MS, () => heartbeat(files, runId, run, 1))
    const late = bytesOf(command.lateStdout)
    const endAt = setup.time.clock() + (command.durationMs ?? DEFAULT_DURATION_MS)
    setup.time.at(endAt, () => {
      if (run.cancelled) return
      if (!existsSync(files.dir)) {
        end(runId)
        return
      }
      finish(files, command, late)
      end(runId)
      if (late.length > 0) setup.time.at(endAt + LATE_OUTPUT_DELAY_MS, () => existsSync(files.dir) && append(files.stdout, late))
    })
  }

  const program: GuestProgram = ({argv}) => {
    const parsed = parseLauncherArgv(argv.slice(1))
    if (!parsed.ok) return {code: EXIT.usage}
    const share = setup.shares.find(candidate => candidate.guestUnc === parsed.shareRoot)
    if (share === undefined) return {code: EXIT.noInput}
    const files = runFiles(share.hostDir, parsed.runId)
    switch (parsed.mode) {
      case 'stop': {
        const record = parseLauncherRecord(existsSync(files.launcher) ? readFileSync(files.launcher, 'utf8') : undefined)
        const running = record === undefined ? undefined : processes.get(record.pid)
        const decision = stopDecision(record, running)
        if (decision.kind === 'terminate') {
          const target = processes.get(decision.pid)
          if (target !== undefined) end(target.runId)
        }
        tasks.delete(parsed.runId)
        return {code: 0}
      }
      case 'elevated':
        if (!elevatedMayRegister({dirExists: existsSync(files.dir), statusExists: existsSync(files.status)})) return {code: 0}
        for (const task of tasks) {
          const taskFiles = runFiles(share.hostDir, task)
          if (taskFinished({exitExists: existsSync(taskFiles.exit), dirExists: existsSync(taskFiles.dir)})) tasks.delete(task)
        }
        tasks.add(parsed.runId)
        counters.starts += 1
        setup.time.at(setup.time.clock() + startDelayMs, () => start(share, files, parsed.runId, true))
        return {code: 0}
      case 'standard':
        counters.starts += 1
        setup.time.at(setup.time.clock() + startDelayMs, () => start(share, files, parsed.runId, false))
        return {code: 0}
    }
  }

  return {
    program,
    liveRuns: () => [...live.keys()],
    tasks: () => [...tasks],
    launcherStarts: () => counters.starts,
    killLaunchers: () => [...live.keys()].forEach(end)
  }
}
