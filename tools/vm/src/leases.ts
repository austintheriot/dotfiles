import {randomUUID} from 'node:crypto'
import {mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {LEASE_DIR, EXIT} from './config'
import {
  checkVmOwner,
  claimVm,
  findOwner,
  leaseId,
  parseProcessTable,
  parseStoredLease,
  planReclaim,
  sameVmId,
  shouldRelease,
  staleLeases,
  staleNotices,
  withOwner,
  type Lease,
  type LeaseRequest,
  type Owner,
  type Proc,
  type StoredLease
} from './lease'
import {vmName, type VmId} from './naming'
import type {IHypervisor} from './platform/types'
import type {HypervisorVm} from './vm-types'
import {errorText, VmError} from './errors'
import {output, warn} from './proc'

type Env = Record<string, string | undefined>

export const processTable = (): Proc[] => parseProcessTable(output(['/bin/ps', '-A', '-o', 'pid=,ppid=,lstart=,comm='], {env: {LC_ALL: 'C'}}))

const errorCode = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined)
const isMissing = (error: unknown) => errorCode(error) === 'ENOENT'

function leaseFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.json'))
  } catch (error) {
    if (isMissing(error)) return []
    throw new VmError(`could not read the lease directory ${dir}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

// The installed vm can delete a file between the listing and the read, so only a missing file counts as no lease.
// Any other read error throws, because a lease that cannot be read must never count as no lease.
function readLeaseText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (isMissing(error)) return undefined
    throw new VmError(`could not read the lease ${path}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export function readLeases(dir: string): StoredLease[] {
  return leaseFiles(dir).flatMap(file => {
    const text = readLeaseText(join(dir, file))
    return (text === undefined ? undefined : parseStoredLease(file, text)) ?? []
  })
}

// The temp file lives in a sibling directory, because the installed vm reads every entry of the lease
// directory and crashes on one that vanishes or is not a file. The rename replaces the lease in one step.
export function writeLease(dir: string, lease: Lease): StoredLease {
  const tempDir = `${dir}.tmp`
  mkdirSync(dir, {recursive: true})
  mkdirSync(tempDir, {recursive: true})
  const id = leaseId(lease)
  const file = `${vmName(id)}.json`
  const temp = join(tempDir, `${file}.${process.pid}.${randomUUID()}`)
  try {
    writeFileSync(temp, `${JSON.stringify(lease)}\n`)
    renameSync(temp, join(dir, file))
  } catch (error) {
    rmSync(temp, {force: true})
    throw error
  }
  return {file, id, kind: 'known', lease}
}

export function releaseLease(dir: string, checked: StoredLease): void {
  const path = join(dir, checked.file)
  const text = readLeaseText(path)
  const current = text === undefined ? undefined : parseStoredLease(checked.file, text)
  if (shouldRelease(checked, current)) rmSync(path, {force: true})
}

export interface ILeaseStore {
  read(): StoredLease[]
  write(lease: Lease): StoredLease
  // Deletes the file only while it still holds the lease that was checked.
  release(checked: StoredLease): void
}

export const fileLeaseStore = (dir: string, report: (message: string) => void = warn): ILeaseStore => ({
  read: () => readLeases(dir),
  write: lease => {
    if (lease.owner === undefined) report(`no owner found for ${vmName(leaseId(lease))}, so vm up never reclaims it while it runs. Run vm down when done`)
    return writeLease(dir, lease)
  },
  release: checked => releaseLease(dir, checked)
})

export const FILE_LEASES = fileLeaseStore(LEASE_DIR)

// Serializes the commands of this vm on one VM id. The installed vm takes no lock.
export interface ILeaseLock {
  hold<Result>(id: VmId, body: () => Result): Result
}

export type LockClock = {now: () => number; sleep: (ms: number) => void}
export type LockOptions = {pid: number; isAlive: (pid: number) => boolean; clock: LockClock; timeoutMs: number; pollMs: number}

// EPERM means the process exists but belongs to another user.
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === 'EPERM'
  }
}

const SYSTEM_LOCK: LockOptions = {
  pid: process.pid,
  isAlive: processAlive,
  clock: {now: () => Date.now(), sleep: ms => Bun.sleepSync(ms)},
  timeoutMs: 30_000,
  pollMs: 250
}

function lockHolder(lockPath: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(lockPath, 'pid'), 'utf8').trim())
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

function tryTake(lockPath: string, pid: number): boolean {
  try {
    mkdirSync(lockPath)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  }
  try {
    writeFileSync(join(lockPath, 'pid'), `${pid}\n`)
    return true
  } catch (error) {
    rmSync(lockPath, {recursive: true, force: true})
    throw error
  }
}

function lockTimeout(vm: string, lockPath: string, holder: number | undefined): VmError {
  if (holder === undefined) return new VmError(`${vm} is locked, and the lock names no pid. If no vm command runs, remove ${lockPath}`, EXIT.inUse)
  return new VmError(`${vm} is locked by pid ${holder}, which is still running. Retry when it finishes`, EXIT.inUse)
}

// A lock whose pid exited is broken once. A lock with no pid can belong to a command that has not written
// its pid yet, so it is never broken.
function acquire(lockPath: string, vm: string, options: LockOptions): void {
  const deadline = options.clock.now() + options.timeoutMs
  const attempt = (broken: boolean): void => {
    if (tryTake(lockPath, options.pid)) return
    const holder = lockHolder(lockPath)
    if (holder !== undefined && !broken && !options.isAlive(holder)) {
      rmSync(lockPath, {recursive: true, force: true})
      return attempt(true)
    }
    if (options.clock.now() >= deadline) throw lockTimeout(vm, lockPath, holder)
    options.clock.sleep(options.pollMs)
    return attempt(broken)
  }
  attempt(false)
}

// The lock directories live beside the lease directory, because the installed vm crashes on a directory inside it.
export const fileLeaseLock = (lockDir: string, options: LockOptions = SYSTEM_LOCK): ILeaseLock => ({
  hold: (id, body) => {
    const vm = vmName(id)
    const lockPath = join(lockDir, `${vm}.lock`)
    mkdirSync(lockDir, {recursive: true})
    acquire(lockPath, vm, options)
    try {
      return body()
    } finally {
      rmSync(lockPath, {recursive: true, force: true})
    }
  }
})

export const FILE_LOCK = fileLeaseLock(`${LEASE_DIR}.locks`)

export type Caller = {table: Proc[]; owner: Owner | undefined}

export function callerFrom(env: Env, table: Proc[]): Caller {
  const named = env['QA_VM_OWNER_PID']
  return {table, owner: findOwner(table, process.pid, named ? Number(named) : undefined)}
}

export type LeaseShell = {store: ILeaseStore; lock: ILeaseLock; readCaller: (env: Env) => Caller}

export const FILE_SHELL: LeaseShell = {store: FILE_LEASES, lock: FILE_LOCK, readCaller: env => callerFrom(env, processTable())}

export type Report = {note: (message: string) => void; warn: (message: string) => void}

const STDERR: Report = {note: message => console.error(message), warn}

function destroyed(hypervisor: IHypervisor, vm: string): boolean {
  try {
    hypervisor.destroy(vm)
    return true
  } catch {
    return false
  }
}

// Reclaim runs outside the lock of the VM id it takes, so it acts on other ids without their lock.
// The compare-and-delete release keeps a lease that another command wrote in the meantime.
function reclaimAbandoned(vms: HypervisorVm[], leases: StoredLease[], table: Proc[], hypervisor: IHypervisor, store: ILeaseStore, report: Report): void {
  for (const abandoned of planReclaim(vms, leases, table)) {
    hypervisor.stop(abandoned.vm)
    const deleted = destroyed(hypervisor, abandoned.vm)
    if (deleted) leases.filter(stored => sameVmId(stored.id, abandoned.id)).forEach(stored => store.release(stored))
    report.note(deleted ? `reclaimed ${abandoned.vm}: ${abandoned.reason}` : `could not reclaim ${abandoned.vm} (${abandoned.reason})`)
  }
}

// Refuses a VM another live session owns or an occupied VM whose owner exited, and takes the lease under
// the lock of the VM id, so two concurrent ups on one id never both win. The lease is taken before the clone,
// so a concurrent up never mistakes the new clone for an abandoned one.
export function prepareLease(request: LeaseRequest, caller: Caller, hypervisor: IHypervisor, shell: Pick<LeaseShell, 'store' | 'lock'>, report: Report = STDERR): StoredLease {
  const {table, owner} = caller
  const id: VmId = {pr: request.pr, platform: request.platform}
  const {vms, leases, taken} = shell.lock.hold(id, () => {
    const vms = hypervisor.listVms()
    const leases = shell.store.read()
    const claim = claimVm(id, vms, leases, table, owner)
    if (!claim.ok) throw new VmError(`refusing ${vmName(id)}: ${claim.reason}`, claim.refusal === 'stale' ? EXIT.tempFail : EXIT.inUse)
    return {vms, leases, taken: shell.store.write(withOwner(request, owner))}
  })
  reclaimAbandoned(vms, leases, table, hypervisor, shell.store, report)
  staleNotices(staleLeases(vms, leases, table)).forEach(report.warn)
  return taken
}

function checkOrRefuse(id: VmId, env: Env, shell: LeaseShell) {
  try {
    const caller = shell.readCaller(env)
    const leases = shell.store.read()
    return {leases: leases.filter(stored => sameVmId(stored.id, id)), check: checkVmOwner(id, leases, caller.owner, caller.table)}
  } catch (error) {
    throw new VmError(`could not check who owns ${vmName(id)}, so it was left alone: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

// Returns the leases of the VM id it checked, so a caller that holds the lock can release exactly those.
export function guardOwner(id: VmId, env: Env, shell: LeaseShell = FILE_SHELL): StoredLease[] {
  const {leases, check} = checkOrRefuse(id, env, shell)
  if (!check.ok) throw new VmError(`refusing ${vmName(id)}: ${check.reason}`, EXIT.inUse)
  return leases
}
