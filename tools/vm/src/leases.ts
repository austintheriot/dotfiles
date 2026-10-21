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
  prAndPlatform,
  sameVmId,
  shouldRelease,
  staleLeases,
  staleNotices,
  withOwner,
  type Lease,
  type LeaseRequest,
  type Owner,
  type Proc,
  type Reclaim,
  type StoredLease
} from './lease'
import {vmName, type VmId} from './naming'
import type {IHypervisor} from './platform/types'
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
    if (lease.owner === undefined) report(`no owner found for ${vmName(leaseId(lease))}, so vm up never reclaims it while it runs. Run vm down ${prAndPlatform(vmName(leaseId(lease)))} when done`)
    return writeLease(dir, lease)
  },
  release: checked => releaseLease(dir, checked)
})

export const FILE_LEASES = fileLeaseStore(LEASE_DIR)

export type LockAttempt<Result> = {held: true; result: Result} | {held: false}

// Serializes the commands of this vm on one VM id. The installed vm takes no lock.
export interface ILeaseLock {
  // Waits for the lock, and throws a VmError with exit 73 when it stays busy.
  hold<Result>(id: VmId, body: () => Result): Result
  // Never waits: a busy lock gives {held: false} and the body does not run.
  tryHold<Result>(id: VmId, body: () => Result): LockAttempt<Result>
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

const isBusy = (error: unknown) => errorCode(error) === 'ENOTEMPTY' || errorCode(error) === 'EEXIST'

// The pid goes into a temp directory first, and a rename moves it into place. A rename onto an existing,
// non-empty lock fails, so the lock is created in one step and never exists without its pid.
function tryTake(lockPath: string, pid: number): boolean {
  const temp = `${lockPath}.take.${pid}.${randomUUID()}`
  mkdirSync(temp)
  try {
    writeFileSync(join(temp, 'pid'), `${pid}\n`)
    renameSync(temp, lockPath)
    return true
  } catch (error) {
    rmSync(temp, {recursive: true, force: true})
    if (isBusy(error)) return false
    throw error
  }
}

// A rename moves the lock away in one step, so a concurrent rename never lands in a half-removed directory.
function discard(lockPath: string): void {
  const trash = `${lockPath}.trash.${randomUUID()}`
  try {
    renameSync(lockPath, trash)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  rmSync(trash, {recursive: true, force: true})
}

// Only the holder of the break guard removes a lock that names a dead pid, and it reads the pid again under
// the guard, so two breakers never both remove a lock and a fresh lock is never removed.
function breakStale(lockPath: string, deadPid: number): void {
  const guard = `${lockPath}.break`
  try {
    mkdirSync(guard)
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return
    throw error
  }
  try {
    if (lockHolder(lockPath) === deadPid) discard(lockPath)
  } finally {
    rmSync(guard, {recursive: true, force: true})
  }
}

function takeNow(lockPath: string, options: LockOptions): boolean {
  if (tryTake(lockPath, options.pid)) return true
  const holder = lockHolder(lockPath)
  if (holder === undefined || options.isAlive(holder)) return false
  breakStale(lockPath, holder)
  return tryTake(lockPath, options.pid)
}

function lockTimeout(vm: string, lockPath: string, options: LockOptions): VmError {
  const holder = lockHolder(lockPath)
  if (holder === undefined) return new VmError(`${vm} is locked, and the lock names no pid. If no vm command runs, remove ${lockPath}`, EXIT.inUse)
  if (options.isAlive(holder)) return new VmError(`${vm} is locked by pid ${holder}, which is still running. Retry when it finishes`, EXIT.inUse)
  return new VmError(`${vm} is locked by pid ${holder}, which exited, and another vm command holds ${lockPath}.break. If no vm command runs, remove it`, EXIT.inUse)
}

function acquire(lockPath: string, vm: string, options: LockOptions): void {
  const deadline = options.clock.now() + options.timeoutMs
  const attempt = (): void => {
    if (takeNow(lockPath, options)) return
    if (options.clock.now() >= deadline) throw lockTimeout(vm, lockPath, options)
    options.clock.sleep(options.pollMs)
    attempt()
  }
  attempt()
}

// Removes the lock only while it names this process, so a lock that another command took is never removed.
function letGo(lockPath: string, pid: number): void {
  if (lockHolder(lockPath) === pid) discard(lockPath)
}

function holding<Result>(lockPath: string, pid: number, body: () => Result): Result {
  try {
    return body()
  } finally {
    letGo(lockPath, pid)
  }
}

// The lock directories live beside the lease directory, because the installed vm crashes on a directory inside it.
export function fileLeaseLock(lockDir: string, options: LockOptions = SYSTEM_LOCK): ILeaseLock {
  const lockPathOf = (id: VmId) => {
    mkdirSync(lockDir, {recursive: true})
    return join(lockDir, `${vmName(id)}.lock`)
  }
  return {
    hold: (id, body) => {
      const lockPath = lockPathOf(id)
      acquire(lockPath, vmName(id), options)
      return holding(lockPath, options.pid, body)
    },
    tryHold: (id, body) => {
      const lockPath = lockPathOf(id)
      return takeNow(lockPath, options) ? {held: true, result: holding(lockPath, options.pid, body)} : {held: false}
    }
  }
}

export const FILE_LOCK = fileLeaseLock(`${LEASE_DIR}.locks`)

export type Caller = {table: Proc[]; owner: Owner | undefined}

export function callerFrom(env: Env, table: Proc[]): Caller {
  const named = env['QA_VM_OWNER_PID']
  return {table, owner: findOwner(table, process.pid, named ? Number(named) : undefined)}
}

export type LeaseShell = {store: ILeaseStore; lock: ILeaseLock; readTable: () => Proc[]; readCaller: (env: Env) => Caller}

export const FILE_SHELL: LeaseShell = {store: FILE_LEASES, lock: FILE_LOCK, readTable: processTable, readCaller: env => callerFrom(env, processTable())}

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

type ReclaimShell = Pick<LeaseShell, 'store' | 'lock' | 'readTable'>

// Runs under the lock of the candidate's VM id, on a fresh read, because another up can take and boot that VM
// after the first snapshot. The lease the caller took is never released here, even when its own old clone goes.
function reclaimFresh(candidate: Reclaim, keep: StoredLease, hypervisor: IHypervisor, shell: ReclaimShell, report: Report): void {
  const leases = shell.store.read()
  const fresh = planReclaim(hypervisor.listVms(), leases, shell.readTable()).find(entry => entry.vm === candidate.vm)
  if (fresh === undefined) return
  hypervisor.stop(fresh.vm)
  const deleted = destroyed(hypervisor, fresh.vm)
  if (deleted) leases.filter(stored => sameVmId(stored.id, fresh.id) && stored.file !== keep.file).forEach(stored => shell.store.release(stored))
  report.note(deleted ? `reclaimed ${fresh.vm}: ${fresh.reason}` : `could not reclaim ${fresh.vm} (${fresh.reason})`)
}

// The caller's own lock is released before this loop, so no command holds two locks and no deadlock is possible.
function reclaimAbandoned(candidates: Reclaim[], keep: StoredLease, hypervisor: IHypervisor, shell: ReclaimShell, report: Report): void {
  for (const candidate of candidates) {
    const attempt = shell.lock.tryHold(candidate.id, () => reclaimFresh(candidate, keep, hypervisor, shell, report))
    if (!attempt.held) report.note(`left ${candidate.vm} alone: another vm command holds its lock`)
  }
}

// Refuses a VM another live session owns or an occupied VM whose owner exited, and takes the lease under
// the lock of the VM id, so two concurrent ups on one id never both win. The lease is taken before the clone,
// so a concurrent up never mistakes the new clone for an abandoned one.
export function prepareLease(request: LeaseRequest, caller: Caller, hypervisor: IHypervisor, shell: ReclaimShell, report: Report = STDERR): StoredLease {
  const {table, owner} = caller
  const id: VmId = {pr: request.pr, platform: request.platform}
  const {vms, leases, taken} = shell.lock.hold(id, () => {
    const vms = hypervisor.listVms()
    const leases = shell.store.read()
    const claim = claimVm(id, vms, leases, table, owner)
    if (!claim.ok) throw new VmError(`refusing ${vmName(id)}: ${claim.reason}`, claim.refusal === 'stale' ? EXIT.tempFail : EXIT.inUse)
    return {vms, leases, taken: shell.store.write(withOwner(request, owner))}
  })
  reclaimAbandoned(planReclaim(vms, leases, table), taken, hypervisor, shell, report)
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
