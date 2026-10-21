import {copyFileSync, existsSync, mkdirSync, readdirSync, rmSync} from 'node:fs'
import {basename, join} from 'node:path'
import type {Command} from './args'
import {EXIT, fontsDir, PULL_DIR, VIDEO_DIR, videoDir} from './config'
import {LEGACY_BASE, vmName} from './naming'
import {loadSession} from './image/session-store'
import {baseState, confirmStopped, describeVms, formatVmList, planRestart, qaVms} from './lease'
import {prepareLease, processTable, readLeases, readOwnership, releaseLease, takeLease} from './leases'
import type {IHypervisor, IPlatform} from './platform/types'
import type {Profile} from './profile-core'
import {errorText, VmError} from './errors'
import {hostStdinCarriesData, run, shouldDiagnoseNetwork, warn} from './proc'
import {readRecordingStep} from './recording-step'
import type {GuestSetup} from './vm-types'
import {fontCopies} from './fonts'

type Env = Record<string, string | undefined>

const guestSetup = (profile: Profile, freshClone: boolean): GuestSetup => ({freshClone, mediaOrigins: profile.chrome.mediaOrigins, inputShims: profile.inputShims})

// The editor runs on the host, which has ffmpeg, Chrome, and the fonts the profile names.
function installFonts(vm: string, worktree: string, fonts: Profile['fonts']): void {
  const dir = fontsDir(vm)
  rmSync(dir, {recursive: true, force: true})
  mkdirSync(dir, {recursive: true})
  if (fonts === undefined) return
  try {
    fontCopies(worktree, dir, fonts).forEach(copy => copyFileSync(copy.from, copy.to))
  } catch {
    console.error(`the fonts the vm profile names are not in ${worktree}; QA videos fall back to system fonts`)
  }
}

export function replaceOldClone(hypervisor: IHypervisor, vm: string, release: (vm: string) => void, report: (message: string) => void = warn): void {
  try {
    hypervisor.destroy(vm)
  } catch (error) {
    const refusal = new VmError(errorText(error), EXIT.unavailable, {cause: error})
    try {
      release(vm)
    } catch (releaseError) {
      report(`could not release the lease on ${vm} after its delete failed: ${errorText(releaseError)}`)
    }
    throw refusal
  }
}

// The root exists only so a test can point at a temp dir. Production always deletes under PULL_DIR.
export const removeFonts =(vm: string, root: string = PULL_DIR): void => rmSync(fontsDir(vm, root), {recursive: true, force: true})

export function destroyAfterFailedBoot(hypervisor: IHypervisor, vm: string, report: (message: string) => void = warn): void {
  try {
    hypervisor.destroy(vm)
  } catch (error) {
    report(`could not delete ${vm} after its boot failed: ${errorText(error)}`)
  }
}

function up(platform: IPlatform, pr: number, worktree: string, window: boolean, env: Env, profile: Profile): void {
  const vm = vmName({pr, platform: 'mac'})
  const {hypervisor} = platform
  if (!existsSync(worktree)) throw new VmError(`no worktree at ${worktree}`, EXIT.usage)
  if (baseState(hypervisor.listVms(), LEGACY_BASE) === 'running') throw new VmError(`${LEGACY_BASE} is running (a vm image step is using it); retry when it stops`, EXIT.inUse)
  try {
    prepareLease(vm, readOwnership(env, hypervisor), hypervisor)
  } catch (error) {
    if (error instanceof VmError) throw error
    throw new VmError(`could not check who owns ${vm}, so it was not replaced: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
  replaceOldClone(hypervisor, vm, releaseLease)
  hypervisor.clone(LEGACY_BASE, vm)
  try {
    hypervisor.start(vm, {window, network: 'isolated'})
  } catch (error) {
    destroyAfterFailedBoot(hypervisor, vm)
    releaseLease(vm)
    throw error
  }
  platform.guest.copyCheckout(vm, worktree, profile.worktree.paths)
  installFonts(vm, worktree, profile.fonts)
  console.log(`${vm} up, worktree copied to ~/wt`)
  platform.guest.prepare(vm, guestSetup(profile, true))
}

function readOwnershipOrRefuse(vm: string, env: Env, hypervisor: IHypervisor): ReturnType<typeof readOwnership> {
  try {
    return readOwnership(env, hypervisor)
  } catch (error) {
    throw new VmError(`could not check who owns ${vm}, so it was left alone: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

function restart(platform: IPlatform, pr: number, window: boolean, env: Env, profile: Profile): void {
  const vm = vmName({pr, platform: 'mac'})
  const {hypervisor} = platform
  const {vms, leases, table, owner} = readOwnershipOrRefuse(vm, env, hypervisor)
  const plan = planRestart(vm, vms, leases, table, owner)
  if (plan.kind === 'missing') throw new VmError(`${vm} does not exist; run vm up ${pr} <worktree>`, EXIT.noInput)
  if (plan.kind === 'refused') throw new VmError(`refusing ${vm}: ${plan.reason}`, EXIT.inUse)
  takeLease(vm, owner)
  platform.guest.sync(vm)
  const stop = hypervisor.stop(vm)
  const stopped = confirmStopped(vm, qaVms(hypervisor.listVms()), stop)
  if (!stopped.ok) throw new VmError(`could not restart ${vm}: ${stopped.reason}`, EXIT.unavailable)
  hypervisor.start(vm, {window, network: 'isolated'})
  console.log(`${vm} restarted, ~/wt kept`)
  platform.guest.prepare(vm, guestSetup(profile, false))
}

type DownShell = {releaseLease: (vm: string) => void; removeFonts: (vm: string) => void}

const DOWN_SHELL: DownShell = {releaseLease, removeFonts}

export function down(hypervisor: IHypervisor, pr: number, shell: DownShell = DOWN_SHELL): void {
  const vm = vmName({pr, platform: 'mac'})
  if (!hypervisor.listVms().some(entry => entry.name === vm)) {
    shell.releaseLease(vm)
    shell.removeFonts(vm)
    console.log(`${vm} does not exist`)
    return
  }
  hypervisor.stop(vm)
  hypervisor.destroy(vm)
  shell.releaseLease(vm)
  shell.removeFonts(vm)
  console.log(`${vm} deleted`)
}

function pull(platform: IPlatform, pr: number, path: string, to: string | undefined): void {
  const vm = vmName({pr, platform: 'mac'})
  mkdirSync(to ?? PULL_DIR, {recursive: true})
  const target = to === undefined ? join(PULL_DIR, `${vm}-${basename(path)}`) : join(to, basename(path))
  platform.guest.pull(vm, path, target)
  console.log(target)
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

function renderStep(platform: IPlatform, vm: string, dir: string): number {
  const recording = join(dir, 'recording.json')
  if (!existsSync(recording)) throw new VmError(`no kept sources in ${dir}`, EXIT.noInput)
  const movies = orderedSegments(readdirSync(dir), platform.recorder.segmentIndex).map(file => join(dir, file))
  const step = readRecordingStep(recording)
  return run([process.execPath, join(VIDEO_DIR, 'render.ts'), recording, join(dir, 'timeline.jsonl'), fontsDir(vm), join(PULL_DIR, `${vm}-step-${step}.mp4`), ...movies], {
    stdout: 'inherit',
    stderr: 'inherit'
  }).code
}

function list(hypervisor: IHypervisor): void {
  formatVmList(describeVms(qaVms(hypervisor.listVms()), readLeases(), processTable())).forEach(line => console.log(line))
}

async function exec(platform: IPlatform, pr: number, commandLine: string): Promise<number> {
  const vm = vmName({pr, platform: 'mac'})
  const result = await platform.guest.exec(vm, {commandLine, cwd: 'checkout', stdinPiped: hostStdinCarriesData()})
  if (shouldDiagnoseNetwork(result)) {
    const diagnosis = platform.guest.explainExecFailure(vm)
    if (diagnosis !== undefined) console.error(diagnosis)
  }
  return result.code
}

// Only the commands that set up a VM or the image read the profile, so a bad profile never breaks exec or record.
export async function execute(command: Exclude<Command, {kind: 'doctor'}>, env: Env, readProfile: () => Profile, platform: IPlatform): Promise<number> {
  switch (command.kind) {
    case 'up':
      up(platform, command.pr, command.worktree, command.window, env, readProfile())
      return 0
    case 'exec':
      return exec(platform, command.pr, command.commandLine)
    case 'pull':
      pull(platform, command.pr, command.path, command.to)
      return 0
    case 'record-start':
      return platform.recorder.start(vmName({pr: command.pr, platform: 'mac'}), command.step, command.caption)
    case 'record-stop': {
      const vm = vmName({pr: command.pr, platform: 'mac'})
      return renderStep(platform, vm, platform.recorder.stop(vm))
    }
    case 'record-rerender': {
      const vm = vmName({pr: command.pr, platform: 'mac'})
      return renderStep(platform, vm, join(videoDir(vm), `step-${command.step}`))
    }
    case 'record-mark':
      return platform.recorder.mark(vmName({pr: command.pr, platform: 'mac'}), command.mark, command.text)
    case 'record-pause':
      return platform.recorder.pause(vmName({pr: command.pr, platform: 'mac'}), command.reason)
    case 'record-resume':
      return platform.recorder.resume(vmName({pr: command.pr, platform: 'mac'}))
    case 'restart':
      restart(platform, command.pr, command.window, env, readProfile())
      return 0
    case 'down':
      down(platform.hypervisor, command.pr)
      return 0
    case 'browser':
      return platform.guest.browser(vmName({pr: command.pr, platform: 'mac'}))
    case 'list':
      list(platform.hypervisor)
      return 0
    case 'image-build':
      await platform.image.build({checkout: command.checkout, profile: readProfile()})
      return 0
    case 'image-provision':
      await platform.image.runStep('provision', {checkout: undefined, profile: readProfile()})
      console.log(`provisioned ${LEGACY_BASE}. Next: vm image grant`)
      return 0
    case 'image-grant':
      await platform.image.runStep('grant', {checkout: undefined, profile: readProfile()})
      return 0
    case 'image-approve':
      await platform.image.runStep('approve', {checkout: undefined, profile: readProfile()})
      return 0
    case 'image-signin':
      await platform.image.runStep('signin', {checkout: undefined, profile: readProfile()})
      return 0
    case 'image-warm': {
      const profile = readProfile()
      if (profile.warm === undefined) throw new VmError('the vm profile defines no warm step, so there is nothing to warm', EXIT.config)
      await platform.image.runStep('warm', {checkout: command.checkout, profile})
      console.log(`warmed ${LEGACY_BASE}`)
      return 0
    }
    case 'session-inject-electron': {
      const stored = loadSession()
      if (stored.kind === 'missing') throw new VmError('no stored Google session: run vm image signin', EXIT.noInput)
      if (stored.kind === 'invalid') throw new VmError(`stored Google session not usable: ${stored.reason}. Run vm image signin`, EXIT.noInput)
      platform.guest.injectSession(vmName({pr: command.pr, platform: 'mac'}), stored.record.cookies, {port: command.port, url: command.url})
      console.log(`wrote ${stored.record.cookies.length} Google cookies into the Electron app on port ${command.port}`)
      return 0
    }
  }
}
