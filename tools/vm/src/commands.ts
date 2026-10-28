import {randomUUID} from 'node:crypto'
import {detachedCommandText, SHARE_DETACHED_DIR, type CommandBody} from './platform/win/exec-core'
import {shareFor} from './platform/win/share'
import {HOME} from './host-home'
import {existsSync, readdirSync, unlinkSync} from 'node:fs'
import {basename, join, resolve} from 'node:path'
import type {Command} from './args'
import {dropRootFor, EXIT, fontsDir, PULL_DIR, runLogRootFor, VIDEO_DIR} from './config'
import {hardFloorDecision, parseCapacity, slotCount, type WinCapacity} from './admission'
import {baseName, LEGACY_BASE, legacyVmName, PLATFORM_NAMES, recordOutput, vmName, type PlatformName, type StepName, type VmId} from './naming'
import {baseMigration} from './base-migration'
import {planImageBuild} from './image/plan'
import type {StepPolicy} from './image/steps'
import {loadSession} from './image/session-store'
import {DEFAULT_AUDIO, bareVmHint, bareVmLeftBehind, baseState, confirmStopped, legacyLeasesToRelease, renderList, planRestart, resolveVm, restartLease, runStamp, sameVmId, withMic, type Audio, type Lease, type LeaseRequest, type Owner, type StoredLease} from './lease'
import {
  admitRelaunch,
  createLedger,
  FILE_LEASES,
  FILE_SHELL,
  FILE_UP_SHELL,
  guardOwner,
  holdingFonts,
  holdingInbox,
  holdingsOf,
  type Holdings,
  prepareLease,
  type Ledger,
  type LeaseShell,
  type ParallelsHost,
  type Placement,
  type ILeaseStore,
  type UpRequest,
  type UpShell
} from './leases'
import {processTable} from './process-table'
import {isWinPlatform, type ExecIo, type Hypervisors, type IHypervisor, type ImageProfile, type ImageRequest, type IPlatform, type IWinPlatform} from './platform/types'
import type {ExecTarget} from './args'
import {onTeardownSignal, type TeardownSignal} from './signals'
import {FILE_SLOTS, type ISlotStore} from './slots'
import type {Slot} from './admission'
import {describeRelease, releaseSummary, teardownPlan, type Release} from './teardown'
import {applyTeardown, releaseHeld, type TeardownFailure} from './teardown-shell'
import {enabledHypervisors, hypervisorOf, type Registry} from './platform/registry'
import {profileFor, type PlatformProfile, type Profile} from './profile-core'
import {errorText, VmError} from './errors'
import {hostStdinCarriesData, run, shouldDiagnoseNetwork, warn, type Runner, type StdinRequest} from './proc'
import {keptStepDecision} from './recording-core'
import type {GuestSetup, HypervisorVm, OsAction} from './vm-types'
import {screenshotPlan} from './screenshot-core'
import {inboxDir, pullTarget, type CanonicalDir, type FileName} from './host-paths'
import {fontCopies} from './fonts'
import {createFontsDir, createInbox, createRenderDir, dropDir, existingVideoDir, installFontFiles, keptStepDir, pinnedPullRoot, placeRenderedOutput, pruneDrop, removeRenderDir, freshSourcesDir, keepSources, readSource, requireFileName, videoDirName, withInboxFile, writeNoFollow} from './host-files'
import {inputMark} from '../video/recording-state'

type Env = Record<string, string | undefined>

export type UpOptions = {window: boolean; audio: Audio; run?: string}
// Without mic, restart keeps the device the lease records.
export type RestartOptions = {window: boolean; mic?: Audio['mic']}

const guestSetup = (profile: PlatformProfile, freshClone: boolean, audio: Audio): GuestSetup => ({freshClone, mediaOrigins: profile.chrome.mediaOrigins, inputShims: profile.inputShims, audio})

// The editor runs on the host, which has ffmpeg, Chrome, and the fonts the profile names.
function installFonts(vm: string, worktree: string, fonts: PlatformProfile['fonts'], root: string): void {
  createFontsDir(vm, root)
  if (fonts === undefined) return
  try {
    installFontFiles(vm, root, fontCopies(worktree, fonts))
  } catch (error) {
    console.error(`the fonts were not installed from ${worktree}: ${error instanceof Error ? error.message : String(error)}; QA videos fall back to system fonts`)
  }
}

// A VM with no lease left behind no record of its audio, so restart gives it the vm up default. A Windows VM also needs
// its slot, which only the slot record still names.
function restartFallback(id: VmId, vm: string, slots: readonly Slot[]): LeaseRequest {
  if (id.platform === 'mac') return {platform: 'mac', pr: id.pr, audio: DEFAULT_AUDIO}
  const slot = slots.find(record => record.vm === vm)?.slot
  if (slot === undefined) throw new VmError(`${vm} has no lease and no Windows slot record, so vm cannot tell which base it came from. Run vm down ${id.pr} ${id.platform}, then vm up`, EXIT.noInput)
  return {platform: 'win', pr: id.pr, slot, audio: DEFAULT_AUDIO}
}

const placementFor = (platform: IPlatform, winCapacity: WinCapacity): Placement => ({
  capacity: platform.capacity,
  winCapacity,
  base: slot => baseName(platform.name, slot)
})

async function takeLease(vm: string, request: UpRequest, env: Env, hypervisors: Hypervisors, placement: Placement, shell: UpShell, ledger: Ledger): Promise<StoredLease> {
  try {
    return await prepareLease(request, () => shell.readCaller(env).owner, hypervisors, placement, shell, undefined, ledger)
  } catch (error) {
    if (error instanceof VmError) throw error
    throw new VmError(`could not check who owns ${vm}, so it was not replaced: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

// main.ts picks the platform from the command, so a mismatch is a bug in vm, and it must never reach a VM of the other platform.
function requireSamePlatform(platform: PlatformName, id: VmId, verb: string): void {
  if (id.platform !== platform) throw new VmError(`vm ${verb} got a ${id.platform} VM with the ${platform} platform, which is a bug in vm`, EXIT.software)
}

function reportWinImage(platform: IWinPlatform, vm: string, slot: number): void {
  const activated = platform.activation(vm)
  if (activated === undefined) console.error('Windows activation is unknown')
  else if (!activated) console.error('Windows is not activated')
  const versions = platform.imageVersions(baseName('win', slot))
  console.log(`image: ${versions ?? 'unknown: the base has no provision marker'}`)
}

export async function up(
  platform: IPlatform,
  id: VmId,
  worktreeArgument: string,
  options: UpOptions,
  env: Env,
  profile: PlatformProfile,
  shell: UpShell,
  winCapacity: WinCapacity = {kind: 'unlicensed'},
  hypervisors: Hypervisors = hypervisorOf(platform)
): Promise<void> {
  requireSamePlatform(platform.name, id, 'up')
  // The font copy opens its source after a chdir into the pinned fonts directory, so a relative path would resolve there.
  const worktree = resolve(worktreeArgument)
  const vm = vmName(id)
  const {hypervisor} = platform
  if (!existsSync(worktree)) throw new VmError(`no worktree at ${worktree}`, EXIT.usage)
  requireUsableBase(hypervisor, id.platform)
  const ledger = createLedger()
  const release = (held: Holdings): void => warnUnreleased(id, () => releaseHeld(id, hypervisor, held, shell))
  const stopListening = onTeardownSignal(shell.signals, signal => {
    const held = ledger.settle()
    const plan = teardownPlan(held.acquired)
    if (plan.length > 0) console.error(interruptedLine(id, signal, plan))
    release(held)
  })
  const {checkpoint} = shell.signals
  try {
    const taken = await takeLease(vm, {platform: id.platform, pr: id.pr, audio: options.audio, window: options.window, run: options.run}, env, hypervisors, placementFor(platform, winCapacity), shell, ledger)
    await checkpoint()
    const inbox = createInbox(vm, shell.pullDir)
    ledger.record(held => holdingInbox(held, inbox, join(shell.pullDir, vm)))
    await hypervisor.waitForAgent(vm)
    await checkpoint()
    platform.guest.copyCheckout(vm, worktree, profile.worktree.paths)
    const fonts = fontsDir(vm, shell.pullDir)
    ledger.record(held => holdingFonts(held, fonts))
    installFonts(vm, worktree, profile.fonts, shell.pullDir)
    await checkpoint()
    console.log(`${vm} up, worktree copied to ~/wt`)
    platform.guest.prepare(vm, guestSetup(profile, true, options.audio))
    if (isWinPlatform(platform) && taken.kind === 'known' && taken.lease.platform === 'win') reportWinImage(platform, vm, taken.lease.slot)
    await checkpoint()
  } catch (error) {
    // A terminal Ctrl-C reaches the step's child too, so the step fails before the event loop delivers the signal.
    // These turns deliver a signal from the step or from the release while the listeners are still installed,
    // so vm up ends by the signal and not by the step error.
    await checkpoint()
    release(ledger.settle())
    await checkpoint()
    throw error
  } finally {
    stopListening()
  }
}

function refuseOldBase(vms: readonly HypervisorVm[]): void {
  const migration = baseMigration(vms, 'use')
  if (migration.kind === 'refuse')
    throw new VmError(`only the old base name ${LEGACY_BASE} exists. Run vm image build mac, or run this command, then retry:\n${migration.command}`, EXIT.noInput)
}

// A Windows base is per slot, and admission picks the slot later, so the Windows clone refuses a running base itself.
function requireUsableBase(hypervisor: IHypervisor, platform: PlatformName): void {
  if (platform === 'win') return
  const vms = hypervisor.listVms()
  refuseOldBase(vms)
  const base = baseName(platform)
  if (baseState(vms, base) === 'running') throw new VmError(`${base} is running (a vm image step is using it); retry when it stops`, EXIT.inUse)
}

const interruptedLine = (id: VmId, signal: TeardownSignal, plan: readonly Release[]): string =>
  `vm up stopped by ${signal}. Releasing ${releaseSummary(plan)} of ${vmName(id)}. If vm is killed before this ends, run vm down ${id.pr} ${id.platform}`

// A release that fails leaves the VM to vm down, so the warning names that command. The wait for the per-VM lock can fail too, and that warns as well.
function warnUnreleased(id: VmId, release: () => TeardownFailure[]): void {
  const vm = vmName(id)
  const remedy = `Run vm down ${id.pr} ${id.platform}`
  try {
    release().forEach(failure => warn(`could not ${describeRelease(vm, failure.release)} after vm up stopped: ${failure.reason}${failure.release.kind === 'destroy-clone' ? `. ${remedy}` : ''}`))
  } catch (error) {
    warn(`could not delete ${vm} after vm up stopped: ${errorText(error)}. ${remedy}`)
  }
}

function readOwnershipOrRefuse(vm: string, env: Env, hypervisor: IHypervisor, shell: LeaseShell) {
  try {
    return {vms: hypervisor.listVms(), leases: shell.store.read(), caller: shell.readCaller(env)}
  } catch (error) {
    throw new VmError(`could not check who owns ${vm}, so it was left alone: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

type RenewedLease = {owner: Owner | undefined; vm: string; audio: Audio; booted: Lease}

function renewLease(id: VmId, mic: Audio['mic'] | undefined, env: Env, hypervisor: IHypervisor, shell: LeaseShell & {slots: ISlotStore}): RenewedLease {
  const {vms, leases, caller} = readOwnershipOrRefuse(vmName(id), env, hypervisor, shell)
  const plan = planRestart(id, vms, leases, caller.table, caller.owner)
  if (plan.kind === 'missing') {
    const bare = bareVmLeftBehind(id, vms)
    throw new VmError(`${plan.vm} does not exist; run vm up ${id.pr} ${id.platform} <worktree>${bare === undefined ? '' : `. ${bareVmHint(bare)}`}`, EXIT.noInput)
  }
  if (plan.kind === 'refused') throw new VmError(`refusing ${plan.vm}: ${plan.reason}`, EXIT.inUse)
  const booted = restartLease(id, leases, caller.owner, () => restartFallback(id, plan.vm, shell.slots.read()))
  const lease = withMic(booted, mic)
  shell.store.write(lease)
  return {owner: caller.owner, vm: plan.vm, audio: lease.audio, booted}
}

// A restart that never relaunched leaves the VM with its old microphone, so the lease goes back to the audio it booted with.
function restoreBootedAudio(id: VmId, renewed: RenewedLease, shell: LeaseShell): void {
  if (renewed.booted.audio.mic === renewed.audio.mic) return
  try {
    shell.lock.hold(id, () => shell.store.write(renewed.booted))
  } catch (error) {
    warn(`could not restore the microphone ${renewed.booted.audio.mic} in the lease of ${renewed.vm}: ${errorText(error)}`)
  }
}

// The admission lock spans the admission decision, the stop, and the launch, so no vm up takes the guest this restart frees
// for that moment, and a restart of a stopped VM never takes a guest that admission would refuse.
export async function restart(
  platform: IPlatform,
  id: VmId,
  options: RestartOptions,
  env: Env,
  profile: PlatformProfile,
  shell: UpShell,
  winCapacity: WinCapacity = {kind: 'unlicensed'},
  hypervisors: Hypervisors = hypervisorOf(platform)
): Promise<void> {
  requireSamePlatform(platform.name, id, 'restart')
  const {hypervisor} = platform
  const renewed = shell.lock.hold(id, () => renewLease(id, options.mic, env, hypervisor, shell))
  const {owner, vm, audio} = renewed
  try {
    platform.guest.sync(vm)
    await shell.admission(async () => {
      admitRelaunch(id, vm, owner, {capacity: platform.capacity, winCapacity}, hypervisors, shell)
      relaunch(hypervisor, vm, {window: options.window, network: 'isolated', mic: audio.mic})
    })
  } catch (error) {
    restoreBootedAudio(id, renewed, shell)
    throw error
  }
  await hypervisor.waitForAgent(vm)
  console.log(`${vm} restarted, ~/wt kept`)
  platform.guest.prepare(vm, guestSetup(profile, false, audio))
}

function relaunch(hypervisor: IHypervisor, vm: string, launch: Parameters<IHypervisor['launch']>[1]): void {
  const stop = hypervisor.stop(vm)
  const stopped = confirmStopped(vm, hypervisor.listVms(), stop)
  if (!stopped.ok) throw new VmError(`could not restart ${vm}: ${stopped.reason}`, EXIT.unavailable)
  hypervisor.launch(vm, launch)
}

type DownShell = LeaseShell & {slots: ISlotStore; pullDir: string}

const DOWN_SHELL: DownShell = {...FILE_SHELL, slots: FILE_SLOTS, pullDir: PULL_DIR}

// The owner check and the release run under one lock, so no other command of this vm takes the lease between them.
export function down(hypervisor: IHypervisor, id: VmId, env: Env, shell: DownShell = DOWN_SHELL, options: {force: boolean} = {force: false}): void {
  shell.lock.hold(id, () => {
    const {leases: checked, caller, overridden} = guardOwner(id, env, shell, options.force)
    for (const reason of overridden) console.error(`vm: --force: deleting it anyway: ${reason}`)
    const vms = hypervisor.listVms()
    const vm = resolveVm(id, vms)
    const exists = vms.some(entry => entry.name === vm)
    const held = holdingsOf({vm, clone: exists, leases: checked, slots: shell.slots.read().filter(slot => slot.vm === vm), pullDir: shell.pullDir})
    const [failure] = applyTeardown(teardownPlan(held.acquired), {vm, hypervisor, held}, shell)
    if (failure !== undefined) throw new VmError(failure.reason, failure.code)
    if (exists && vm === legacyVmName(id)) legacyLeasesToRelease(id, checked, caller.owner, caller.table).forEach(stored => shell.store.releaseLegacy(stored))
    const bare = exists ? undefined : bareVmLeftBehind(id, vms)
    console.log(exists ? `${vm} deleted` : `${vm} does not exist${bare === undefined ? '' : `. ${bareVmHint(bare)}`}`)
  })
}

type PullRequest = {path: string; name: string; home: string; now: Date; leases: ILeaseStore}

const vmOf = (platform: IPlatform, id: VmId): string => (id.platform === 'mac' ? resolveVm(id, platform.hypervisor.listVms()) : vmName(id))

// A run stamp comes from a lease file on disk, so it passes the same one-component name rule as a pulled file.
function runOf(leases: ILeaseStore, id: VmId): FileName | undefined {
  const found = leases.read().find(entry => entry.kind === 'known' && sameVmId(entry.id, id))
  const run = found?.kind === 'known' ? found.lease.run : undefined
  return run === undefined ? undefined : requireFileName(run)
}

function pull(platform: IPlatform, id: VmId, request: PullRequest): void {
  const {path, home, now, leases} = request
  const name = requireFileName(request.name)
  const vm = vmOf(platform, id)
  const run = runOf(leases, id)
  const target = pullTarget({dropRoot: dropRootFor(home), vm, run, name})
  pruneDrop(home, now)
  writeNoFollow(dropDir(home, vm, run), target.name, hostFd => platform.guest.pull(vm, path, hostFd))
  console.log(target.path)
}

async function screenshot(platform: IPlatform, id: VmId, name: string, home: string, now: Date, leases: ILeaseStore): Promise<void> {
  const plan = screenshotPlan(id.platform, name)
  const vm = vmOf(platform, id)
  const captured = await platform.guest.exec(vm, {commandLine: plan.commandLine, cwd: 'home', stdinPiped: false})
  if (captured.code !== 0) throw new VmError(`vm screenshot: the capture in ${vm} exited ${captured.code}`, EXIT.unavailable)
  pull(platform, id, {path: plan.guestPath, name: plan.fileName, home, now, leases})
}

function push(platform: IPlatform, id: VmId, name: string, to: string | undefined, pullDir: string): void {
  requireFileName(name)
  const vm = vmOf(platform, id)
  console.log(withInboxFile(vm, name, pullDir, file => platform.guest.push(vm, file, to)))
}

// The secret never goes through the share, and the inbox copy is deleted, so the only copy left is the guest's user-only file.
function pushSecret(platform: IPlatform, id: VmId, name: string, pullDir: string): void {
  requireFileName(name)
  const vm = vmOf(platform, id)
  console.log(withInboxFile(vm, name, pullDir, file => platform.guest.pushSecret(vm, file)))
  const inboxed = join(inboxDir(vm, pullDir), name)
  try {
    unlinkSync(inboxed)
  } catch (error) {
    warn(`vm push --secret could not delete the inbox copy ${inboxed}: ${errorText(error)}. Delete it by hand`)
  }
}

export function orderedSegments(files: readonly string[], segmentIndex: IPlatform['recorder']['segmentIndex']): string[] {
  return files
    .flatMap(file => {
      const index = segmentIndex(file)
      return index === undefined ? [] : [{file, index}]
    })
    .sort((left, right) => left.index - right.index)
    .map(segment => segment.file)
}

type RenderTarget = {id: VmId; video: CanonicalDir; step: StepName; vm: string; pullDir: string}

// vm down deletes the fonts and keeps the video directory, so a render after it would change the look without a word.
// vm render runs inside the agent sandbox, so the renderer may open its paths in the agent-writable video directory.
function renderStep(platform: IPlatform, target: RenderTarget, runner: Runner): number {
  const {id, video, step, vm, pullDir} = target
  const dir = keptStepDir(video, step)
  const recording = join(dir, 'recording.json')
  if (!existsSync(recording)) throw new VmError(`no kept sources in ${dir}`, EXIT.noInput)
  const movies = orderedSegments(readdirSync(dir), platform.recorder.segmentIndex).map(file => join(dir, file))
  const output = recordOutput(id, step, pullDir)
  const fonts = fontsDir(vm, pullDir)
  if (!existsSync(fonts)) warn(`the fonts of ${vm} are gone (${fonts}), so the render uses system fonts`)
  const pullRoot = pinnedPullRoot(pullDir)
  const work = createRenderDir(pullRoot, vm)
  try {
    const rendered = join(work, basename(output))
    const result = runner([process.execPath, join(VIDEO_DIR, 'render.ts'), recording, join(dir, 'timeline.jsonl'), fonts, rendered, ...movies], {stdout: 'pipe', stderr: 'inherit'})
    process.stderr.write(result.stdout)
    if (result.code !== 0) {
      throw new VmError(`the render of step ${step} failed (exit ${result.code}). The sources stay in ${dir}. Run vm render ${id.pr} ${id.platform} ${step} to try again`, EXIT.software)
    }
    placeRenderedOutput(rendered, output, pullDir)
  } finally {
    removeRenderDir(pullRoot, work)
  }
  console.log(output)
  return 0
}

function recordStart(platform: IPlatform, vm: string, step: StepName, caption: string, home: string, now: Date): number {
  pruneDrop(home, now)
  dropDir(home, videoDirName(vm))
  return platform.recorder.start(vm, step, caption)
}

function recordStop(platform: IPlatform, id: VmId, vm: string, home: string): number {
  const video = dropDir(home, videoDirName(vm))
  const sources = freshSourcesDir(video)
  const stopped = platform.recorder.stop(vm, (name, fill) => void writeNoFollow(sources, requireFileName(name), fill))
  const decision = keptStepDecision(readSource(sources, requireFileName('recording.json')))
  if (!decision.ok) throw new VmError(`${decision.reason}. The sources stay in ${sources}`, EXIT.dataErr)
  const kept = keepSources(video, decision.step)
  if (stopped.logCount > 0) console.error(`capture stop logs (cause still unknown): ${kept}/stop-*.log`)
  platform.recorder.discard(vm, stopped.guestFiles)
  console.log(kept)
  console.error(`next: vm render ${id.pr} ${id.platform} ${decision.step}`)
  return 0
}

export type CollectedVms = {vms: HypervisorVm[]; allFailed: boolean}

// A platform whose list fails is skipped, so one broken hypervisor does not hide the VMs of the others. An enabled platform
// that this host cannot run counts as failed, with its reason. When every enabled platform fails, the caller reports an error,
// because an empty list would read as "no VMs".
export function collectVms(enabled: readonly PlatformName[], hypervisors: Hypervisors, unavailable: Partial<Record<PlatformName, string>>, warn: (message: string) => void): CollectedVms {
  let failed = 0
  const vms = PLATFORM_NAMES.filter(platform => enabled.includes(platform)).flatMap(platform => {
    const hypervisor = hypervisors[platform]
    try {
      if (hypervisor === undefined) throw new VmError(unavailable[platform] ?? `vm built no ${platform} platform`, EXIT.unavailable)
      return hypervisor.listVms()
    } catch (error) {
      failed += 1
      warn(`${platform} VMs are not listed: ${errorText(error)}`)
      return []
    }
  })
  return {vms, allFailed: enabled.length > 0 && failed === enabled.length}
}

export function listVms(registry: Registry, json: boolean): void {
  const {vms, allFailed} = collectVms(registry.enabled, enabledHypervisors(registry), registry.unavailable, message => console.error(`WARNING: ${message}`))
  if (allFailed) throw new VmError('vm list could not read the VM list of any platform', EXIT.unavailable)
  renderList(vms, FILE_LEASES.read(), FILE_SLOTS.read(), processTable(), json).forEach(line => console.log(line))
}

async function exec(platform: IPlatform, id: VmId, commandLine: string, stdin: StdinRequest): Promise<number> {
  const vm = vmOf(platform, id)
  const result = await platform.guest.exec(vm, {commandLine, cwd: 'checkout', stdinPiped: hostStdinCarriesData(stdin)})
  if (shouldDiagnoseNetwork(result)) {
    const diagnosis = platform.guest.explainExecFailure(vm)
    if (diagnosis !== undefined) console.error(diagnosis)
  }
  return result.code
}

const detachedLogNote = (vm: string, runId: string): string =>
  `detached log on this Mac: ${join(shareFor(vm).hostDir, SHARE_DETACHED_DIR, `${runId}.log`)}. vm down keeps it in ${join(runLogRootFor(HOME), `${vm}-detached`)}/`

const execBody = (commandLine: string, target: Extract<ExecTarget, {platform: 'win'}>): CommandBody =>
  target.script === undefined ? {kind: 'text', text: commandLine} : {kind: 'script', name: target.script.name, args: target.script.args}

// A plain command line runs through the guest exec, as on mac. The admin token and an inbox script exist only on Windows.
async function execOnWin(platform: IPlatform, id: VmId, commandLine: string, target: Extract<ExecTarget, {platform: 'win'}>, stdin: StdinRequest, openExecIo: OpenExecIo): Promise<number> {
  if (target.detach === true) {
    const runId = randomUUID().slice(0, 8)
    const code = await exec(platform, id, detachedCommandText(execBody(commandLine, target), runId), stdin)
    if (code === 0) console.error(detachedLogNote(vmName(id), runId))
    return code
  }
  if (target.token === 'standard' && target.script === undefined) return exec(platform, id, commandLine, stdin)
  if (!isWinPlatform(platform)) throw new VmError(`vm exec got a win VM with the ${platform.name} platform, which is a bug in vm`, EXIT.software)
  const io = await openExecIo(hostStdinCarriesData(stdin))
  try {
    const body = execBody(commandLine, target)
    return await platform.execWin(vmName(id), {body, token: target.token, stdin: io.stdin, stdout: io.stdout, stderr: io.stderr, signal: io.signal})
  } finally {
    io.close()
  }
}

// doctor and list read every enabled platform, and setup-network changes only the host, so none of them runs through one platform's commands.
export type VmCommand = Exclude<Command, {kind: 'doctor'} | {kind: 'list'} | {kind: 'log'} | {kind: 'setup-network'}>

const imageProfile = (profile: PlatformProfile): ImageProfile => ({
  mediaOrigins: profile.chrome.mediaOrigins,
  provisionFiles: profile.provision.files,
  warm: profile.warm,
  worktreePaths: profile.worktree.paths,
  signin: profile.signin,
  keepCookies: profile.session.keepCookies
})

function renameOldBase(hypervisor: IHypervisor): void {
  const vms = hypervisor.listVms()
  const migration = baseMigration(vms, 'build')
  if (migration.kind !== 'rename') return
  if (baseState(vms, migration.from) === 'running')
    throw new VmError(`${migration.from} is running; stop it, then rerun vm image build mac so it can take its new name ${migration.to}`, EXIT.inUse)
  hypervisor.rename(migration.from, migration.to)
  console.log(`renamed ${migration.from} to ${migration.to}`)
}

// Each Windows license is one slot with its own base, so an image change reaches every slot a vm up can pick.
const imageBases = (platform: PlatformName, winCapacity: WinCapacity): string[] =>
  platform === 'mac' ? [baseName('mac')] : Array.from({length: slotCount(winCapacity)}, (_, index) => baseName('win', index + 1))

async function imageBuild(platform: IPlatform, request: ImageRequest, winCapacity: WinCapacity): Promise<void> {
  if (platform.name === 'mac') renameOldBase(platform.hypervisor)
  const {steps} = platform.image
  for (const base of imageBases(platform.name, winCapacity)) {
    if (platform.name === 'win') console.log(`==> ${base}`)
    await platform.image.session(base, request, async session => {
      const facts = session.facts()
      const plan = planImageBuild(steps, facts.markers, facts.inputs, {checkout: facts.checkout, now: new Date()})
      plan.skipped.forEach(skip => console.log(`skipping ${skip.step}: ${skip.reason}`))
      for (const step of plan.run) {
        console.log(`==> vm image ${step}`)
        await session.run(step)
      }
    })
  }
}

async function imageStep(platform: IPlatform, step: string, request: ImageRequest, winCapacity: WinCapacity): Promise<string> {
  if (!platform.image.steps.some(policy => policy.step === step)) throw new VmError(`${platform.name} has no image step ${step}`, EXIT.usage)
  if (platform.name === 'mac') refuseOldBase(platform.hypervisor.listVms())
  const bases = imageBases(platform.name, winCapacity)
  for (const base of bases) await platform.image.runStep(base, step, request)
  return bases.join(', ')
}

type ImageStepKind = Exclude<Extract<Command['kind'], `image-${string}`>, 'image-build'>
const STEP_ARGUMENTS: Record<ImageStepKind, string> = {
  'image-provision': '',
  'image-grant': '',
  'image-audio': '',
  'image-approve': '',
  'image-signin': '',
  'image-warm': ' <checkout>'
}

const isImageStepKind = (kind: string): kind is ImageStepKind => Object.hasOwn(STEP_ARGUMENTS, kind)

// A platform table can name a step that has no vm image verb, and a hint that names it would exit 64.
function nextStepHint(steps: readonly StepPolicy[], step: string, platform: PlatformName): string | undefined {
  const next = steps[steps.findIndex(policy => policy.step === step) + 1]?.step
  if (next === undefined) return undefined
  const kind = `image-${next}`
  return isImageStepKind(kind) ? `vm image ${next} ${platform}${STEP_ARGUMENTS[kind]}` : undefined
}

const imageStepName = (kind: `image-${string}`): string => kind.slice('image-'.length)

export function commandPlatform(command: VmCommand): PlatformName {
  switch (command.kind) {
    case 'up':
    case 'exec':
    case 'pull':
    case 'push':
    case 'screenshot':
    case 'input':
    case 'record-start':
    case 'record-stop':
    case 'render':
    case 'record-mark':
    case 'record-pause':
    case 'record-resume':
    case 'restart':
    case 'down':
    case 'browser':
    case 'session-inject-electron':
      return command.id.platform
    case 'image-build':
    case 'image-provision':
    case 'image-warm':
    case 'image-grant':
    case 'image-approve':
    case 'image-signin':
    case 'image-audio':
      return command.platform
    default:
      return command satisfies never
  }
}

function markInVideo(platform: IPlatform, id: VmId, action: OsAction, actedAt: number): void {
  const event = inputMark(action, actedAt)
  if (event === undefined) return
  try {
    platform.recorder.markInput(vmOf(platform, id), event)
  } catch (error) {
    console.error(`vm: the ${action.kind} happened, but the video will not show it: ${errorText(error)}`)
  }
}

async function performInput(platform: IPlatform, id: VmId, action: OsAction): Promise<number> {
  try {
    return await platform.guest.performOs(vmOf(platform, id), action)
  } catch (error) {
    throw new VmError(`vm: the guest did not perform the ${action.kind}: ${errorText(error)}`, EXIT.unavailable)
  }
}

export function ownedVm(command: VmCommand): VmId | undefined {
  switch (command.kind) {
    case 'exec':
    case 'pull':
    case 'push':
    case 'screenshot':
    case 'input':
    case 'record-start':
    case 'record-stop':
    case 'record-mark':
    case 'record-pause':
    case 'record-resume':
    case 'browser':
    case 'session-inject-electron':
      return command.id
    // up and restart decide ownership through claimVm, which applies the same holder rule, and both refuse an occupied VM
    // with no lease. up also refuses a stale VM, and restart accepts it. down checks the owner itself, inside the lock it holds until the release.
    case 'up':
    case 'restart':
    case 'down':
    case 'render':
    case 'image-build':
    case 'image-provision':
    case 'image-warm':
    case 'image-grant':
    case 'image-approve':
    case 'image-signin':
    case 'image-audio':
      return undefined
    default:
      return command satisfies never
  }
}

function requireHardFloor(freeBytes: () => number, command: string): void {
  const decision = hardFloorDecision(freeBytes(), command)
  if (!decision.ok) throw new VmError(decision.reason, decision.code)
}

// Test seam. freeBytes and home have no default, so a test cannot reach the real statfs or write under the real home.
export type OpenExecIo = (stdinPiped: boolean) => Promise<ExecIo>
export type ExecuteOptions = {
  freeBytes: () => number
  home: string
  parallels: ParallelsHost
  now?: () => Date
  guard?: (id: VmId) => void
  hypervisors?: Hypervisors
  pullDir?: string
  upShell?: UpShell
  runner?: Runner
  openExecIo?: OpenExecIo
}

// Production passes the process stdio. A caller that gives none cannot run an admin or script exec.
const noExecIo: OpenExecIo = async () => {
  throw new VmError('vm exec on win needs the host stdio, and this caller gave none, which is a bug in vm', EXIT.software)
}

export const capacityOf = (profile: Profile): WinCapacity => parseCapacity(profile.platforms.win?.licenses ?? 0)

// Only the commands that set up a VM or the image read the profile, so a bad profile never breaks exec or record.
export async function execute(command: VmCommand, env: Env, loadProfile: () => Profile, platform: IPlatform, options: ExecuteOptions): Promise<number> {
  const {guard = (id: VmId) => guardOwner(id, env), hypervisors = hypervisorOf(platform), pullDir = PULL_DIR, freeBytes, home, now = () => new Date(), runner = run, openExecIo = noExecIo} = options
  if (commandPlatform(command) !== platform.name) throw new VmError(`vm ${command.kind} names ${commandPlatform(command)} and got the ${platform.name} platform, which is a bug in vm`, EXIT.software)
  const upShell = options.upShell ?? {...FILE_UP_SHELL, ...options.parallels, pullDir, freeBytes}
  const owned = ownedVm(command)
  if (owned !== undefined) guard(owned)
  switch (command.kind) {
    case 'up': {
      const profile = loadProfile()
      await up(platform, command.id, command.worktree, {window: command.window, audio: command.audio, run: runStamp(now())}, env, profileFor(profile, platform.name), upShell, capacityOf(profile), hypervisors)
      return 0
    }
    case 'exec':
      requireHardFloor(freeBytes, 'vm exec')
      switch (command.target.platform) {
        case 'mac':
          return exec(platform, command.id, command.commandLine, command.stdin ?? 'auto')
        case 'win':
          return execOnWin(platform, command.id, command.commandLine, command.target, command.stdin ?? 'auto', openExecIo)
        default:
          return command.target satisfies never
      }
    case 'pull':
      pull(platform, command.id, {path: command.path, name: command.name, home, now: now(), leases: upShell.store})
      return 0
    case 'screenshot':
      requireHardFloor(freeBytes, 'vm screenshot')
      await screenshot(platform, command.id, command.name, home, now(), upShell.store)
      return 0
    case 'input': {
      const actedAt = await performInput(platform, command.id, command.action)
      console.log(`acted at ${new Date(actedAt * 1000).toISOString()}`)
      markInVideo(platform, command.id, command.action, actedAt)
      return 0
    }
    case 'push':
      requireHardFloor(freeBytes, 'vm push')
      if (command.secret === true) pushSecret(platform, command.id, command.name, pullDir)
      else push(platform, command.id, command.name, command.to, pullDir)
      return 0
    case 'record-start':
      requireHardFloor(freeBytes, 'vm record start')
      return recordStart(platform, vmOf(platform, command.id), command.step, command.caption, home, now())
    case 'record-stop':
      return recordStop(platform, command.id, vmOf(platform, command.id), home)
    case 'render': {
      const vm = vmOf(platform, command.id)
      return renderStep(platform, {id: command.id, video: existingVideoDir(vm, dropRootFor(home)), step: command.step, vm, pullDir}, runner)
    }
    case 'record-mark':
      return platform.recorder.mark(vmOf(platform, command.id), command.mark, command.text)
    case 'record-pause':
      return platform.recorder.pause(vmOf(platform, command.id), command.reason)
    case 'record-resume':
      return platform.recorder.resume(vmOf(platform, command.id))
    case 'restart': {
      const profile = loadProfile()
      const options = command.mic === undefined ? {window: command.window} : {window: command.window, mic: command.mic}
      await restart(platform, command.id, options, env, profileFor(profile, platform.name), upShell, capacityOf(profile), hypervisors)
      return 0
    }
    case 'down':
      down(platform.hypervisor, command.id, env, DOWN_SHELL, {force: command.force})
      return 0
    case 'browser':
      return platform.guest.browser(vmOf(platform, command.id))
    case 'image-build': {
      const profile = loadProfile()
      await imageBuild(platform, {checkout: command.checkout, profile: imageProfile(profileFor(profile, platform.name))}, capacityOf(profile))
      return 0
    }
    case 'image-provision': {
      const profile = loadProfile()
      const base = await imageStep(platform, imageStepName(command.kind), {checkout: undefined, profile: imageProfile(profileFor(profile, platform.name))}, capacityOf(profile))
      const hint = nextStepHint(platform.image.steps, imageStepName(command.kind), platform.name)
      console.log(hint === undefined ? `provisioned ${base}` : `provisioned ${base}. Next: ${hint}`)
      return 0
    }
    case 'image-grant':
    case 'image-audio':
    case 'image-approve':
    case 'image-signin': {
      const profile = loadProfile()
      await imageStep(platform, imageStepName(command.kind), {checkout: undefined, profile: imageProfile(profileFor(profile, platform.name))}, capacityOf(profile))
      return 0
    }
    case 'image-warm': {
      const raw = loadProfile()
      const profile = profileFor(raw, platform.name)
      if (profile.warm === undefined) throw new VmError(`the vm profile defines no warm step for ${platform.name}, so there is nothing to warm`, EXIT.config)
      const base = await imageStep(platform, imageStepName(command.kind), {checkout: command.checkout, profile: imageProfile(profile)}, capacityOf(raw))
      console.log(`warmed ${base}`)
      return 0
    }
    case 'session-inject-electron': {
      const stored = loadSession()
      if (stored.kind === 'missing') throw new VmError('no stored Google session: run vm image signin mac', EXIT.noInput)
      if (stored.kind === 'invalid') throw new VmError(`stored Google session not usable: ${stored.reason}. Run vm image signin mac`, EXIT.noInput)
      platform.guest.injectSession(vmOf(platform, command.id), stored.record.cookies, {port: command.port, url: command.url})
      console.log(`wrote ${stored.record.cookies.length} Google cookies into the Electron app on port ${command.port}`)
      return 0
    }
    default:
      return command satisfies never
  }
}
