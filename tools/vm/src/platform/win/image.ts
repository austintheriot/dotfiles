import {createHash} from 'node:crypto'
import {mkdirSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import type {Slot} from '../../admission'
import type {AdmissionLock} from '../../admission-lock'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {readBaseImageState, recordMarker} from '../../image/host-state'
import type {StepInputs} from '../../image/steps'
import {DEFAULT_AUDIO, type Owner} from '../../lease'
import {onTeardownSignal, type ISignalHost} from '../../signals'
import type {ISlotStore} from '../../slots'
import type {IGuest, IImageBuilder, IImageSession, ImageRequest} from '../types'
import {loopbackDeviceScript, micChanges} from './audio'
import type {IBundleStore} from './bundles'
import type {Pin, ProvisionPins} from './constants'
import {DISPLAY_CHANGES, displayStep} from './display'
import {isolationDecision, ISOLATION_CHANGES, LAUNCH_ALLOWANCE} from './isolation'
import {logonStep} from './logon'
import {switchFlag, type IPrlctl, type PrlChange, type PrlSharing, type PrlVm} from './prlctl'
import {PROMPTS_CHANGES, promptsStep} from './prompts'
import {provisionChanges, provisionInputs, provisionStep, type ProvisionHost} from './provision'
import {parseGuestSnapshot, quiescent} from './quiescence'
import {XFER_SHARE_NAME, type Share} from './share'
import {signinStep} from './signin'
import {runChecked, type IStepGuest} from './step-guest'
import {parseWinStep, WIN_STEP_NAMES, WIN_STEPS, type WinStep} from './steps'
import {planWarm, warmInputs, warmStep, type WarmPlan} from './warm'

export type WinImageDeps = {
  prlctl: IPrlctl
  bundles: IBundleStore
  slots: ISlotStore
  // The exclusive lock of one base: one step at a time, and no clone of the base while a step runs.
  lockBase: (base: string) => AdmissionLock
  owner: Owner | undefined
  signals: ISignalHost
  stateFile: string
  probe: (uuid: string) => {agentReady(): boolean}
  guest: (uuid: string, share: Share) => IStepGuest
  checkout: Pick<IGuest, 'copyCheckout'>
  provisionHost: ProvisionHost
  share: (base: string) => Share
  xferRoot: string
  clock: () => number
  sleep: (ms: number) => Promise<void>
  isTerminal: () => boolean
  waitForEnter: (prompt: string) => Promise<void>
  log: (line: string) => void
  now: () => Date
  pins: ProvisionPins
  loopbackDriver: Pin | undefined
  readSecrets: (names: readonly string[]) => string[]
}

type StepOutcome = {kind: 'done'; inputs: StepInputs} | {kind: 'skipped'; reason: string}
type StepContext = {base: string; uuid: string; share: Share; guest: IStepGuest}
type StepDefinition = {
  person: boolean
  window: boolean
  // prlctl set refuses a suspended VM, so a step with changes stops the base, applies them, and starts it cold.
  changes: (sharing: PrlSharing) => readonly PrlChange[]
  run: (context: StepContext) => Promise<StepOutcome>
}

const BASE_PATTERN = /^pr-qa-base-win-([1-9]\d*)$/
// Not measured: the agent start after a cold boot of the base. The bound only ends a wait for a guest that never answers.
const AGENT_DEADLINE_MS = 5 * 60_000
const AGENT_POLL_MS = 1000
const SNAPSHOT_TIMEOUT_MS = 60_000
const AUDIO_TIMEOUT_MS = 5 * 60_000
const XFER_SHARE_ROOT = `\\\\Mac\\${XFER_SHARE_NAME}`
const NO_CHANGES = (): readonly PrlChange[] => []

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

const MIC_ALLOW_KEY = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone'
// The machine switch must be Allow, or no clone can grant Chrome the microphone. Each clone sets its own per-user switches.
export const MIC_ALLOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `if (-not (Test-Path -LiteralPath '${MIC_ALLOW_KEY}')) { New-Item -Path '${MIC_ALLOW_KEY}' -Force | Out-Null }`,
  `Set-ItemProperty -LiteralPath '${MIC_ALLOW_KEY}' -Name 'Value' -Value 'Allow' -Type String`
].join('\n')

const driverInstallScript = (dir: string, driver: Pin): string =>
  [
    "$ErrorActionPreference = 'Stop'",
    "$vmDriverDir = Join-Path $env:TEMP 'vm-loopback-driver'",
    'Remove-Item -LiteralPath $vmDriverDir -Recurse -Force -ErrorAction SilentlyContinue',
    `Expand-Archive -LiteralPath '${dir}\\${driver.file}' -DestinationPath $vmDriverDir -Force`,
    "pnputil /add-driver (Join-Path $vmDriverDir '*.inf') /subdirs /install",
    `if (@(0, 3010) -notcontains $LASTEXITCODE) { [Console]::Error.WriteLine("vm: pnputil exited $LASTEXITCODE"); exit ${EXIT.unavailable} }`,
    'Remove-Item -LiteralPath $vmDriverDir -Recurse -Force'
  ].join('\n')

const hasSwitchFlag = (name: string): boolean => {
  try {
    switchFlag(name, false)
    return true
  } catch {
    return false
  }
}

// Shared Applications/enabled has no prlctl set flag, and no config.pvs key for it was found (see the Task 17 report).
// A switch like it stays an open finding in the log, and anything else left on fails the step.
export function isolationFindings(sharing: PrlSharing): {open: string[]; refused: string[]} {
  const decision = isolationDecision(sharing, LAUNCH_ALLOWANCE)
  const enabled = decision.ok ? [] : decision.enabled
  const unsettable = (entry: string) => Object.hasOwn(sharing.switches, entry) && !hasSwitchFlag(entry)
  return {open: enabled.filter(unsettable), refused: enabled.filter(entry => !unsettable(entry))}
}

export const isolationChanges = (sharing: PrlSharing): PrlChange[] => [
  ...sharing.hostShares.filter(share => share.name !== XFER_SHARE_NAME).map((share): PrlChange => ({kind: 'share-remove', name: share.name})),
  ...ISOLATION_CHANGES,
  ...micChanges(DEFAULT_AUDIO)
]

const shortHash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)
// A switch added to the list changes this input, so the planner runs isolate again on every base.
export const ISOLATE_INPUTS: StepInputs = {switches: shortHash(JSON.stringify(ISOLATION_CHANGES))}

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
  const audio = async ({share, guest}: StepContext): Promise<StepOutcome> => {
    runChecked(guest, {body: MIC_ALLOW_SCRIPT, token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'allowing the microphone in the base')
    const driver = deps.loopbackDriver
    if (driver === undefined) return {kind: 'skipped', reason: 'no loopback driver pinned'}
    const dir = join(share.hostDir, 'audio')
    try {
      mkdirSync(dir, {recursive: true})
      const sum = await deps.provisionHost.download(driver.url, join(dir, driver.file))
      if (sum !== driver.sha256) throw new VmError(`the download ${driver.url} has SHA-256 ${sum}, not the pinned ${driver.sha256}, so vm installs nothing`, EXIT.dataErr)
      runChecked(guest, {body: driverInstallScript(`${share.guestUnc}\\audio`, driver), token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'installing the loopback driver')
      runChecked(guest, {body: loopbackDeviceScript(DEFAULT_AUDIO).text, token: 'elevated', cwd: 'home', timeoutMs: AUDIO_TIMEOUT_MS}, 'disabling the loopback input')
      return done({driver: driver.version})
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  }

  const isolate = async ({uuid}: StepContext): Promise<StepOutcome> => {
    const findings = isolationFindings(deps.prlctl.sharing(uuid))
    if (findings.refused.length > 0) throw new VmError(`the base still shares ${findings.refused.join(', ')} after the isolate changes`, EXIT.unavailable)
    findings.open.forEach(entry => deps.log(`open finding: ${entry} is on, and prlctl has no flag to turn it off`))
    return done(ISOLATE_INPUTS)
  }

  const definitionFor = (step: WinStep, request: ImageRequest, warm: WarmPlan | undefined): StepDefinition => {
    const plain = (run: StepDefinition['run'], changes: StepDefinition['changes'] = NO_CHANGES): StepDefinition => ({person: false, window: false, changes, run})
    switch (step) {
      case 'provision':
        return plain(
          async ({uuid, share, guest}) => done(await provisionStep({prlctl: deps.prlctl, host: deps.provisionHost, clock: deps.clock, sleep: deps.sleep, log: deps.log, pins: deps.pins}, uuid, share, guest)),
          sharing => provisionChanges(sharing, deps.xferRoot)
        )
      case 'isolate':
        return plain(isolate, isolationChanges)
      case 'display':
        return plain(async ({guest}) => (displayStep(guest), done()), () => DISPLAY_CHANGES)
      case 'logon':
        return plain(async ({guest}) => (logonStep(guest), done()))
      case 'prompts':
        return plain(async ({guest}) => (promptsStep(guest), done()), () => PROMPTS_CHANGES)
      case 'audio':
        return plain(audio)
      case 'signin':
        return {person: true, window: true, changes: NO_CHANGES, run: async ({guest}) => (await signinStep(deps, guest, request.profile.signin), done())}
      case 'warm':
        if (warm === undefined) throw new VmError('the warm step needs a checkout and a warm step in the vm profile', EXIT.usage)
        return plain(async ({base, uuid, guest}) => done(warmStep(deps, base, uuid, guest, warm, request.profile.worktreePaths)))
      default:
        return step satisfies never
    }
  }

  const findBase = (base: string): PrlVm => {
    const vm = deps.prlctl.list().find(candidate => candidate.name === base)
    if (vm === undefined) throw new VmError(`Parallels has no VM named ${base}`, EXIT.noInput)
    if (vm.state !== 'suspended' && vm.state !== 'stopped') throw new VmError(`${base} is ${vm.state}; an image step starts only from a suspended or stopped base`, EXIT.inUse)
    return vm
  }

  const waitForAgent = async (uuid: string): Promise<void> => {
    const deadline = deps.clock() + AGENT_DEADLINE_MS
    const probe = deps.probe(uuid)
    while (!probe.agentReady()) {
      if (deps.clock() >= deadline) throw new VmError(`the Parallels guest agent in the base did not answer within ${AGENT_DEADLINE_MS / 60_000} minutes`, EXIT.unavailable)
      await deps.sleep(AGENT_POLL_MS)
    }
  }

  const boot = async (vm: PrlVm, changes: readonly PrlChange[], window: boolean): Promise<void> => {
    if (changes.length === 0) {
      if (vm.state === 'suspended') deps.prlctl.resume(vm.uuid, window)
      else deps.prlctl.start(vm.uuid, window)
    } else {
      if (vm.state === 'suspended') {
        deps.prlctl.resume(vm.uuid, false)
        await waitForAgent(vm.uuid)
        deps.prlctl.stop(vm.uuid, 'graceful')
      }
      changes.forEach(change => deps.prlctl.set(vm.uuid, change))
      deps.prlctl.start(vm.uuid, window)
    }
    await waitForAgent(vm.uuid)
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

  const restoreAfter = (base: string, vm: PrlVm, backup: string, failure: unknown): VmError => {
    try {
      restore(vm, backup)
    } catch (restoreError) {
      return new VmError(`${errorText(failure)}. Restoring ${base} also failed: ${errorText(restoreError)}. The copy from before the step is at ${backup}`, EXIT.software, {
        cause: failure
      })
    }
    return failure instanceof VmError ? failure : new VmError(errorText(failure), EXIT.software, {cause: failure})
  }

  const steppedBase = async (base: string, step: WinStep, definition: StepDefinition): Promise<void> => {
    const vm = findBase(base)
    const backup = `${vm.home}.backup-${process.pid}`
    deps.bundles.copyOnWrite(vm.home, backup)
    const stopListening = onTeardownSignal(deps.signals, () => restore(vm, backup))
    try {
      await boot(vm, definition.changes(deps.prlctl.sharing(vm.uuid)), definition.window)
      const share = deps.share(base)
      const guest = deps.guest(vm.uuid, share)
      const outcome = await definition.run({base, uuid: vm.uuid, share, guest})
      await deps.signals.checkpoint()
      checkQuiescent(base, guest)
      deps.prlctl.suspend(vm.uuid)
      if (outcome.kind === 'done') recordMarker(base, step, {at: deps.now().toISOString(), inputs: outcome.inputs}, deps.stateFile)
      else deps.log(`skipping ${step}: ${outcome.reason}`)
    } catch (error) {
      throw restoreAfter(base, vm, backup, error)
    } finally {
      stopListening()
    }
    deps.bundles.remove(backup)
  }

  const withSlot = async (base: string, step: WinStep, body: () => Promise<void>): Promise<void> => {
    const record: Slot = deps.owner === undefined ? {slot: slotOf(base), vm: base} : {slot: slotOf(base), vm: base, owner: deps.owner}
    if (!deps.slots.take(record)) throw new VmError(`slot ${record.slot} is in use, so ${base} cannot run the ${step} step; stop the clone that holds the slot first`, EXIT.inUse)
    try {
      await body()
    } finally {
      deps.slots.release(record)
    }
  }

  const warmPlanFor = (step: WinStep, {checkout, profile}: ImageRequest): WarmPlan | undefined =>
    step !== 'warm' || checkout === undefined || profile.warm === undefined ? undefined : planWarm(checkout, profile.warm, deps.readSecrets)

  const runStep = async (base: string, name: string, request: ImageRequest): Promise<void> => {
    const step = parseStep(name)
    slotOf(base)
    const definition = definitionFor(step, request, warmPlanFor(step, request))
    if (definition.person && !deps.isTerminal()) throw new VmError(`the ${step} step needs a person at the VM window; run vm image ${step} win from a terminal`, EXIT.unavailable)
    await deps.lockBase(base)(() => withSlot(base, step, () => steppedBase(base, step, definition)))
  }

  const currentInputs = ({checkout, profile}: ImageRequest): Partial<Record<WinStep, StepInputs>> => ({
    provision: provisionInputs(deps.pins),
    isolate: ISOLATE_INPUTS,
    display: {},
    logon: {},
    prompts: {},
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
