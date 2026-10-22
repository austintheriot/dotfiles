import {existsSync, mkdtempSync, rmSync, statfsSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {z} from 'zod'
import {dropRootFor, PULL_DIR, videoDir} from '../src/config'
import {HOME, LEASE_DIR} from '../src/host-home'
import {withinBound} from './bound'
import {grantsMediaPerClone} from '../src/image/grants'
import {readBaseImageState} from '../src/image/host-state'
import {MAC_BASE, vmName} from '../src/naming'

export const CONTRACT_PR = 990001
export type Target = {platform: 'mac' | 'win'}
export type VmResult = {code: number; stdout: Uint8Array; stderr: string}

const VM_ROOT = join(import.meta.dir, '..')
const VM_BIN = join(VM_ROOT, 'bin', 'vm')
export const RESERVED_VM = vmName({pr: CONTRACT_PR, platform: 'mac'})
const BASE_VM = MAC_BASE
const LEASE_FILE = join(LEASE_DIR, `${RESERVED_VM}.json`)
const MIN_FREE_BYTES = 60 * 1024 ** 3
const MAC_GUEST_LIMIT = 2

export const vmArgs = (verb: string, target: Target, rest: string[]): string[] => [...verb.split(' '), String(CONTRACT_PR), target.platform, ...rest]

// vm exec, vm pull, and vm record refuse VM_PROFILE (exit 78), because they run outside the agent sandbox. They read
// the default profile instead. Every other verb reads a profile that does not exist, so it uses the defaults.
const UNSANDBOXED_VERBS = ['exec', 'pull', 'record']

const contractEnv = (args: readonly string[]): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && name !== 'VM_PROFILE') env[name] = value
  return UNSANDBOXED_VERBS.includes(args[0] ?? '') ? env : {...env, VM_PROFILE: join(tmpdir(), 'vm-contract-no-profile.json')}
}

export type RunningVm = {signal: (signal: NodeJS.Signals) => void; result: Promise<VmResult>}

function start(command: string[], args: readonly string[], stdin: Uint8Array | 'ignore'): RunningVm {
  const child = Bun.spawn(command, {stdin, stdout: 'pipe', stderr: 'pipe', env: contractEnv(args)})
  const result = Promise.all([
    new Response(child.stdout).arrayBuffer().then(buffer => new Uint8Array(buffer)),
    new Response(child.stderr).text(),
    child.exited
  ]).then(([stdout, stderr, code]) => ({code, stdout, stderr}))
  return {signal: signal => child.kill(signal), result}
}

const collect = (command: string[], args: readonly string[], stdin: Uint8Array | 'ignore'): Promise<VmResult> => start(command, args, stdin).result

export const startVm = (args: string[]): RunningVm => start([VM_BIN, ...args], args, 'ignore')

export const runVm = (args: string[], options: {stdin?: Uint8Array} = {}): Promise<VmResult> => collect([VM_BIN, ...args], args, options.stdin ?? 'ignore')

export const runVmThroughHead = (args: string[]): Promise<VmResult> => collect(['/bin/zsh', '-c', 'set -o pipefail; "$@" | head -1', 'zsh', VM_BIN, ...args], args, 'ignore')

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
export const leaseFileExists = (): boolean => existsSync(LEASE_FILE)

function refuseLeftovers(): void {
  if (leaseFileExists() || tartRows().some(row => row.name === RESERVED_VM))
    throw new Error(`${RESERVED_VM} or its lease is left over from an earlier run. Run: vm down ${CONTRACT_PR} mac`)
}

function skipReason(target: Target): string | undefined {
  if (target.platform === 'win') return 'win contract not implemented'
  if (Bun.which('tart') === null) return 'hypervisor missing'
  if (!Bun.spawnSync(['tart', 'get', BASE_VM]).success) return 'base missing'
  const stats = statfsSync(HOME)
  if (stats.bavail * stats.bsize < MIN_FREE_BYTES) return 'disk below threshold'
  const rows = tartRows()
  if (rows.filter(row => row.state === 'running').length >= MAC_GUEST_LIMIT) return 'mac limit reached'
  return undefined
}

function reportSkip(target: Target, suite: string, reason: string | undefined): string | undefined {
  if (reason !== undefined && process.env['VM_CONTRACT_REQUIRED'] === '1') throw new Error(`${suite} is required, but: ${reason}`)
  if (reason !== undefined) console.log(`${suite} skipped (${target.platform}): ${reason}`)
  return reason
}

export function skipUnless(target: Target): string | undefined {
  if (target.platform === 'mac' && Bun.which('tart') !== null) refuseLeftovers()
  return reportSkip(target, 'contract suite', skipReason(target))
}

// The audio cases need BlackHole parked in the base (vm image audio) and no microphone rows in it (vm image grant
// after microphone access moved to the clone). suiteReason is what
// skipUnless returned, so a skipped suite skips these cases without a second report.
export function skipUnlessAudio(target: Target, suiteReason: string | undefined): string | undefined {
  if (suiteReason !== undefined) return suiteReason
  const {steps} = readBaseImageState(BASE_VM)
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

let upCount = 0
let trackedUp: RunningVm | undefined
const stopOnSignal = (): void => {
  trackedUp?.signal('SIGKILL')
  if (upCount > 0) Bun.spawnSync([VM_BIN, 'down', String(CONTRACT_PR)], {env: contractEnv(['down'])})
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopOnSignal()
    process.exit(1)
  })
}

export async function bringUp(target: Target, upOptions: readonly string[] = []): Promise<void> {
  upCount += 1
  const result = await runVm(vmArgs('up', target, ['--headless', ...upOptions, makeWorktree()]))
  if (result.code !== 0) throw new Error(`vm up exited ${result.code}: ${result.stderr}`)
}

// vm up writes the image summary, and vm pull and vm record write the drop root. Those outlive the VM, so the contract
// run deletes its own. The drop root is outside the agent sandbox, so this cleanup needs an unsandboxed contract run.
function removeRunArtifacts(): void {
  rmSync(join(PULL_DIR, `${RESERVED_VM}-image.txt`), {force: true})
  const dropRoot = dropRootFor(HOME)
  for (const dir of [join(dropRoot, RESERVED_VM), videoDir(RESERVED_VM, dropRoot)]) rmSync(dir, {recursive: true, force: true})
}

export async function bringDown(target: Target): Promise<void> {
  const result = await runVm(vmArgs('down', target, []))
  upCount -= 1
  removeRunArtifacts()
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
  upCount += 1
  try {
    let cloneSeen = false
    for (let poll = 0; poll < CLONE_POLLS && !cloneSeen && finished === undefined; poll++) {
      cloneSeen = tartHasVm(RESERVED_VM)
      if (!cloneSeen) await sleep(CLONE_POLL_MS)
    }
    if (cloneSeen && finished === undefined) up.signal('SIGINT')
    else up.signal('SIGKILL')
    const result = await withinBound(ended, INTERRUPT_BOUND_MS)
    return {cloneSeen, exited: result !== undefined, exitCode: result?.code, stderr: result?.stderr ?? '', vmLeft: tartHasVm(RESERVED_VM), leaseLeft: leaseFileExists()}
  } finally {
    try {
      up.signal('SIGKILL')
      await ended
      trackedUp = undefined
      if (tartHasVm(RESERVED_VM) || leaseFileExists()) await runVm(vmArgs('down', target, []))
    } finally {
      upCount -= 1
      removeRunArtifacts()
      rmSync(worktree, {recursive: true, force: true})
    }
  }
}
