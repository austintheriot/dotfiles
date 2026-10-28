import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import type {WinCapacity} from '../admission'
import {recordMarker} from '../image/host-state'
import type {Marker} from '../image/steps'
import {createMemorySlots} from './memory-leases'
import {createFakeSignals} from './signal-host'
import {memoryBundleStore} from '../platform/win/bundles'
import {DESKTOP_USER_QUERY} from '../platform/win/desktop-user'
import {LAUNCHER_PATH} from '../platform/win/exec'
import {fakePrlctl, fakeTime, fakeVm, launcherModel, memoryGuest, type FakeCommand, type FakeCommandCall, type FakeVm, type GuestCall} from '../platform/win/fake-prlctl'
import type {WinPlatformDeps} from '../platform/win/index'
import {AGENT_SCRIPT, CLOCK_SCRIPT, STEP_CLOCK_SCRIPT} from '../platform/win/probe'
import {fileShareFiles, type Share} from '../platform/win/share'
import type {CachedTools, IGuestToolCache} from '../platform/win/tool-cache'

export type FakeWinOptions = {
  root: string
  vms: readonly FakeVm[]
  commands?: (call: FakeCommandCall) => FakeCommand
  capacity?: WinCapacity
  tools?: CachedTools | undefined
}

const NO_TOOLS: CachedTools = {stamp: 'stamp-none', tools: {'vm-launcher': {path: '', sha256: ''}, 'vm-relay': {path: '', sha256: ''}, 'vm-session': {path: '', sha256: ''}, 'vm-recorder': {path: '', sha256: ''}}}

// A win platform over the fake prlctl: the launcher model runs guest scripts, PowerShell answers the probe, and every path is under root.
export function fakeWinDeps(options: FakeWinOptions) {
  const xferRoot = join(options.root, 'xfer')
  const stateFile = join(options.root, 'image-state.json')
  const shareFor = (vm: string): Share => ({hostDir: join(xferRoot, vm), guestUnc: `\\\\Mac\\vm-xfer\\${vm}`})
  options.vms.forEach(vm => mkdirSync(shareFor(vm.name).hostDir, {recursive: true}))
  const time = fakeTime(Date.parse('2026-10-24T12:00:00Z'))
  const calls: FakeCommandCall[] = []
  const model = launcherModel({
    time,
    shares: options.vms.map(vm => shareFor(vm.name)),
    commands: call => {
      calls.push(call)
      return options.commands?.(call) ?? {code: 0}
    }
  })
  const guestClock = {offsetMs: 0}
  const powershell = (call: GuestCall) => {
    const script = call.argv.at(-1)
    if (script === AGENT_SCRIPT) return {code: 0}
    if (script === CLOCK_SCRIPT) return {code: 0, stdout: new TextEncoder().encode(String(time.clock() + guestClock.offsetMs))}
    if (script === STEP_CLOCK_SCRIPT) return {code: 0}
    if (script === DESKTOP_USER_QUERY) return {code: 0, stdout: new TextEncoder().encode('PC\\qa\r\n')}
    return {code: 1, stderr: 'the fake PowerShell has no model for this script'}
  }
  const prlctl = fakePrlctl(options.vms, {guest: memoryGuest({programs: {[LAUNCHER_PATH]: model.program, 'powershell.exe': powershell}})})
  const bundles = memoryBundleStore()
  const slots = createMemorySlots([])
  const signals = createFakeSignals()
  const lines = {out: [] as string[], err: [] as string[]}
  const toolState: {cached: CachedTools | undefined} = {cached: 'tools' in options ? options.tools : NO_TOOLS}
  const tools: IGuestToolCache = {
    current: () => toolState.cached,
    ensure: () => {
      if (toolState.cached === undefined) throw new Error('the fake tool cache has no build')
      return toolState.cached
    }
  }
  const deps: WinPlatformDeps = {
    prlctl,
    bundles,
    cloneDir: join(options.root, 'Parallels'),
    files: fileShareFiles(xferRoot),
    shareFor,
    detachedLogDir: vm => join(options.root, 'logs', `${vm}-detached`),
    xferRoot,
    makeFolder: (path: string) => void mkdirSync(path, {recursive: true}),
    capacity: () => options.capacity ?? {kind: 'unlicensed'},
    clock: time.clock,
    now: () => new Date(time.clock()),
    sleep: time.sleep,
    sleepSync: time.sleepSync,
    randomBytes: count => new Uint8Array(count).fill(7),
    out: line => void lines.out.push(line),
    err: line => void lines.err.push(line),
    openExecIo: async () => ({stdin: undefined, stdout: () => undefined, stderr: () => undefined, signal: new AbortController().signal, close: () => undefined}),
    hostStdio: {input: () => new ReadableStream({start: controller => controller.close()}), output: () => new WritableStream()},
    runCdpForward: () => ({kind: 'exited', code: 70, stderr: 'the fake has no CDP forward'}),
    tools,
    download: async () => '',
    stateFile,
    slots: slots.store,
    lockBase: () => async body => body(),
    tryLockBase: () => () => undefined,
    signals: signals.host,
    imageOwner: () => ({pid: 4242, started: 'Sat Oct 24 08:00:00 2026'}),
    isTerminal: () => false,
    waitForEnter: async () => undefined,
    readSecrets: names => names.map(() => ''),
    parallels: () => ({version: '26.1.1', edition: 'pro'})
  }
  return {
    deps,
    prlctl,
    calls,
    lines,
    time,
    guestClock,
    shareFor,
    setTools: (cached: CachedTools | undefined) => void (toolState.cached = cached),
    mark: (base: string, step: string, marker: Marker) => recordMarker(base, step, marker, stateFile)
  }
}

export const runningClone = (pr: number): FakeVm => fakeVm({name: `pr-qa-${pr}-win`, state: 'running'})
