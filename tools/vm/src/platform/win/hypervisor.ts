import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {parseVmName} from '../../naming'
import type {HypervisorVm, StopOutcome} from '../../vm-types'
import type {IHypervisor} from '../types'
import {partialBundlePath, type IBundleStore} from './bundles'
import type {Audio} from '../../lease'
import {micChanges} from './audio'
import {waitForDesktopUser} from './desktop-user'
import {isolationDecision, TRANSFER_SHARE} from './isolation'
import {vmNamed, type IPrlctl, type PrlState, type PrlStopMode, type PrlVm} from './prlctl'
import {withCloneIdentity} from './pvs'

// A throw from any probe method counts as "not ready yet": prlctl exec fails for about 7 s after resume (Task 2).
export interface IGuestProbe {
  agentReady(): boolean
  clockOffsetMs(): number
  stepClock(): void
}

export type WinHypervisorDeps = {
  prlctl: IPrlctl
  bundles: IBundleStore
  cloneDir: string
  shareDir: (vm: string) => string
  // Runs before the share folder goes, so a log the guest wrote there outlives the VM.
  keepLogs: (vm: string) => void
  probe: (uuid: string) => IGuestProbe
  clock: () => number
  sleep: (ms: number) => Promise<void>
  // A note on why the host starves the guest, or undefined when it does not. Read only when a wait times out.
  cpuNote: () => string | undefined
}

// Task 2 measured new prlctl exec calls failing for about 7 s after resume, and Parallels correcting the guest clock
// within 1.0 to 1.8 s by itself. A restart kills the clone and starts it cold, and the agent start after a cold boot is
// not measured, so the agent bound is the image steps' cold-boot bound. It only ends a wait for a guest that never answers.
export const AGENT_WAIT_MS = 5 * 60_000
export const CLOCK_SETTLE_MS = 60_000
export const CLOCK_TOLERANCE_MS = 1_000
const POLL_MS = 1_000
// `prlctl stop --kill` on a suspended VM exits 0 and leaves it suspended (Task 2), so a VM that suspends between the
// state read and the stop call needs a second call with --drop-state.
const STOP_ATTEMPTS = 2

const BASE_PATTERN = /^pr-qa-base-win-[1-9][0-9]*$/
const CLONEABLE_STATES: readonly PrlState[] = ['stopped', 'suspended']

const unavailable = (message: string) => new VmError(message, EXIT.unavailable)

function requireClone(vm: string) {
  const parsed = parseVmName(vm)
  if (parsed?.kind !== 'current' || parsed.id.platform !== 'win') throw new VmError(`${vm} is not a Windows clone name (pr-qa-<pr>-win)`, EXIT.usage)
}

function requireBase(base: string) {
  if (!BASE_PATTERN.test(base)) throw new VmError(`${base} is not a Windows base name (pr-qa-base-win-<slot>)`, EXIT.usage)
}

const stopMode = (state: PrlState): PrlStopMode => (state === 'suspended' ? 'drop-state' : 'kill')

// Runs action, and on failure runs undo before the failure propagates. An undo failure joins the original message.
function undoing<Result>(undo: () => void, action: () => Result, keep: (error: unknown) => boolean = () => false): Result {
  try {
    return action()
  } catch (error) {
    if (keep(error)) throw error
    try {
      undo()
    } catch (undoError) {
      throw new VmError(`${errorText(error)}, and the cleanup failed: ${errorText(undoError)}`, exitCodeOf(error), {cause: error})
    }
    throw error
  }
}

const isInUse = (error: unknown) => error instanceof VmError && error.exitCode === EXIT.inUse
const exitCodeOf = (error: unknown) => (error instanceof VmError ? error.exitCode : EXIT.software)

function withContext<Result>(prefix: string, action: () => Result): Result {
  try {
    return action()
  } catch (error) {
    throw new VmError(`${prefix}: ${errorText(error)}`, exitCodeOf(error), {cause: error})
  }
}

type Poll = {done: true} | {done: false; failure: unknown}

function poll(check: () => boolean): Poll {
  try {
    return check() ? {done: true} : {done: false, failure: undefined}
  } catch (error) {
    return {done: false, failure: error}
  }
}

async function pollUntil(
  check: () => boolean,
  deadlineMs: number,
  deps: Pick<WinHypervisorDeps, 'clock' | 'sleep'>,
  timeout: (lastFailure: unknown) => VmError,
  lastFailure: unknown = undefined
): Promise<void> {
  const result = poll(check)
  if (result.done) return
  const failure = result.failure ?? lastFailure
  if (deps.clock() >= deadlineMs) throw timeout(failure)
  await deps.sleep(POLL_MS)
  return pollUntil(check, deadlineMs, deps, timeout, failure)
}

const timedOut = (message: string) => (lastFailure: unknown) =>
  new VmError(lastFailure === undefined ? message : `${message}. The last probe failed: ${errorText(lastFailure)}`, EXIT.unavailable, lastFailure === undefined ? undefined : {cause: lastFailure})

export function winHypervisor(deps: WinHypervisorDeps): IHypervisor {
  const {prlctl, bundles} = deps
  const bundlePath = (vm: string) => join(deps.cloneDir, `${vm}.pvm`)

  const findVm = (name: string): PrlVm | undefined => vmNamed(prlctl.list(), name)
  const withCpuNote = (message: string): string => {
    const note = deps.cpuNote()
    return note === undefined ? message : `${message}. ${note}`
  }

  const requireRegistered = (name: string): PrlVm => {
    const vm = findVm(name)
    if (vm === undefined) throw unavailable(`${name} is not registered with Parallels`)
    return vm
  }

  const stateOf = (uuid: string): PrlState | 'missing' => prlctl.list().find(vm => vm.uuid === uuid)?.state ?? 'missing'

  const stopUntilStopped = (vm: PrlVm, attemptsLeft: number, lastFailure: string): StopOutcome => {
    const state = stateOf(vm.uuid)
    if (state === 'stopped') return {ok: true}
    if (state === 'missing') return {ok: false, detail: `${vm.name} is no longer registered with Parallels`}
    if (attemptsLeft === 0) return {ok: false, detail: `${vm.name} is still ${state} after prlctl stop${lastFailure === '' ? '' : `: ${lastFailure}`}`}
    const failure = (() => {
      try {
        prlctl.stop(vm.uuid, stopMode(state))
        return ''
      } catch (error) {
        if (!(error instanceof VmError)) throw error
        return error.message
      }
    })()
    return stopUntilStopped(vm, attemptsLeft - 1, failure)
  }

  const stopAndDelete = (vm: PrlVm) => {
    const stopped = stopUntilStopped(vm, STOP_ATTEMPTS, '')
    if (!stopped.ok) throw unavailable(`vm cannot delete ${vm.name}: ${stopped.detail}`)
    prlctl.unregisterAndDelete(vm.uuid)
  }

  // A register that times out, or that cannot find the new VM in the list, can come after Parallels registered the bundle.
  const removeClone = (vm: string, bundle: string) => {
    prlctl
      .list()
      .filter(entry => entry.home === bundle || entry.name === vm)
      .forEach(stopAndDelete)
    bundles.remove(bundle)
  }

  const cloneableBase = (base: string): PrlVm => {
    const source = findVm(base)
    if (source === undefined) throw unavailable(`the base ${base} is not registered with Parallels`)
    if (!CLONEABLE_STATES.includes(source.state)) throw unavailable(`the base ${base} is ${source.state}, and vm clones only a stopped or suspended base`)
    return source
  }

  const requireUnchanged = (source: PrlVm) => {
    const state = stateOf(source.uuid)
    if (state !== source.state) throw new VmError(`the base ${source.name} changed from ${source.state} to ${state} during the copy, so vm dropped the copy`, EXIT.tempFail)
  }

  const requireSameIdentity = (source: PrlVm, vm: string, uuid: string) => {
    const base = prlctl.sharing(source.uuid)
    const clone = prlctl.sharing(uuid)
    if (base.smbiosUuid === clone.smbiosUuid && base.macAddress === clone.macAddress) return
    throw unavailable(
      `${vm} registered with SMBIOS UUID ${clone.smbiosUuid} and MAC ${clone.macAddress}, but the base ${source.name} has ${base.smbiosUuid} and ${base.macAddress}, so vm deleted the clone`
    )
  }

  // A hard kill between the rename and the register leaves a final bundle that Parallels does not list, so no vm down can
  // remove it. The caller holds the claim on vm, so no live session owns that bundle.
  const removeStrayBundle = (vm: string) => {
    const bundle = bundlePath(vm)
    if (prlctl.list().some(entry => entry.home === bundle)) throw new VmError(`${bundle} belongs to a VM that Parallels lists under another name, so vm did not replace it`, EXIT.inUse)
    bundles.remove(bundle)
  }

  const copyBase = (source: PrlVm, vm: string): string => {
    removeStrayBundle(vm)
    const partial = partialBundlePath(deps.cloneDir, vm, process.pid)
    undoing(
      () => bundles.remove(partial),
      () => bundles.copyOnWrite(source.home, partial),
      isInUse
    )
    undoing(
      () => bundles.remove(partial),
      () => {
        requireUnchanged(source)
        bundles.writeConfig(partial, withCloneIdentity(bundles.readConfig(partial), vm, source.name))
        bundles.renameNew(partial, bundlePath(vm))
      }
    )
    return bundlePath(vm)
  }

  const registerCopy = (source: PrlVm, vm: string, bundle: string) => {
    const uuid = undoing(
      () => removeClone(vm, bundle),
      () => withContext(`prlctl register of ${vm} failed, so vm removed the clone`, () => prlctl.register(bundle))
    )
    undoing(
      () => removeClone(vm, bundle),
      () => requireSameIdentity(source, vm, uuid)
    )
  }

  // Runs on the suspended or stopped copy, so a refused copy never runs. The caller's teardown deletes it.
  const requireIsolated = (vm: PrlVm, mic: Audio['mic']) => {
    const decision = isolationDecision(prlctl.sharing(vm.uuid), {shareName: TRANSFER_SHARE, mic})
    if (!decision.ok) throw new VmError(`${vm.name} has host sharing turned on, so vm did not start it: ${decision.enabled.join(', ')}. Run vm image build win to isolate the base again`, EXIT.config)
  }

  // prlctl set refuses a suspended VM, so only a stopped clone gets the microphone of the lease before its start. A device
  // already in the wanted state gets no call, because prlctl can refuse to disconnect a disconnected device.
  const setMic = (vm: PrlVm, mic: Audio['mic']) => {
    const {devices} = prlctl.sharing(vm.uuid)
    micChanges({mic})
      .filter(change => devices.find(device => device.kind === change.device)?.connected !== change.connected)
      .forEach(change => prlctl.set(vm.uuid, change))
  }

  const settleClock = async (vm: string, probe: IGuestProbe): Promise<void> => {
    const measured: {offsetMs: number | undefined} = {offsetMs: undefined}
    const settled = () => {
      measured.offsetMs = Math.abs(probe.clockOffsetMs())
      if (measured.offsetMs <= CLOCK_TOLERANCE_MS) return true
      probe.stepClock()
      return false
    }
    const message = () =>
      measured.offsetMs === undefined
        ? `${vm}: vm could not measure the guest clock within ${CLOCK_SETTLE_MS / 1000} s after resume`
        : `${vm}: guest clock is ${Math.round(measured.offsetMs)} ms off the host after resume`
    await pollUntil(settled, deps.clock() + CLOCK_SETTLE_MS, deps, lastFailure => timedOut(message())(lastFailure))
  }

  return {
    listVms: (): HypervisorVm[] => prlctl.list().map(vm => ({name: vm.name, state: vm.state})),

    clone(base, vm) {
      requireBase(base)
      requireClone(vm)
      const source = cloneableBase(base)
      if (findVm(vm) !== undefined) throw new VmError(`${vm} is already registered with Parallels`, EXIT.inUse)
      registerCopy(source, vm, copyBase(source, vm))
    },

    launch(vm, options) {
      requireClone(vm)
      const target = requireRegistered(vm)
      switch (target.state) {
        case 'running':
          return
        case 'suspended':
        case 'paused':
          requireIsolated(target, options.mic)
          prlctl.resume(target.uuid, options.window)
          break
        case 'stopped':
          setMic(target, options.mic)
          requireIsolated(target, options.mic)
          prlctl.start(target.uuid, options.window)
          break
        case 'transitioning':
          throw new VmError(`${vm} is changing state, so vm cannot launch it now`, EXIT.tempFail)
      }
      const state = stateOf(target.uuid)
      if (state !== 'running') throw unavailable(`${vm} is ${state} after the launch, not running`)
    },

    async waitForAgent(vm) {
      requireClone(vm)
      const {uuid} = requireRegistered(vm)
      const probe = deps.probe(uuid)
      await pollUntil(
        () => probe.agentReady(),
        deps.clock() + AGENT_WAIT_MS,
        deps,
        lastFailure => timedOut(withCpuNote(`${vm}: the guest agent did not answer within ${AGENT_WAIT_MS / 1000} s after the launch`))(lastFailure)
      )
      // prepare runs standard and elevated commands, which need the desktop session. A resumed clone answers at once.
      await waitForDesktopUser(deps, uuid, vm)
      prlctl.wakeDisplay(uuid)
      await settleClock(vm, probe)
    },

    stop(vm) {
      requireClone(vm)
      const target = findVm(vm)
      if (target === undefined) return {ok: false, detail: `${vm} is not registered with Parallels`}
      return stopUntilStopped(target, STOP_ATTEMPTS, '')
    },

    destroy(vm) {
      requireClone(vm)
      const target = findVm(vm)
      if (target !== undefined) stopAndDelete(target)
      bundles.remove(bundlePath(vm))
      deps.keepLogs(vm)
      bundles.remove(deps.shareDir(vm))
    },

    rename(vm) {
      throw new VmError(`Windows VMs have no base migration, so vm does not rename ${vm}`, EXIT.usage)
    }
  }
}
