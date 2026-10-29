import type {Slot} from '../../admission'
import type {AdmissionLock} from '../../admission-lock'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {readBaseImageState, recordMarker} from '../../image/host-state'
import type {StepInputs} from '../../image/steps'
import type {Owner} from '../../lease'
import {onTeardownSignal, type ISignalHost} from '../../signals'
import {readProvisionFiles} from '../../provision-files'
import type {ISlotStore} from '../../slots'
import type {IGuest, IImageBuilder, IImageSession, ImageRequest} from '../types'
import {audioStep} from './audio-step'
import {backupBundlePath, type IBundleStore} from './bundles'
import type {Pin, ProvisionPins} from './constants'
import {waitForDesktopUser} from './desktop-user'
import {DISPLAY_CHANGES, DISPLAY_INPUTS, displayStep} from './display'
import {ISOLATE_INPUTS, isolateStep, isolationChanges, isolationRetry, requireIsolatedBase} from './isolate'
import {logonStep} from './logon'
import {vmNamed, type IPrlctl, type PrlChange, type PrlSharing, type PrlVm} from './prlctl'
import {PROMPTS_CHANGES, PROMPTS_INPUTS, promptsStep} from './prompts'
import {provisionChanges, provisionInputs, provisionStep, type ProvisionHost} from './provision'
import {copyProvisionFiles} from './provision-files'
import {parseGuestSnapshot, quiescent} from './quiescence'
import {XFER_SHARE_NAME, type Share} from './share'
import {signinGuide, signinStep} from './signin'
import {runChecked, type IStepGuest, type StepOutcome} from './step-guest'
import {parseWinStep, WIN_STEP_NAMES, WIN_STEPS, type WinStep} from './steps'
import {planWarm, warmInputs, warmStep, type WarmPlan} from './warm'

export type WinImageDeps = {
  prlctl: IPrlctl
  bundles: IBundleStore
  slots: ISlotStore
  // The exclusive lock of one base: one step at a time, and no clone of the base while a step runs.
  lockBase: (base: string) => AdmissionLock
  // Required: admission reclaims a base slot only by its owner, so a slot taken without one could never be freed.
  owner: Owner
  signals: ISignalHost
  stateFile: string
  probe: (uuid: string) => {agentReady(): boolean}
  guest: (uuid: string, share: Share) => IStepGuest
  checkout: Pick<IGuest, 'copyCheckout'>
  provisionHost: ProvisionHost
  share: (base: string) => Share
  xferRoot: string
  // prlctl refuses a host share whose folder does not exist.
  makeFolder: (path: string) => void
  clock: () => number
  sleep: (ms: number) => Promise<void>
  // A note on why the host starves the guest, or undefined when it does not. Read only when a wait times out.
  cpuNote: () => string | undefined
  isTerminal: () => boolean
  waitForEnter: (prompt: string) => Promise<void>
  log: (line: string) => void
  now: () => Date
  pins: ProvisionPins
  loopbackDriver: Pin | undefined
  readSecrets: (names: readonly string[]) => string[]
}

type StepContext = {base: string; uuid: string; share: Share; guest: IStepGuest}
type StepDefinition = {
  person: boolean
  window: boolean
  // The person pastes into the guest, so the host clipboard is shared while the step runs.
  clipboard: boolean
  // Applied with the isolation changes that every step applies to the stopped base before its cold start.
  changes: (sharing: PrlSharing) => readonly PrlChange[]
  run: (context: StepContext) => Promise<StepOutcome>
}

const BASE_PATTERN = /^pr-qa-base-win-([1-9]\d*)$/
// Not measured: the agent start after a cold boot of the base. The bound only ends a wait for a guest that never answers.
const AGENT_DEADLINE_MS = 5 * 60_000
const AGENT_POLL_MS = 1000
const SNAPSHOT_TIMEOUT_MS = 60_000
const XFER_SHARE_ROOT = `\\\\Mac\\${XFER_SHARE_NAME}`
const NO_CHANGES = (): readonly PrlChange[] => []
const CLIPBOARD_SWITCH = 'Miscellaneous Sharing/Shared clipboard mode'

// Lists what may still be running or mapped when the step ends. The run's own scheduled task is named after its run folder.
export const SNAPSHOT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$vmSelf = Split-Path -Leaf $PSScriptRoot',
  "$vmTasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -like 'vm-*' -and $_.TaskName -ne $vmSelf } | ForEach-Object { $_.TaskName })",
  '$vmProcesses = @(Get-CimInstance Win32_Process | ForEach-Object { if ($_.CommandLine) { $_.CommandLine } else { $_.Name } })',
  '$vmMapped = @(Get-SmbMapping -ErrorAction SilentlyContinue | ForEach-Object { $_.RemotePath })',
  "$vmOffered = @(net view '\\\\Mac' 2>$null | Select-String -Pattern '^(\\S+)\\s+Disk' | ForEach-Object { '\\\\Mac\\' + $_.Matches[0].Groups[1].Value })",
  '[Console]::Out.Write((@{tasks = $vmTasks; processes = $vmProcesses; shares = @($vmMapped + $vmOffered)} | ConvertTo-Json -Compress))'
].join('\n')

const done = (inputs: StepInputs = {}): StepOutcome => ({kind: 'done', inputs})

function parseStep(step: string): WinStep {
  const known = parseWinStep(step)
  if (known === undefined) throw new VmError(`win has no image step ${step}; its steps are ${WIN_STEP_NAMES.join(', ')}`, EXIT.usage)
  return known
}

function slotOf(base: string): number {
  const match = BASE_PATTERN.exec(base)
  if (match?.[1] === undefined) throw new VmError(`${base} is not a win base name; a win base is pr-qa-base-win-<slot>`, EXIT.usage)
  return Number(match[1])
}

export function winImage(deps: WinImageDeps): IImageBuilder {
  const definitionFor = (step: WinStep, request: ImageRequest, warm: WarmPlan | undefined): StepDefinition => {
    const plain = (run: StepDefinition['run'], changes: StepDefinition['changes'] = NO_CHANGES): StepDefinition => ({person: false, window: false, clipboard: false, changes, run})
    switch (step) {
      case 'provision': {
        // Read before the base boots, so a missing host file fails before any change.
        const files = readProvisionFiles(request.profile.provisionFiles)
        return plain(
          async ({uuid, share, guest}) => {
            const inputs = await provisionStep({prlctl: deps.prlctl, host: deps.provisionHost, clock: deps.clock, sleep: deps.sleep, log: deps.log, pins: deps.pins}, uuid, share, guest)
            copyProvisionFiles(deps.prlctl, uuid, files)
            return done(inputs)
          },
          sharing => provisionChanges(sharing, deps.xferRoot)
        )
      }
      case 'isolate':
        return plain(async ({uuid}) => done(isolateStep(deps.prlctl, uuid)))
      case 'display':
        return plain(async ({guest}) => (displayStep(guest), done(DISPLAY_INPUTS)), () => DISPLAY_CHANGES)
      case 'logon':
        return plain(async ({guest}) => (logonStep(guest), done()))
      case 'prompts':
        return plain(async ({guest}) => (promptsStep(guest), done(PROMPTS_INPUTS)), () => PROMPTS_CHANGES)
      case 'audio':
        return plain(async ({share, guest}) => audioStep({download: deps.provisionHost.download, driver: deps.loopbackDriver}, share, guest))
      case 'signin': {
        const guide = signinGuide(request.profile.signin)
        return {person: true, window: true, clipboard: true, changes: NO_CHANGES, run: async ({guest}) => (await signinStep(deps, guest, guide), done())}
      }
      case 'warm':
        if (warm === undefined) throw new VmError('the warm step needs a checkout and a warm step in the vm profile', EXIT.usage)
        return plain(async ({base, uuid, guest}) => done(await warmStep(deps, base, uuid, guest, warm, request.profile.worktreePaths)))
      default:
        return step satisfies never
    }
  }

  const findBase = (base: string): PrlVm => {
    const vm = vmNamed(deps.prlctl.list(), base)
    if (vm === undefined) throw new VmError(`Parallels has no VM named ${base}`, EXIT.noInput)
    if (vm.state !== 'suspended' && vm.state !== 'stopped') throw new VmError(`${base} is ${vm.state}; an image step starts only from a suspended or stopped base`, EXIT.inUse)
    const left = deps.bundles.backups(vm.home)
    if (left.length > 0)
      throw new VmError(`an earlier image step left a copy of ${base} at ${left.join(', ')}; check which bundle to keep, remove the other, then run the step again`, EXIT.inUse)
    return vm
  }

  const withCpuNote = (message: string): string => {
    const note = deps.cpuNote()
    return note === undefined ? message : `${message}. ${note}`
  }

  const waitForAgent = async (uuid: string): Promise<void> => {
    const deadline = deps.clock() + AGENT_DEADLINE_MS
    const probe = deps.probe(uuid)
    while (!probe.agentReady()) {
      if (deps.clock() >= deadline) throw new VmError(withCpuNote(`the Parallels guest agent in the base did not answer within ${AGENT_DEADLINE_MS / 60_000} minutes`), EXIT.unavailable)
      await deps.sleep(AGENT_POLL_MS)
    }
  }

  // prlctl set refuses a suspended VM, so a suspended base resumes and shuts down first. That resume runs no vm command.
  // The retry reads back, still stopped, and applies once more the isolation changes that did not take.
  const configure = async (vm: PrlVm, definition: StepDefinition): Promise<void> => {
    if (vm.state === 'suspended') {
      deps.prlctl.resume(vm.uuid, false)
      await waitForAgent(vm.uuid)
      deps.prlctl.stop(vm.uuid, 'graceful')
    }
    const sharing = deps.prlctl.sharing(vm.uuid)
    const changes = [...isolationChanges(sharing), ...definition.changes(sharing)]
    changes.forEach(change => (change.kind === 'share-add' ? deps.makeFolder(change.path) : undefined))
    changes.forEach(change => deps.prlctl.set(vm.uuid, change))
    isolationRetry(deps.prlctl.sharing(vm.uuid)).forEach(change => deps.prlctl.set(vm.uuid, change))
  }

  // Every step starts the base cold from an isolated, checked state, so provision never runs with the Mac home offered
  // and warm never writes the secrets into a base that shares with the host.
  const boot = async (vm: PrlVm, definition: StepDefinition): Promise<void> => {
    await configure(vm, definition)
    requireIsolatedBase(deps.prlctl, vm.uuid)
    deps.prlctl.start(vm.uuid, definition.window)
    await waitForAgent(vm.uuid)
    // Every step runs a standard or elevated command, at least the quiescence check, and both need the desktop session
    // that the automatic sign-in starts after a cold boot. The warm secrets file also grants read to that user.
    await waitForDesktopUser(deps, vm.uuid, vm.name)
  }

  // The owner chose to share the clipboard for the signin step only (20b, 2026-10-27). It goes on after the isolation check
  // and the cold start, and off on the running base before vm checks it again and suspends it. A failed step restores the
  // copy from before the step, which has it off.
  const withClipboard = async <Outcome>(uuid: string, definition: StepDefinition, run: () => Promise<Outcome>): Promise<Outcome> => {
    if (!definition.clipboard) return run()
    deps.prlctl.set(uuid, {kind: 'switch', switch: CLIPBOARD_SWITCH, on: true})
    const outcome = await run()
    deps.prlctl.set(uuid, {kind: 'switch', switch: CLIPBOARD_SWITCH, on: false})
    requireIsolatedBase(deps.prlctl, uuid)
    return outcome
  }

  const checkQuiescent = (base: string, guest: IStepGuest): void => {
    const listing = runChecked(guest, {body: SNAPSHOT_SCRIPT, token: 'elevated', cwd: 'home', timeoutMs: SNAPSHOT_TIMEOUT_MS}, 'listing what runs in the base')
    const snapshot = parseGuestSnapshot(listing)
    if (snapshot === undefined) throw new VmError(`the base returned a process listing vm cannot read, so vm does not suspend ${base}`, EXIT.unavailable)
    const quiet = quiescent(snapshot, XFER_SHARE_ROOT)
    if (!quiet.ok) throw new VmError(`vm does not suspend ${base} while work is still running in it: ${quiet.reasons.join('; ')}`, EXIT.unavailable)
  }

  // The copy holds the base as it was before the step, so every failure, including a signal, puts that copy back.
  const restore = (vm: PrlVm, backup: string): void => {
    const state = deps.prlctl.list().find(candidate => candidate.uuid === vm.uuid)?.state
    if (state !== undefined && state !== 'stopped') deps.prlctl.stop(vm.uuid, state === 'suspended' ? 'drop-state' : 'kill')
    if (state !== undefined) deps.prlctl.unregisterAndDelete(vm.uuid)
    deps.bundles.renameNew(backup, vm.home)
    deps.prlctl.register(vm.home)
  }

  const restoreFailure = (base: string, backup: string, restoreError: unknown): string =>
    `restoring ${base} failed: ${errorText(restoreError)}. The copy from before the step is at ${backup}`

  const restoreAfter = (base: string, vm: PrlVm, backup: string, failure: unknown): VmError => {
    try {
      restore(vm, backup)
    } catch (restoreError) {
      return new VmError(`${errorText(failure)}. ${restoreFailure(base, backup, restoreError)}`, EXIT.software, {cause: failure})
    }
    return failure instanceof VmError ? failure : new VmError(errorText(failure), EXIT.software, {cause: failure})
  }

  // The process ends inside the signal listener, so no finally below it runs: the listener frees the slot itself, and
  // restores the base once the copy exists. It goes in before the copy, so a signal during the copy still frees the slot.
  // The flock ends with the process.
  const steppedBase = async (base: string, step: WinStep, definition: StepDefinition, releaseSlot: () => void): Promise<void> => {
    const progress: {copy: {vm: PrlVm; backup: string} | undefined; interrupted: boolean} = {copy: undefined, interrupted: false}
    const stopListening = onTeardownSignal(deps.signals, () => {
      progress.interrupted = true
      try {
        if (progress.copy !== undefined) restore(progress.copy.vm, progress.copy.backup)
      } catch (restoreError) {
        if (progress.copy !== undefined) deps.log(restoreFailure(base, progress.copy.backup, restoreError))
      } finally {
        releaseSlot()
      }
    })
    try {
      const vm = findBase(base)
      const backup = backupBundlePath(vm.home, process.pid)
      deps.bundles.copyOnWrite(vm.home, backup)
      progress.copy = {vm, backup}
      try {
        await boot(vm, definition)
        await deps.signals.checkpoint()
        const share = deps.share(base)
        const guest = deps.guest(vm.uuid, share)
        const outcome = await withClipboard(vm.uuid, definition, () => definition.run({base, uuid: vm.uuid, share, guest}))
        await deps.signals.checkpoint()
        checkQuiescent(base, guest)
        deps.prlctl.suspend(vm.uuid)
        if (outcome.kind === 'done') recordMarker(base, step, {at: deps.now().toISOString(), inputs: outcome.inputs}, deps.stateFile)
        else deps.log(`skipping ${step}: ${outcome.reason}`)
      } catch (error) {
        if (progress.interrupted) throw error
        throw restoreAfter(base, vm, backup, error)
      }
      deps.bundles.remove(backup)
    } finally {
      stopListening()
    }
  }

  const withSlot = async (base: string, step: WinStep, body: (releaseSlot: () => void) => Promise<void>): Promise<void> => {
    const record: Slot = {slot: slotOf(base), vm: base, owner: deps.owner}
    if (!deps.slots.take(record)) throw new VmError(`slot ${record.slot} is in use, so ${base} cannot run the ${step} step; stop the clone that holds the slot first`, EXIT.inUse)
    const releaseSlot = () => deps.slots.release(record)
    try {
      await body(releaseSlot)
    } finally {
      releaseSlot()
    }
  }

  const warmPlanFor = (step: WinStep, {checkout, profile}: ImageRequest): WarmPlan | undefined =>
    step !== 'warm' || checkout === undefined || profile.warm === undefined ? undefined : planWarm(checkout, profile.warm, deps.readSecrets)

  const runStep = async (base: string, name: string, request: ImageRequest): Promise<void> => {
    const step = parseStep(name)
    slotOf(base)
    const definition = definitionFor(step, request, warmPlanFor(step, request))
    if (definition.person && !deps.isTerminal()) throw new VmError(`the ${step} step needs a person at the VM window; run vm image ${step} win from a terminal`, EXIT.unavailable)
    await deps.lockBase(base)(() => withSlot(base, step, releaseSlot => steppedBase(base, step, definition, releaseSlot)))
  }

  const currentInputs = ({checkout, profile}: ImageRequest): Partial<Record<WinStep, StepInputs>> => ({
    provision: provisionInputs(deps.pins, deps.provisionHost.toolsStamp()),
    isolate: ISOLATE_INPUTS,
    display: DISPLAY_INPUTS,
    logon: {},
    prompts: PROMPTS_INPUTS,
    ...(deps.loopbackDriver === undefined ? {} : {audio: {driver: deps.loopbackDriver.version}}),
    ...(checkout === undefined || profile.warm === undefined ? {} : {warm: warmInputs(checkout, profile.warm)})
  })

  const session = async (base: string, request: ImageRequest, use: (session: IImageSession) => Promise<void>): Promise<void> =>
    use({
      facts: () => ({markers: readBaseImageState(base, deps.stateFile).steps, inputs: currentInputs(request), checkout: request.checkout !== undefined && request.profile.warm !== undefined}),
      run: step => runStep(base, step, request)
    })

  return {steps: WIN_STEPS, session, runStep}
}
