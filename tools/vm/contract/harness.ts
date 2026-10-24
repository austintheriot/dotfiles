import {spawn} from 'node:child_process'
import {existsSync, mkdtempSync, rmSync, statfsSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {z} from 'zod'
import {DISK, parseCapacity, type WinCapacity} from '../src/admission'
import {dropRootFor, PULL_DIR, videoDir} from '../src/config'
import {errorText} from '../src/errors'
import {HOME, LEASE_DIR} from '../src/host-home'
import {withinBound} from './bound'
import {grantsMediaPerClone} from '../src/image/grants'
import {readBaseImageState} from '../src/image/host-state'
import {baseName, MAC_BASE, vmName, type PlatformName} from '../src/naming'
import {enabledPlatformsFor, loadProfile} from '../src/profile'
import {resolveProfilePath} from '../src/profile-core'
import {processTable} from '../src/process-table'
import {FILE_SLOTS, readSlots, SLOT_DIR} from '../src/slots'
import {isolationDecision, LAUNCH_ALLOWANCE} from '../src/platform/win/isolation'
import {networkStatus} from '../src/platform/win/network-check'
import {realPrlctl, type PrlVm} from '../src/platform/win/prlctl'
import {activationSkipReason, runningParallelsVms, secondBaseTakenReason, winSkipReason, type Read, type WinBaseFact} from './win-core'

export const CONTRACT_PR = 990001
export type Target = {platform: PlatformName}
export type VmResult = {code: number; stdout: Uint8Array; stderr: string}

const VM_ROOT = join(import.meta.dir, '..')
const VM_BIN = join(VM_ROOT, 'bin', 'vm')
export const RESERVED_VM: Readonly<Record<PlatformName, string>> = {mac: vmName({pr: CONTRACT_PR, platform: 'mac'}), win: vmName({pr: CONTRACT_PR, platform: 'win'})}
// The slot and isolation refusal cases need a second win clone name. Neither case lets that clone run. 990002 is a
// live probe clone on the development host, so the second name skips it.
export const SECOND_WIN_PR = 990003
export const SECOND_WIN_VM = vmName({pr: SECOND_WIN_PR, platform: 'win'})
export const WIN_BASE = baseName('win', 1)
export const SECOND_WIN_BASE = baseName('win', 2)
const MAC_GUEST_LIMIT = 2
const MAC_MIN_FREE_BYTES = 60 * 1024 ** 3
// Two win clones can exist at once: the reserved clone and the refused second clone.
const WIN_MIN_FREE_BYTES = DISK.thresholdBytes + 2 * DISK.headroomPerCloneBytes.win
const leaseFile = (vm: string): string => join(LEASE_DIR, `${vm}.json`)
// Every name the contract creates, deletes, or downs. Nothing else on the host is touched.
export const RESERVED_NAMES: readonly string[] = [RESERVED_VM.mac, RESERVED_VM.win, SECOND_WIN_VM, SECOND_WIN_BASE]

export const vmArgs = (verb: string, target: Target, rest: string[]): string[] => [...verb.split(' '), String(CONTRACT_PR), target.platform, ...rest]

// vm exec, vm pull, and vm record refuse VM_PROFILE (exit 78), because they run outside the agent sandbox. They read
// the default profile instead. Every other verb reads a profile the contract writes: the mac cases read none, so they
// use the defaults, and the win cases read one that enables win with no license, so win admits one clone on slot 1.
const UNSANDBOXED_VERBS = ['exec', 'pull', 'record']
export type ContractProfile = 'none' | 'win' | 'win-two-slots'
const PROFILE_DIR = mkdtempSync(join(tmpdir(), 'vm-contract-profile-'))
const PROFILE_PATHS: Readonly<Record<ContractProfile, string>> = {
  none: join(PROFILE_DIR, 'none.json'),
  win: join(PROFILE_DIR, 'win.json'),
  'win-two-slots': join(PROFILE_DIR, 'win-two-slots.json')
}
writeFileSync(PROFILE_PATHS.win, JSON.stringify({version: 1, platforms: {mac: {}, win: {licenses: 0}}}))
writeFileSync(PROFILE_PATHS['win-two-slots'], JSON.stringify({version: 1, platforms: {mac: {}, win: {licenses: 2}}}))

const defaultProfileFor = (args: readonly string[]): ContractProfile => (args.includes('win') ? 'win' : 'none')

const contractEnv = (args: readonly string[], profile: ContractProfile): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && name !== 'VM_PROFILE') env[name] = value
  return UNSANDBOXED_VERBS.includes(args[0] ?? '') ? env : {...env, VM_PROFILE: PROFILE_PATHS[profile]}
}

export type RunningVm = {signal: (signal: NodeJS.Signals) => void; result: Promise<VmResult>}
export type RunOptions = {stdin?: Uint8Array; profile?: ContractProfile}

function start(command: string[], args: readonly string[], stdin: Uint8Array | 'ignore', profile: ContractProfile): RunningVm {
  const child = Bun.spawn(command, {stdin, stdout: 'pipe', stderr: 'pipe', env: contractEnv(args, profile)})
  const result = Promise.all([
    new Response(child.stdout).arrayBuffer().then(buffer => new Uint8Array(buffer)),
    new Response(child.stderr).text(),
    child.exited
  ]).then(([stdout, stderr, code]) => ({code, stdout, stderr}))
  return {signal: signal => child.kill(signal), result}
}

const collect = (command: string[], args: readonly string[], options: RunOptions): Promise<VmResult> =>
  start(command, args, options.stdin ?? 'ignore', options.profile ?? defaultProfileFor(args)).result

export const startVm = (args: string[], options: RunOptions = {}): RunningVm => start([VM_BIN, ...args], args, options.stdin ?? 'ignore', options.profile ?? defaultProfileFor(args))

export const runVm = (args: string[], options: RunOptions = {}): Promise<VmResult> => collect([VM_BIN, ...args], args, options)

// The pipeline runs in its own process group, so a kill on expiry reaches vm as well as zsh and head.
export function startVmThroughHead(args: string[]): RunningVm {
  const child = spawn('/bin/zsh', ['-c', 'set -o pipefail; "$@" | head -1', 'zsh', VM_BIN, ...args], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: contractEnv(args, defaultProfileFor(args))
  })
  const chunks = {stdout: [] as Buffer[], stderr: [] as Buffer[]}
  child.stdout.on('data', (chunk: Buffer) => chunks.stdout.push(chunk))
  child.stderr.on('data', (chunk: Buffer) => chunks.stderr.push(chunk))
  const result = new Promise<VmResult>(resolve => {
    child.on('close', (code, signal) =>
      resolve({code: code ?? (signal === null ? 1 : 128), stdout: new Uint8Array(Buffer.concat(chunks.stdout)), stderr: Buffer.concat(chunks.stderr).toString()})
    )
  })
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }
  return {signal: signalGroup, result}
}

export const runVmThroughHead = (args: string[]): Promise<VmResult> => startVmThroughHead(args).result

// A long-lived vm command that the case talks to over stdin and stdout, such as vm browser.
export type PipedVm = {write: (text: string) => void; end: () => void; lines: () => Promise<string | undefined>; stderr: Promise<string>; exited: Promise<number>; kill: () => void}

export function startVmPiped(args: string[]): PipedVm {
  const child = Bun.spawn([VM_BIN, ...args], {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: contractEnv(args, defaultProfileFor(args))})
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  const buffered = {text: ''}
  const lines = async (): Promise<string | undefined> => {
    for (;;) {
      const newline = buffered.text.indexOf('\n')
      if (newline >= 0) {
        const line = buffered.text.slice(0, newline)
        buffered.text = buffered.text.slice(newline + 1)
        return line
      }
      const {value, done} = await reader.read()
      if (done) return undefined
      buffered.text += decoder.decode(value, {stream: true})
    }
  }
  return {
    write: text => {
      child.stdin.write(text)
      void child.stdin.flush()
    },
    end: () => void child.stdin.end(),
    lines,
    stderr: new Response(child.stderr).text(),
    exited: child.exited,
    kill: () => child.kill('SIGKILL')
  }
}

const TartList = z.array(z.object({Name: z.string(), State: z.string()}))

const tartRows = (): {name: string; state: string}[] => {
  const listed = Bun.spawnSync(['tart', 'list', '--format', 'json'])
  if (listed.exitCode !== 0) throw new Error(`tart list exited ${listed.exitCode}: ${listed.stderr.toString().trim()}`)
  let json: unknown
  try {
    json = JSON.parse(listed.stdout.toString())
  } catch {
    throw new Error(`tart list printed output that is not JSON: ${listed.stdout.toString().slice(0, 200)}`)
  }
  const parsed = TartList.safeParse(json)
  if (!parsed.success) throw new Error(`tart list returned an unexpected shape: ${parsed.error.issues[0]?.message ?? 'unknown'}`)
  return parsed.data.map(row => ({name: row.Name, state: row.State}))
}

export const tartHasVm = (prefix: string): boolean => tartRows().some(row => row.name.startsWith(prefix))
export const parallelsVm = (name: string): PrlVm | undefined => realPrlctl.list().find(vm => vm.name === name)

function guarded<Value>(read: () => Value): Read<Value> {
  try {
    return {ok: true, value: read()}
  } catch (error) {
    return {ok: false, reason: errorText(error)}
  }
}
export const leaseFileExists = (target: Target): boolean => existsSync(leaseFile(RESERVED_VM[target.platform]))
export const secondLeaseFileExists = (): boolean => existsSync(leaseFile(SECOND_WIN_VM))

function refuseMacLeftovers(): void {
  if (leaseFileExists({platform: 'mac'}) || tartRows().some(row => row.name === RESERVED_VM.mac))
    throw new Error(`${RESERVED_VM.mac} or its lease is left over from an earlier run. Run: vm down ${CONTRACT_PR} mac`)
}

// A leftover clone stops the run. A prlctl list that fails is a named skip instead, so the file still loads.
function winLeftoverSkip(): string | undefined {
  const listed = guarded(() => realPrlctl.list())
  if (!listed.ok) return `Parallels unreadable: prlctl list failed: ${listed.reason}`
  for (const [pr, vm] of [
    [CONTRACT_PR, RESERVED_VM.win],
    [SECOND_WIN_PR, SECOND_WIN_VM]
  ] as const) {
    if (existsSync(leaseFile(vm)) || listed.value.some(entry => entry.name === vm)) throw new Error(`${vm} or its lease is left over from an earlier run. Run: vm down ${pr} win`)
  }
  return undefined
}

function macSkipReason(): string | undefined {
  if (Bun.which('tart') === null) return 'hypervisor missing'
  if (!Bun.spawnSync(['tart', 'get', MAC_BASE]).success) return 'base missing'
  if (hostFreeBytes() < MAC_MIN_FREE_BYTES) return 'disk below threshold'
  const rows = tartRows()
  if (rows.filter(row => row.state === 'running').length >= MAC_GUEST_LIMIT) return 'mac limit reached'
  return undefined
}

export function hostFreeBytes(): number {
  const stats = statfsSync(HOME)
  return stats.bavail * stats.bsize
}

const DEFAULT_PROFILE_PATH = resolveProfilePath({}, HOME)

function readWinBase(): WinBaseFact {
  const base = guarded(() => parallelsVm(WIN_BASE))
  if (!base.ok) return {kind: 'unreadable', reason: `prlctl list failed: ${base.reason}`}
  if (base.value === undefined) return {kind: 'missing'}
  const found = base.value
  const provisioned = guarded(() => readBaseImageState(WIN_BASE).steps['provision'] !== undefined)
  if (!provisioned.ok) return {kind: 'unreadable', reason: `the image state of ${WIN_BASE} could not be read: ${provisioned.reason}`}
  const isolation = guarded(() => isolationDecision(realPrlctl.sharing(found.uuid), LAUNCH_ALLOWANCE))
  if (!isolation.ok) return {kind: 'unreadable', reason: `the sharing of ${WIN_BASE} could not be read: ${isolation.reason}`}
  return {kind: 'present', state: found.state, provisioned: provisioned.value, isolation: isolation.value}
}

function winSuiteReason(): string | undefined {
  const parallels = Bun.which('prlctl') !== null
  return winSkipReason(
    {
      parallels,
      profile: {path: DEFAULT_PROFILE_PATH, enablesWin: guarded(() => enabledPlatformsFor(DEFAULT_PROFILE_PATH).enabled.includes('win'))},
      base: parallels ? readWinBase() : {kind: 'missing'},
      network: parallels ? networkStatus() : {ready: false, cause: 'not-loaded', reason: 'Parallels is missing'},
      freeBytes: hostFreeBytes(),
      minFreeBytes: WIN_MIN_FREE_BYTES,
      slotHolder: guarded(() => readSlots(SLOT_DIR).find(slot => slot.slot === 1)?.vm)
    },
    WIN_BASE
  )
}

function reportSkip(target: Target, suite: string, reason: string | undefined): string | undefined {
  if (reason !== undefined && process.env['VM_CONTRACT_REQUIRED'] === '1') throw new Error(`${suite} is required, but: ${reason}`)
  if (reason !== undefined) console.log(`${suite} skipped (${target.platform}): ${reason}`)
  return reason
}

export function skipUnless(target: Target): string | undefined {
  if (target.platform === 'mac') {
    if (Bun.which('tart') !== null) refuseMacLeftovers()
    return reportSkip(target, 'contract suite', macSkipReason())
  }
  const leftover = Bun.which('prlctl') === null ? undefined : winLeftoverSkip()
  return reportSkip(target, 'contract suite', leftover ?? winSuiteReason())
}

// The base facts cases read the base and the host only, so they run while isolation or the pf anchor still blocks vm up.
export function skipUnlessWinBase(): string | undefined {
  const reason = (() => {
    if (Bun.which('prlctl') === null) return 'Parallels missing: prlctl is not on PATH; install Parallels Desktop Pro'
    const base = readWinBase()
    if (base.kind === 'missing') return `base missing: ${WIN_BASE} is not registered with Parallels; run vm image build win`
    return base.kind === 'unreadable' ? `base unreadable: ${base.reason}` : undefined
  })()
  return reportSkip({platform: 'win'}, 'contract base facts', reason)
}

// suiteReason is what skipUnless returned for win, so a skipped suite skips these cases without a second report.
export function skipUnlessMacToo(suiteReason: string | undefined): string | undefined {
  if (suiteReason !== undefined) return suiteReason
  if (Bun.which('tart') !== null) refuseMacLeftovers()
  return reportSkip({platform: 'mac'}, 'contract parallel case', macSkipReason())
}

// The activation case needs a license. The capacity comes from the default profile, which says how many the owner holds.
export function skipUnlessLicensed(suiteReason: string | undefined): string | undefined {
  if (suiteReason !== undefined) return suiteReason
  return reportSkip({platform: 'win'}, 'contract activation case', activationSkipReason(defaultWinCapacity()))
}

export function defaultWinCapacity(): WinCapacity {
  try {
    return parseCapacity(loadProfile(DEFAULT_PROFILE_PATH).profile.platforms.win?.licenses ?? 0)
  } catch {
    return {kind: 'unlicensed'}
  }
}

// The isolation case reads these facts right before its copy, not at load, because another session can start a guest
// or build a slot 2 base in between. A reason here ends the case the way a skip does.
export function isolationPreflightReason(copyPath: string): string | undefined {
  const listed = guarded(() => realPrlctl.list())
  if (!listed.ok) return `Parallels unreadable: prlctl list failed: ${listed.reason}`
  const running = runningParallelsVms(listed.value)
  if (running.length > 0) return `win guest running: ${running.join(', ')}; the isolation case runs only while no Parallels guest runs`
  return secondBaseTakenReason(listed.value, SECOND_WIN_BASE, copyPath, existsSync(copyPath))
}

export function skipAtRuntime(suite: string, reason: string): void {
  reportSkip({platform: 'win'}, suite, reason)
}

export type HeldSlot = {release: () => void}

// The isolation case needs vm up on slot 2 with no guest running. A slot 1 file whose owner is this live process holds
// slot 1 the way an image step does: its VM is missing, and admission keeps the slot while the owner lives.
export function holdWinSlotOne(): Read<HeldSlot> {
  const own = processTable().find(row => row.pid === process.pid)
  if (own === undefined) return {ok: false, reason: `pid ${process.pid} is not in the process table`}
  const record = {slot: 1, vm: RESERVED_VM.win, owner: {pid: own.pid, started: own.started}}
  const taken = guarded(() => FILE_SLOTS.take(record))
  if (!taken.ok) return taken
  if (!taken.value) return {ok: false, reason: 'win slot 1 is held by another vm command'}
  return {ok: true, value: {release: () => FILE_SLOTS.release(record)}}
}

// The audio cases need BlackHole parked in the base (vm image audio) and no microphone rows in it (vm image grant
// after microphone access moved to the clone). suiteReason is what
// skipUnless returned, so a skipped suite skips these cases without a second report.
export function skipUnlessAudio(target: Target, suiteReason: string | undefined): string | undefined {
  if (suiteReason !== undefined) return suiteReason
  const {steps} = readBaseImageState(MAC_BASE)
  if (steps['audio'] === undefined) return reportSkip(target, 'contract audio cases', 'base missing audio step')
  return reportSkip(target, 'contract audio cases', grantsMediaPerClone(steps) ? undefined : 'base missing per-clone microphone and camera grant')
}

export function makeWorktree(): string {
  const directory = mkdtempSync(join(tmpdir(), 'vm-contract-wt-'))
  writeFileSync(join(directory, 'README.txt'), 'contract fixture\n')
  const git = (...args: string[]) => Bun.spawnSync(['git', '-C', directory, ...args])
  git('init', '-q')
  git('add', 'README.txt')
  return directory
}

const upCounts: Record<PlatformName, number> = {mac: 0, win: 0}
const secondUps = {count: 0}
const interruptCleanups = new Set<() => void>()
let trackedUp: RunningVm | undefined

// A case that changes host state outside a VM, such as a registered copy of the base, undoes it here on SIGINT too.
export function onInterrupt(cleanup: () => void): () => void {
  interruptCleanups.add(cleanup)
  return () => void interruptCleanups.delete(cleanup)
}

export function downSync(pr: number, platform: PlatformName): void {
  const args = ['down', String(pr), platform]
  Bun.spawnSync([VM_BIN, ...args], {env: contractEnv(args, defaultProfileFor(args))})
}

const stopOnSignal = (): void => {
  trackedUp?.signal('SIGKILL')
  for (const platform of ['mac', 'win'] as const) if (upCounts[platform] > 0) downSync(CONTRACT_PR, platform)
  if (secondUps.count > 0) downSync(SECOND_WIN_PR, 'win')
  for (const cleanup of interruptCleanups) cleanup()
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopOnSignal()
    process.exit(1)
  })
}

// The SIGINT hook downs the second clone while this call runs, so a refusal that does not fire leaves nothing behind.
export async function upSecondWin(profile: ContractProfile): Promise<VmResult> {
  secondUps.count += 1
  try {
    return await runVm(['up', '--headless', String(SECOND_WIN_PR), 'win', makeWorktree()], {profile})
  } finally {
    secondUps.count -= 1
  }
}

export async function downSecondWinIfLeft(): Promise<void> {
  const left = guarded(() => parallelsVm(SECOND_WIN_VM) !== undefined)
  if (!left.ok || left.value || secondLeaseFileExists()) await runVm(['down', String(SECOND_WIN_PR), 'win'])
}

export async function bringUp(target: Target, upOptions: readonly string[] = []): Promise<void> {
  upCounts[target.platform] += 1
  const result = await runVm(vmArgs('up', target, ['--headless', ...upOptions, makeWorktree()]))
  if (result.code !== 0) throw new Error(`vm up exited ${result.code}: ${result.stderr}`)
}

// vm up writes the image summary, and vm pull and vm record write the drop root. Those outlive the VM, so the contract
// run deletes its own. The drop root is outside the agent sandbox, so this cleanup needs an unsandboxed contract run.
function removeRunArtifacts(target: Target): void {
  const vm = RESERVED_VM[target.platform]
  rmSync(join(PULL_DIR, `${vm}-image.txt`), {force: true})
  const dropRoot = dropRootFor(HOME)
  for (const dir of [join(dropRoot, vm), videoDir(vm, dropRoot)]) rmSync(dir, {recursive: true, force: true})
}

export async function bringDown(target: Target): Promise<void> {
  const result = await runVm(vmArgs('down', target, []))
  upCounts[target.platform] -= 1
  removeRunArtifacts(target)
  if (result.code !== 0) throw new Error(`vm down exited ${result.code}: ${result.stderr}`)
}

export async function withVm<Result>(target: Target, body: () => Promise<Result>, upOptions: readonly string[] = []): Promise<Result> {
  let failure: unknown
  try {
    await bringUp(target, upOptions)
    return await body()
  } catch (error) {
    failure = error
    throw error
  } finally {
    try {
      await bringDown(target)
    } catch (downError) {
      if (failure !== undefined) throw new AggregateError([failure, downError], 'the contract body failed, and vm down failed too')
      throw downError
    }
  }
}

export type InterruptedUp = {cloneSeen: boolean; exited: boolean; exitCode: number | undefined; stderr: string; vmLeft: boolean; leaseLeft: boolean}

const CLONE_POLLS = 480
const CLONE_POLL_MS = 250
const INTERRUPT_BOUND_MS = 60_000
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const hasVm = (target: Target): boolean => (target.platform === 'mac' ? tartHasVm(RESERVED_VM.mac) : parallelsVm(RESERVED_VM.win) !== undefined)

// The record of what remains is taken the moment vm up ends, before any cleanup, so the cleanup cannot hide a leak.
export async function interruptUpAfterClone(target: Target): Promise<InterruptedUp> {
  const worktree = makeWorktree()
  const up = startVm(vmArgs('up', target, ['--headless', worktree]))
  let finished: VmResult | undefined
  const ended = up.result.then(result => {
    finished = result
    return result
  })
  trackedUp = up
  upCounts[target.platform] += 1
  try {
    let cloneSeen = false
    for (let poll = 0; poll < CLONE_POLLS && !cloneSeen && finished === undefined; poll++) {
      cloneSeen = hasVm(target)
      if (!cloneSeen) await sleep(CLONE_POLL_MS)
    }
    if (cloneSeen && finished === undefined) up.signal('SIGINT')
    else up.signal('SIGKILL')
    const result = await withinBound(ended, INTERRUPT_BOUND_MS)
    return {cloneSeen, exited: result !== undefined, exitCode: result?.code, stderr: result?.stderr ?? '', vmLeft: hasVm(target), leaseLeft: leaseFileExists(target)}
  } finally {
    try {
      up.signal('SIGKILL')
      await ended
      trackedUp = undefined
      if (hasVm(target) || leaseFileExists(target)) await runVm(vmArgs('down', target, []))
    } finally {
      upCounts[target.platform] -= 1
      removeRunArtifacts(target)
      rmSync(worktree, {recursive: true, force: true})
    }
  }
}
