import {randomBytes} from 'node:crypto'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {slotCount, type WinCapacity} from '../../admission'
import {flockOn, tryFlockOn, type AdmissionLock} from '../../admission-lock'
import {EXIT, runLogRootFor} from '../../config'
import {errorText, VmError} from '../../errors'
import {HOME, IMAGE_STATE_FILE, LEASE_DIR} from '../../host-home'
import {waitForEnter} from '../../host-prompt'
import {readSecrets} from '../../host-secrets'
import {readBaseImageState} from '../../image/host-state'
import type {Owner} from '../../lease'
import {hostCpuNote, processTable} from '../../process-table'
import {baseName, parseVmName} from '../../naming'
import {output} from '../../proc'
import {PROCESS_SIGNALS, type ISignalHost} from '../../signals'
import {FILE_SLOTS, type ISlotStore} from '../../slots'
import type {PlatformFacts} from '../../vm-types'
import type {Unavailable} from '../registry'
import type {ExecIo, IImageBuilder, IWinPlatform, WinExecRequest} from '../types'
import {fileBundleStore, WIN_CLONE_DIR, type IBundleStore} from './bundles'
import {spawnCdpForwardSync, type ForwardOutcome} from './cdp-forward'
import {PROCESS_STDIO, type HostStdio} from './chrome'
import {LOOPBACK_DRIVER, PROVISION_PINS, type Pin, type ProvisionPins} from './constants'
import {keepDetachedLogs} from './detached-logs'
import {winDoctorFacts} from './doctor'
import {runToExit, winExec, type RunDeps} from './exec'
import {SHARE_DETACHED_DIR} from './exec-core'
import {PROCESS_EXEC_IO} from './exec-io'
import {createWinGuest} from './guest'
import {compileWinTool, guestToolSourceKey, WIN_TOOL_NAMES} from './guest-tools'
import {ACTIVATION_SCRIPT, daysSinceLastStep, imageVersionsText, parseActivation, parseParallelsEdition, parseParallelsVersion, type ParallelsEdition} from './host-facts'
import {winHypervisor} from './hypervisor'
import {winImage} from './image'
import type {GuestTool} from './prepare'
import {realPrlctl, vmNamed, type IPrlctl, type PrlVm} from './prlctl'
import {guestProbe} from './probe'
import {createProvisionHost, downloadTo} from './provision-host'
import {winRecorder} from './recorder'
import {fileShareFiles, shareFor, XFER_ROOT, type IShareFiles, type Share} from './share'
import {runToExitGuest} from './step-guest'
import {WIN_STEPS} from './steps'
import {guestToolCache, type CachedTools, type IGuestToolCache} from './tool-cache'

export type WinPlatformDeps = {
  prlctl: IPrlctl
  bundles: IBundleStore
  cloneDir: string
  files: IShareFiles
  shareFor: (vm: string) => Share
  // Where vm down keeps the logs of vm exec --detach, beside the run log.
  detachedLogDir: (vm: string) => string
  xferRoot: string
  makeFolder: (path: string) => void
  capacity: () => WinCapacity
  clock: () => number
  now: () => Date
  sleep: (ms: number) => Promise<void>
  sleepSync: (ms: number) => void
  randomBytes: (count: number) => Uint8Array
  out: (line: string) => void
  err: (line: string) => void
  openExecIo: (stdinPiped: boolean) => Promise<ExecIo>
  hostStdio: HostStdio
  runCdpForward: (args: readonly string[], stdin: Uint8Array) => ForwardOutcome
  tools: IGuestToolCache
  download: (url: string, path: string) => Promise<string>
  stateFile: string
  slots: ISlotStore
  lockBase: (base: string) => AdmissionLock
  tryLockBase: (base: string) => (() => void) | undefined
  signals: ISignalHost
  imageOwner: () => Owner
  isTerminal: () => boolean
  waitForEnter: (prompt: string) => Promise<void>
  readSecrets: (names: readonly string[]) => string[]
  parallels: () => {version: string; edition: ParallelsEdition}
  pins?: ProvisionPins
  loopbackDriver?: Pin
}

const BASE_NAME = /^pr-qa-base-win-[1-9]\d*$/
const ACTIVATION_TIMEOUT_MS = 30_000
const NOT_INSTALLED = 'Parallels Desktop Pro is not installed'

const isWinClone = (vm: string): boolean => {
  const parsed = parseVmName(vm)
  return parsed?.kind === 'current' && parsed.id.platform === 'win'
}
const isWinCloneOrBase = (vm: string): boolean => isWinClone(vm) || BASE_NAME.test(vm)

// The one place a VM name becomes the UUID that prlctl exec runs in, so no caller can reach a VM that vm does not own.
function uuidResolver(prlctl: IPrlctl, allowed: (vm: string) => boolean, allowedText: string): (vm: string) => string {
  return vm => {
    if (!allowed(vm)) throw new VmError(`vm runs guest commands only in ${allowedText}, and ${JSON.stringify(vm)} is not one`, EXIT.software)
    const match = vmNamed(prlctl.list(), vm)
    if (match === undefined) throw new VmError(`${vm} is not registered with Parallels`, EXIT.unavailable)
    return match.uuid
  }
}

const guestToolsOf = (cached: CachedTools): GuestTool[] => WIN_TOOL_NAMES.map(name => ({name, ...cached.tools[name]}))

export function createWinPlatform(deps: WinPlatformDeps): IWinPlatform {
  const {prlctl} = deps
  const runDeps: RunDeps & {sleepSync: (ms: number) => void; sleep: (ms: number) => Promise<void>} = {
    prlctl,
    files: deps.files,
    clock: deps.clock,
    randomBytes: deps.randomBytes,
    sleepSync: deps.sleepSync,
    sleep: deps.sleep
  }
  const cloneUuid = uuidResolver(prlctl, isWinClone, 'pr-qa-<pr>-win clones')
  const imageUuid = uuidResolver(prlctl, isWinCloneOrBase, 'pr-qa-<pr>-win clones and pr-qa-base-win-<slot> bases')
  const guestDeps = {
    ...runDeps,
    openExecIo: deps.openExecIo,
    tools: () => guestToolsOf(deps.tools.ensure()),
    shareFor: deps.shareFor,
    warn: deps.err,
    hostStdio: deps.hostStdio,
    runCdpForward: deps.runCdpForward
  }
  const guest = createWinGuest({...guestDeps, uuidOf: cloneUuid})
  const imageGuest = createWinGuest({...guestDeps, uuidOf: imageUuid})
  const imageState = (base: string) => readBaseImageState(base, deps.stateFile)

  // Activation is only a note, so a slow or lost query answers "unknown" and never fails the vm up that asked.
  const activationIn = (uuid: string, share: Share): boolean | undefined => {
    try {
      const result = runToExit(runDeps, uuid, {share, body: {kind: 'text', text: ACTIVATION_SCRIPT}, cwd: 'home', token: 'standard', stdin: undefined, timeoutMs: ACTIVATION_TIMEOUT_MS})
      return result.code === 0 ? parseActivation(new TextDecoder().decode(result.stdout)) : undefined
    } catch (error) {
      if (error instanceof VmError) return undefined
      throw error
    }
  }

  const toolsFact = (): {built: boolean; stale: boolean} => {
    const cached = deps.tools.current()
    if (cached === undefined) return {built: false, stale: false}
    const bases = Array.from({length: slotCount(deps.capacity())}, (_, index) => baseName('win', index + 1))
    const stamps = bases.flatMap(base => imageState(base).steps.provision?.inputs['guestTools'] ?? [])
    return {built: true, stale: stamps.some(stamp => stamp !== cached.stamp)}
  }

  // Built per call, so a vm command that never runs an image step never reads the process table for the slot owner.
  const image = (): IImageBuilder =>
    winImage({
      prlctl,
      bundles: deps.bundles,
      slots: deps.slots,
      lockBase: deps.lockBase,
      owner: deps.imageOwner(),
      signals: deps.signals,
      stateFile: deps.stateFile,
      probe: uuid => guestProbe(prlctl, deps.clock, uuid),
      guest: (uuid, share) => runToExitGuest(runDeps, uuid, share),
      checkout: imageGuest,
      provisionHost: createProvisionHost(deps.tools, deps.download),
      share: deps.shareFor,
      xferRoot: deps.xferRoot,
      makeFolder: deps.makeFolder,
      clock: deps.clock,
      sleep: deps.sleep,
      cpuNote: hostCpuNote,
      isTerminal: deps.isTerminal,
      waitForEnter: deps.waitForEnter,
      log: deps.out,
      now: deps.now,
      pins: deps.pins ?? PROVISION_PINS,
      loopbackDriver: deps.loopbackDriver,
      readSecrets: deps.readSecrets
    })

  return {
    name: 'win',
    capacity: {kind: 'slots'},
    hypervisor: winHypervisor({
      prlctl,
      bundles: deps.bundles,
      cloneDir: deps.cloneDir,
      shareDir: vm => deps.shareFor(vm).hostDir,
      keepLogs: vm => keepLogsOf(deps, vm),
      probe: uuid => guestProbe(prlctl, deps.clock, uuid),
      clock: deps.clock,
      sleep: deps.sleep,
      cpuNote: hostCpuNote
    }),
    guest,
    recorder: winRecorder({...runDeps, uuidOf: cloneUuid, shareFor: deps.shareFor, stdout: deps.out, stderr: deps.err, warn: deps.err}),
    image: {
      steps: WIN_STEPS,
      session: (base, request, use) => image().session(base, request, use),
      runStep: (base, step, request) => image().runStep(base, step, request)
    },
    doctorFacts: (): PlatformFacts =>
      winDoctorFacts({
        prlctl,
        capacity: deps.capacity(),
        parallels: deps.parallels,
        tools: toolsFact,
        activation: (vm: PrlVm) => activationIn(vm.uuid, deps.shareFor(vm.name)),
        tryLockBase: deps.tryLockBase,
        suspendedDays: (vm: PrlVm) => daysSinceLastStep(imageState(vm.name), deps.now()),
        imageState,
        loopbackPinned: deps.loopbackDriver !== undefined
      }),
    execWin: async (vm: string, request: WinExecRequest) => winExec(runDeps, cloneUuid(vm), {share: deps.shareFor(vm), cwd: 'checkout', ...request}),
    activation: vm => activationIn(cloneUuid(vm), deps.shareFor(vm)),
    imageVersions: base => imageVersionsText(imageState(base))
  }
}

function currentProcessOwner(): Owner {
  const entry = processTable().find(row => row.pid === process.pid)
  if (entry === undefined) throw new VmError(`vm could not find its own pid ${process.pid} in the process table, so an image step cannot own its slot`, EXIT.unavailable)
  return {pid: entry.pid, started: entry.started}
}

const parallelsFacts = () => ({version: parseParallelsVersion(output(['prlctl', '--version'])), edition: parseParallelsEdition(output(['prlsrvctl', 'info', '--license', '--json']))})

function keepLogsOf(deps: WinPlatformDeps, vm: string) {
  const keepDir = deps.detachedLogDir(vm)
  try {
    const {kept, skipped} = keepDetachedLogs(join(deps.shareFor(vm).hostDir, SHARE_DETACHED_DIR), keepDir)
    if (kept.length > 0) deps.err(`kept ${kept.length} detached log${kept.length === 1 ? '' : 's'} in ${keepDir}`)
    if (skipped.length > 0) deps.err(`vm did not keep these files from the share, and vm down deletes them: ${skipped.join(', ')}`)
  } catch (error) {
    deps.err(`vm could not keep the detached logs of ${vm} in ${keepDir}: ${errorText(error)}`)
  }
}

const baseLockPath = (base: string) => join(LEASE_DIR, `image-${base}.lock`)

export const productionWinDeps = (capacity: () => WinCapacity): WinPlatformDeps => ({
  prlctl: realPrlctl,
  bundles: fileBundleStore,
  cloneDir: WIN_CLONE_DIR,
  files: fileShareFiles(XFER_ROOT),
  shareFor,
  detachedLogDir: vm => join(runLogRootFor(HOME), `${vm}-detached`),
  xferRoot: XFER_ROOT,
  makeFolder: path => void mkdirSync(path, {recursive: true}),
  capacity,
  clock: Date.now,
  now: () => new Date(),
  sleep: ms => Bun.sleep(ms),
  sleepSync: ms => Bun.sleepSync(ms),
  randomBytes: count => new Uint8Array(randomBytes(count)),
  out: line => console.log(line),
  err: line => console.error(line),
  openExecIo: PROCESS_EXEC_IO,
  hostStdio: PROCESS_STDIO,
  runCdpForward: spawnCdpForwardSync,
  tools: guestToolCache({dir: join(HOME, '.cache', 'vm', 'win-tools'), sourceKey: guestToolSourceKey, compile: compileWinTool}),
  download: downloadTo,
  stateFile: IMAGE_STATE_FILE,
  slots: FILE_SLOTS,
  lockBase: base => flockOn(baseLockPath(base)),
  tryLockBase: base => tryFlockOn(baseLockPath(base)),
  signals: PROCESS_SIGNALS,
  imageOwner: currentProcessOwner,
  isTerminal: () => process.stdin.isTTY === true,
  waitForEnter,
  readSecrets,
  parallels: parallelsFacts,
  pins: PROVISION_PINS,
  ...(LOOPBACK_DRIVER === undefined ? {} : {loopbackDriver: LOOPBACK_DRIVER})
})

export type InstalledWinOptions = {installed: () => boolean; build: (capacity: () => WinCapacity) => IWinPlatform}

const PRODUCTION: InstalledWinOptions = {installed: () => Bun.which('prlctl') !== null, build: capacity => createWinPlatform(productionWinDeps(capacity))}

export function createInstalledWinPlatform(capacity: () => WinCapacity, options: InstalledWinOptions = PRODUCTION): IWinPlatform | Unavailable {
  return options.installed() ? options.build(capacity) : {unavailable: NOT_INSTALLED}
}
