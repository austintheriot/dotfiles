import {existsSync, mkdtempSync, statfsSync, writeFileSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join} from 'node:path'

export const CONTRACT_PR = 990001
export type Target = {platform: 'mac' | 'win'}
export type VmResult = {code: number; stdout: Uint8Array; stderr: string}

const VM_ROOT = join(import.meta.dir, '..')
const VM_BIN = join(VM_ROOT, 'bin', 'vm')
const RESERVED_VM = `pr-qa-${CONTRACT_PR}`
const BASE_VM = 'pr-qa-base'
const LEASE_FILE = join(homedir(), '.cache/pr-review/vm-leases', `${RESERVED_VM}.json`)
const MIN_FREE_BYTES = 60 * 1024 ** 3
const MAC_GUEST_LIMIT = 2

export const vmArgs = (verb: string, _target: Target, rest: string[]): string[] => [...verb.split(' '), String(CONTRACT_PR), ...rest]

const contractEnv = (): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value
  return {...env, VM_PROFILE: join(tmpdir(), 'vm-contract-no-profile.json')}
}

export async function runVm(args: string[], options: {stdin?: Uint8Array} = {}): Promise<VmResult> {
  const child = Bun.spawn([VM_BIN, ...args], {
    stdin: options.stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: contractEnv()
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer().then(buffer => new Uint8Array(buffer)), new Response(child.stderr).text(), child.exited])
  return {code, stdout, stderr}
}

export async function runVmThroughHead(args: string[]): Promise<VmResult> {
  const child = Bun.spawn(['/bin/zsh', '-c', 'set -o pipefail; "$@" | head -1', 'zsh', VM_BIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: contractEnv()
  })
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer().then(buffer => new Uint8Array(buffer)), new Response(child.stderr).text(), child.exited])
  return {code, stdout, stderr}
}

const tartRows = (): {name: string; state: string}[] => {
  const listed = Bun.spawnSync(['tart', 'list', '--format', 'json'])
  if (listed.exitCode !== 0) return []
  const rows: unknown = JSON.parse(listed.stdout.toString())
  if (!Array.isArray(rows)) return []
  return rows.flatMap(row => (typeof row?.Name === 'string' ? [{name: row.Name as string, state: String(row.State)}] : []))
}

export const tartHasVm = (prefix: string): boolean => tartRows().some(row => row.name.startsWith(prefix))
export const leaseFileExists = (): boolean => existsSync(LEASE_FILE)

function skipReason(target: Target): string | undefined {
  if (target.platform === 'win') return Bun.which('prlctl') === null ? 'hypervisor missing' : 'base missing'
  if (Bun.which('tart') === null) return 'hypervisor missing'
  if (!Bun.spawnSync(['tart', 'get', BASE_VM]).success) return 'base missing'
  const stats = statfsSync(homedir())
  if (stats.bavail * stats.bsize < MIN_FREE_BYTES) return 'disk below threshold'
  const rows = tartRows()
  if (rows.filter(row => row.state === 'running').length >= MAC_GUEST_LIMIT) return 'mac limit reached'
  if (leaseFileExists() || rows.some(row => row.name === RESERVED_VM)) return `a lease or VM already exists for ${RESERVED_VM}`
  return undefined
}

export function skipUnless(target: Target): string | undefined {
  const reason = skipReason(target)
  if (reason !== undefined && process.env['VM_CONTRACT_REQUIRED'] === '1') throw new Error(`contract suite is required, but: ${reason}`)
  if (reason !== undefined) console.log(`contract suite skipped (${target.platform}): ${reason}`)
  return reason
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
const stopOnSignal = (): void => {
  if (upCount > 0) Bun.spawnSync([VM_BIN, 'down', String(CONTRACT_PR)], {env: contractEnv()})
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopOnSignal()
    process.exit(1)
  })
}

export async function bringUp(target: Target): Promise<void> {
  upCount += 1
  const result = await runVm(vmArgs('up', target, ['--headless', makeWorktree()]))
  if (result.code !== 0) throw new Error(`vm up exited ${result.code}: ${result.stderr}`)
}

export async function bringDown(target: Target): Promise<void> {
  const result = await runVm(vmArgs('down', target, []))
  upCount -= 1
  if (result.code !== 0) throw new Error(`vm down exited ${result.code}: ${result.stderr}`)
}

export async function withVm<Result>(target: Target, body: () => Promise<Result>): Promise<Result> {
  try {
    await bringUp(target)
    return await body()
  } finally {
    await bringDown(target)
  }
}
