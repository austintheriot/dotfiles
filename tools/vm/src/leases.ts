import {randomUUID} from 'node:crypto'
import {closeSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync} from 'node:fs'
import {basename, join} from 'node:path'
import {admit, hostRunningClones, planSlotRelease, type Admit, type Slot, type WinCapacity} from './admission'
import {holdsGuest, type HostCensus, type ParallelsGuest} from './host-guests-core'
import {createHostGuests} from './host-guests'
import {RECLAIM_LIMIT, VM_LOCK_POLL_MS, VM_LOCK_TIMEOUT_MS} from './admission-budget'
import {withAdmissionLock, type AdmissionLock} from './admission-lock'
import {EXIT, fontsDir, PULL_DIR} from './config'
import {HOME, LEASE_DIR} from './host-home'
import {
  checkVmOwner,
  forceVmOwner,
  claimVm,
  findOwner,
  leaseId,
  parseStoredLease,
  planAbandoned,
  planReclaim,
  prAndPlatform,
  sameVmId,
  shouldRelease,
  shouldReleaseLegacy,
  staleLeases,
  staleNotices,
  withAdmitter,
  withOwner,
  type Audio,
  type Lease,
  type LeaseRequest,
  type Owner,
  type Proc,
  type Reclaim,
  type StoredLease
} from './lease'
import {parseVmName, PLATFORM_NAMES, vmName, type PlatformName, type VmId} from './naming'
import type {Hypervisors, IHypervisor} from './platform/types'
import {errorText, VmError} from './errors'
import {warn} from './proc'
import {processTable} from './process-table'
import {inboxDir} from './host-paths'
import {openSingleLinkFile, presentRealDirectory} from './host-files'
import {PROCESS_SIGNALS, type ISignalHost} from './signals'
import {FILE_SLOTS, type ISlotStore} from './slots'
import {describeRelease, NOTHING_ACQUIRED, teardownPlan, type Acquired} from './teardown'
import {applyTeardown, cloneFailureIn} from './teardown-shell'
import type {Capacity, HypervisorVm} from './vm-types'

type Env = Record<string, string | undefined>

const errorCode = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined)
const isMissing = (error: unknown) => errorCode(error) === 'ENOENT'

// The agent can replace the lease directory with a symlink to a directory that the sandbox hides from it.
function leaseFiles(dir: string): string[] {
  if (!presentRealDirectory(dir)) return []
  try {
    return readdirSync(dir).filter(file => file.endsWith('.json'))
  } catch (error) {
    if (isMissing(error)) return []
    throw new VmError(`could not read the lease directory ${dir}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

// The installed vm can delete a file between the listing and the read, so only a missing file counts as no lease.
// Any other read error throws, because a lease that cannot be read must never count as no lease.
// vm exec, pull, and record read the leases outside the agent sandbox, and the agent can write the lease directory.
function readLeaseText(path: string): string | undefined {
  try {
    const opened = openSingleLinkFile(path)
    if (opened.kind === 'missing') return undefined
    if (opened.kind === 'refused') throw new VmError(`could not read the lease ${path}: ${opened.reason}`, EXIT.unavailable)
    try {
      return readFileSync(opened.fd, 'utf8')
    } finally {
      closeSync(opened.fd)
    }
  } catch (error) {
    if (error instanceof VmError) throw error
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

function releaseWhen(dir: string, checked: StoredLease, allowed: (checked: StoredLease, current: StoredLease | undefined) => boolean): void {
  const path = join(dir, checked.file)
  const text = readLeaseText(path)
  const current = text === undefined ? undefined : parseStoredLease(checked.file, text)
  if (allowed(checked, current)) rmSync(path, {force: true})
}

export const releaseLease = (dir: string, checked: StoredLease): void => releaseWhen(dir, checked, shouldRelease)
export const releaseLegacyLease = (dir: string, checked: StoredLease): void => releaseWhen(dir, checked, shouldReleaseLegacy)

export interface ILeaseStore {
  read(): StoredLease[]
  write(lease: Lease): StoredLease
  // Deletes the file only while it still holds the lease that was checked.
  release(checked: StoredLease): void
  // Deletes the v1 file of a bare VM that was just deleted, while it still holds the lease that was checked.
  releaseLegacy(checked: StoredLease): void
}

export const fileLeaseStore = (dir: string, report: (message: string) => void = warn): ILeaseStore => ({
  read: () => readLeases(dir),
  write: lease => {
    if (lease.owner === undefined && lease.admitter === undefined) report(`no owner found for ${vmName(leaseId(lease))}, so vm up never reclaims it while it runs. Run vm down ${prAndPlatform(vmName(leaseId(lease)))} when done`)
    return writeLease(dir, lease)
  },
  release: checked => releaseLease(dir, checked),
  releaseLegacy: checked => releaseLegacyLease(dir, checked)
})

export const FILE_LEASES = fileLeaseStore(LEASE_DIR)

export type LockAttempt<Result> = {held: true; result: Result} | {held: false}

// Serializes the commands of this vm on one VM id. The installed vm takes no lock.
export interface ILeaseLock {
  // Waits for the lock, and throws a VmError with exit 73 when it stays busy.
  hold<Result>(id: VmId, body: () => Result): Result
  // Never waits: a busy lock gives {held: false} and the body does not run.
  tryHold<Result>(id: VmId, body: () => Result): LockAttempt<Result>
  holdsAny(): boolean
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
  timeoutMs: VM_LOCK_TIMEOUT_MS,
  pollMs: VM_LOCK_POLL_MS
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
  const held = new Set<string>()
  const lockPathOf = (id: VmId) => {
    mkdirSync(lockDir, {recursive: true})
    return join(lockDir, `${vmName(id)}.lock`)
  }
  const tracked = <Result>(lockPath: string, body: () => Result): Result => {
    held.add(lockPath)
    try {
      return holding(lockPath, options.pid, body)
    } finally {
      held.delete(lockPath)
    }
  }
  return {
    hold: (id, body) => {
      const lockPath = lockPathOf(id)
      acquire(lockPath, vmName(id), options)
      return tracked(lockPath, body)
    },
    tryHold: (id, body) => {
      const lockPath = lockPathOf(id)
      return takeNow(lockPath, options) ? {held: true, result: tracked(lockPath, body)} : {held: false}
    },
    holdsAny: () => held.size > 0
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

// What a command holds of one VM, with the records that the compare-and-delete of the slot and the lease checks against.
export type Holdings = {acquired: Acquired; leases: readonly StoredLease[]; slots: readonly Slot[]}

const NOTHING_HELD: Holdings = {acquired: NOTHING_ACQUIRED, leases: [], slots: []}

const holdingLease = (held: Holdings, stored: StoredLease): Holdings => ({...held, acquired: {...held.acquired, lease: true}, leases: [stored]})
const holdingSlot = (held: Holdings, slot: Slot): Holdings => ({...held, acquired: {...held.acquired, slot: slot.slot}, slots: [slot]})
const holdingClone = (held: Holdings): Holdings => ({...held, acquired: {...held.acquired, clone: true}})
export const holdingInbox = (held: Holdings, inbox: string, vmDir: string): Holdings => ({...held, acquired: {...held.acquired, inbox, vmDir}})
export const holdingFonts = (held: Holdings, fonts: string): Holdings => ({...held, acquired: {...held.acquired, fonts}})

// What a VM that this process did not take holds, for vm down and reclaim: the clone when it exists, the inbox, the fonts, the pull directory of the VM, and the given leases and slots.
export function holdingsOf(found: {vm: string; clone: boolean; leases: readonly StoredLease[]; slots: readonly Slot[]; pullDir: string}): Holdings {
  const [firstSlot] = found.slots
  const acquired: Acquired = {...NOTHING_ACQUIRED, clone: found.clone, inbox: inboxDir(found.vm, found.pullDir), fonts: fontsDir(found.vm, found.pullDir), vmDir: join(found.pullDir, found.vm), lease: found.leases.length > 0, ...(firstSlot === undefined ? {} : {slot: firstSlot.slot})}
  return {acquired, leases: found.leases, slots: found.slots}
}

// vm up records each resource as it takes it, so a failure or a signal at any point releases exactly what it holds.
// settle hands the holdings over and forgets them, so the plan never runs twice for one take.
export type Ledger = {record: (change: (held: Holdings) => Holdings) => void; settle: () => Holdings}

export function createLedger(): Ledger {
  const state = {held: NOTHING_HELD}
  return {
    record: change => {
      state.held = change(state.held)
    },
    settle: () => {
      const held = state.held
      state.held = NOTHING_HELD
      return held
    }
  }
}

export type UpRequest = {platform: PlatformName; pr: number; audio: Audio; window: boolean; run?: string | undefined}
export type Placement = {capacity: Capacity; winCapacity?: WinCapacity; base: (slot: number | undefined) => string}
// parallelsGuests lists every Parallels VM on the host, Windows or not, enabled or not, because the macOS guest limit and the disk are the host's.
export type AdmissionShell = Pick<LeaseShell, 'store' | 'lock' | 'readTable'> & {
  admission: AdmissionLock
  slots: ISlotStore
  freeBytes: () => number
  selfPid: number
  pullDir: string
  parallelsGuests: () => ParallelsGuest[]
  clones: CloneDir
}
// The directory the win platform copies clones into, and the store that lists and removes its partial copies.
export type CloneDir = {bundles: {partials(dir: string): string[]; remove(path: string): void}; dir: string}
// main passes these in, so a mac command loads no Windows platform code through the lease shell.
export type ParallelsHost = Pick<AdmissionShell, 'parallelsGuests' | 'clones'>
export type UpShell = LeaseShell & AdmissionShell & {signals: ISignalHost}

// The VM bundles live under the home directory, so its volume is the one a clone fills.
export function hostFreeBytes(): number {
  try {
    const stats = statfsSync(HOME)
    return stats.bavail * stats.bsize
  } catch (error) {
    throw new VmError(`could not read the free disk space under ${HOME}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export const FILE_UP_SHELL: Omit<UpShell, keyof ParallelsHost> = {
  ...FILE_SHELL,
  admission: withAdmissionLock,
  slots: FILE_SLOTS,
  freeBytes: hostFreeBytes,
  selfPid: process.pid,
  pullDir: PULL_DIR,
  signals: PROCESS_SIGNALS
}

type ReclaimShell = Pick<AdmissionShell, 'store' | 'lock' | 'readTable' | 'slots' | 'pullDir'>

const slotRecord = (slot: number, vm: string, owner: Owner | undefined, admitter: Owner | undefined): Slot => ({
  slot,
  vm,
  ...(owner === undefined ? {} : {owner}),
  ...(admitter === undefined ? {} : {admitter})
})

const releaseSlotsOf = (vm: string, slots: ISlotStore): void =>
  slots
    .read()
    .filter(slot => slot.vm === vm)
    .forEach(slot => slots.release(slot))

type Replan = (hypervisor: IHypervisor, leases: StoredLease[], table: Proc[]) => Reclaim[]

const abandonedReservations: Replan = (_hypervisor, leases, table) => planAbandoned(leases, table)
const abandonedVms: Replan = (hypervisor, leases, table) => planReclaim(hypervisor.listVms(), leases, table)

type ReclaimRun = {left: number; unreclaimed: Set<string>}

const newReclaimRun = (): ReclaimRun => ({left: RECLAIM_LIMIT, unreclaimed: new Set()})

// Runs under the lock of the candidate's VM id, on a fresh read, because another vm command can take that VM after the first snapshot.
// A VM that this up cannot remove stays counted as occupied, and the up goes on.
// The credit goes before the fresh read, so a candidate that is already gone still counts, and the fresh lists stay within the budget.
function reclaimFresh(candidate: Reclaim, replan: Replan, hypervisor: IHypervisor, shell: ReclaimShell, run: ReclaimRun, report: Report): void {
  run.left -= 1
  const leases = shell.store.read()
  const fresh = replan(hypervisor, leases, shell.readTable()).find(entry => entry.vm === candidate.vm)
  if (fresh === undefined) return
  const held = abandonedHoldings(fresh, leases, shell)
  const failures = applyTeardown(teardownPlan(held.acquired), {vm: fresh.vm, hypervisor, held}, shell)
  const cloneFailure = cloneFailureIn(failures)
  if (cloneFailure !== undefined) {
    run.unreclaimed.add(fresh.vm)
    report.note(`could not reclaim ${fresh.vm} (${fresh.reason}): ${cloneFailure.reason}`)
    return
  }
  failures.forEach(failure => report.warn(`could not ${describeRelease(fresh.vm, failure.release)} after reclaiming it: ${failure.reason}`))
  report.note(`reclaimed ${fresh.vm}: ${fresh.reason}`)
}

// An abandoned VM holds its clone, its inbox, the leases of its VM id, and on Windows the slot files that name it.
const abandonedHoldings = (fresh: Reclaim, leases: readonly StoredLease[], shell: ReclaimShell): Holdings =>
  holdingsOf({
    vm: fresh.vm,
    clone: true,
    leases: leases.filter(stored => sameVmId(stored.id, fresh.id)),
    slots: fresh.id.platform === 'win' ? shell.slots.read().filter(slot => slot.vm === fresh.vm) : [],
    pullDir: shell.pullDir
  })

// The caller holds no per-VM lock during this loop, so no command holds two per-VM locks and none waits for another.
function reclaimAbandoned(candidates: Reclaim[], replan: Replan, hypervisors: Hypervisors, shell: ReclaimShell, run: ReclaimRun, report: Report): void {
  for (const candidate of candidates) {
    const hypervisor = hypervisors[candidate.id.platform]
    if (hypervisor === undefined) {
      report.note(`left ${candidate.vm} alone: the ${candidate.id.platform} platform is not enabled`)
      continue
    }
    if (run.left <= 0) {
      report.note(`left ${candidate.vm} for the next vm up: this up already tried ${RECLAIM_LIMIT} reclaims`)
      continue
    }
    const attempt = shell.lock.tryHold(candidate.id, () => reclaimFresh(candidate, replan, hypervisor, shell, run, report))
    if (!attempt.held) report.note(`left ${candidate.vm} alone: another vm command holds its lock`)
  }
}

// A slot whose clone is gone holds nothing else, so its plan is the slot release alone.
function reclaimSlots(hypervisor: IHypervisor, shell: ReclaimShell, report: Report): void {
  planSlotRelease(shell.slots.read(), hypervisor.listVms(), shell.readTable()).forEach(({slot, reason}) => {
    const held: Holdings = {acquired: {...NOTHING_ACQUIRED, slot: slot.slot}, leases: [], slots: [slot]}
    const failures = applyTeardown(teardownPlan(held.acquired), {vm: slot.vm, hypervisor, held}, shell)
    failures.forEach(failure => report.warn(`could not ${describeRelease(slot.vm, failure.release)}: ${failure.reason}`))
    if (failures.length === 0) report.note(`released Windows slot ${slot.slot}: ${reason}`)
  })
}

const PARTIAL_NAME = /^(.+)\.pvm\.partial-(\d+)$/

// A copy renames or removes its partial bundle before its process ends, so a partial win clone copy whose process is
// gone is what a crash left behind.
function abandonedPartials(paths: readonly string[], table: readonly Proc[]): {path: string; pid: number}[] {
  return paths.flatMap(path => {
    const match = PARTIAL_NAME.exec(basename(path))
    const parsed = match?.[1] === undefined ? undefined : parseVmName(match[1])
    const pid = Number(match?.[2])
    if (parsed?.kind !== 'current' || parsed.id.platform !== 'win' || table.some(row => row.pid === pid)) return []
    return [{path, pid}]
  })
}

function reclaimPartials(clones: CloneDir, table: readonly Proc[], report: Report): void {
  abandonedPartials(clones.bundles.partials(clones.dir), table).forEach(({path, pid}) => {
    try {
      clones.bundles.remove(path)
      report.note(`removed ${path}: the vm up that copied it, pid ${pid}, exited`)
    } catch (error) {
      report.warn(`could not remove ${path}: ${errorText(error)}`)
    }
  })
}

type PlatformVms = {platform: PlatformName; hypervisor: IHypervisor; vms: HypervisorVm[]}

const enabledVms = (hypervisors: Hypervisors): PlatformVms[] =>
  PLATFORM_NAMES.flatMap(platform => {
    const hypervisor = hypervisors[platform]
    return hypervisor === undefined ? [] : [{platform, hypervisor, vms: hypervisor.listVms()}]
  })

function refuseUnclaimed(id: VmId, vms: HypervisorVm[], leases: StoredLease[], caller: Caller): void {
  const claim = claimVm(id, vms, leases, caller.table, caller.owner)
  if (!claim.ok) throw new VmError(`refusing ${vmName(id)}: ${claim.reason}`, EXIT.inUse)
}

function leaseRequestFor(request: UpRequest, slot: number | undefined): LeaseRequest {
  if (request.platform === 'mac') return {platform: 'mac', pr: request.pr, audio: request.audio, run: request.run}
  if (slot === undefined) throw new VmError(`admission gave pr-qa-${request.pr}-win no slot`, EXIT.unavailable)
  return {platform: 'win', pr: request.pr, slot, audio: request.audio, run: request.run}
}

// The slot and the lease exist before the clone, so a crash at any later step leaves a reservation that names its
// vm up. The next vm up sees that process gone and deletes whatever the crash left.
function reserve(lease: Lease, vm: string, slot: number | undefined, shell: AdmissionShell, ledger: Ledger): void {
  const record = slot === undefined ? undefined : slotRecord(slot, vm, lease.owner, lease.admitter)
  if (record !== undefined && !shell.slots.take(record)) throw new VmError(`refusing ${vm}: another vm command took Windows slot ${record.slot}. Retry`, EXIT.tempFail)
  if (record !== undefined) ledger.record(held => holdingSlot(held, record))
  ledger.record(held => holdingLease(held, shell.store.write(lease)))
}

// Runs inside the per-VM lock and the admission lock that cloneAdmitted holds, so the next vm up sees the host after the teardown.
// A reservation whose VM cannot be deleted stays, so the slot and the lease keep naming the VM until it is gone.
function abandon(vm: string, recoverable: boolean, hypervisor: IHypervisor, ledger: Ledger, shell: AdmissionShell, report: Report): void {
  const held = ledger.settle()
  const failures = applyTeardown(teardownPlan(held.acquired), {vm, hypervisor, held}, shell)
  const remedy = recoverable ? 'The next vm up deletes it' : 'Run vm down for it'
  failures.forEach(failure =>
    report.warn(failure.release.kind === 'destroy-clone' ? `could not delete ${vm} after its admission failed (${failure.reason}). ${remedy}` : `could not ${describeRelease(vm, failure.release)} after its admission failed: ${failure.reason}`)
  )
}

export type AdmissionFacts = Pick<AdmissionShell, 'store' | 'readTable' | 'slots' | 'freeBytes' | 'parallelsGuests'>
type Limits = Pick<Placement, 'capacity' | 'winCapacity'>

// A VM that reclaim could not remove counts as holding a guest, because nothing proves it has given its guest up.
const asOccupied = <Vm extends HypervisorVm>(vms: readonly Vm[], unreclaimed: ReadonlySet<string>): Vm[] =>
  vms.map(entry => (unreclaimed.has(entry.name) && entry.state !== 'missing' ? {...entry, state: 'running'} : entry))

const hostCensus = (hypervisors: Hypervisors, shell: AdmissionFacts): HostCensus => {
  const {mac} = hypervisors
  return createHostGuests({tart: mac === undefined ? undefined : () => mac.listVms(), parallels: shell.parallelsGuests}).census()
}

type TargetVms = {vms: HypervisorVm[]; unreclaimed: ReadonlySet<string>}

function decide(id: VmId, owner: Owner | undefined, limits: Limits, target: TargetVms, hypervisors: Hypervisors, shell: AdmissionFacts, report: Report): Admit {
  const census = hostCensus(hypervisors, shell)
  census.warnings.forEach(report.note)
  const hostGuests = asOccupied(census.guests, target.unreclaimed)
  return admit({
    id,
    capacity: limits.capacity,
    ...(limits.winCapacity === undefined ? {} : {winCapacity: limits.winCapacity}),
    vms: asOccupied(target.vms, target.unreclaimed),
    hostGuests,
    leases: shell.store.read(),
    processes: shell.readTable(),
    owner,
    slots: id.platform === 'win' ? shell.slots.read() : [],
    disk: {freeBytes: shell.freeBytes(), runningClones: hostRunningClones(hostGuests), reclaimableBytes: 0}
  })
}

const refusal = (vm: string, decision: Extract<Admit, {kind: 'refuse'}>): VmError => new VmError(`refusing ${vm}: ${decision.reason}`, decision.code)

// A restart of a VM that holds no guest takes a new one, so it passes the same admission as vm up. The caller holds the admission lock.
export function admitRelaunch(id: VmId, vm: string, owner: Owner | undefined, limits: Limits, hypervisors: Hypervisors, shell: AdmissionFacts, report: Report = STDERR): void {
  const target = hypervisors[id.platform]
  if (target === undefined) throw new VmError(`vm restart has no hypervisor for ${id.platform}`, EXIT.unavailable)
  const vms = target.listVms()
  if (holdsGuest(vms.find(entry => entry.name === vm)?.state ?? 'missing')) return
  const decision = decide(id, owner, limits, {vms, unreclaimed: new Set()}, hypervisors, shell, report)
  if (decision.kind === 'refuse') throw refusal(vm, decision)
}

type Admission = {request: UpRequest; owner: Owner | undefined; admitter: Owner | undefined; hypervisors: Hypervisors; target: IHypervisor; placement: Placement; unreclaimed: ReadonlySet<string>; ledger: Ledger}

// The clone is running before the admission lock is released, and its lease names no admitter from then on,
// so the next vm up treats it as a handed-over VM and never as a crash.
function cloneAdmitted(admission: Admission, shell: AdmissionShell, report: Report): StoredLease {
  const {request, owner, admitter, target, placement, ledger} = admission
  const id: VmId = {pr: request.pr, platform: request.platform}
  const vm = vmName(id)
  const vms = target.listVms()
  const decision = decide(id, owner, placement, {vms, unreclaimed: admission.unreclaimed}, admission.hypervisors, shell, report)
  if (decision.kind === 'refuse') throw refusal(vm, decision)
  const handedOver = withOwner(leaseRequestFor(request, decision.slot), owner)
  if (vms.some(entry => entry.name === vm)) replaceOldClone(target, vm)
  if (id.platform === 'win') releaseSlotsOf(vm, shell.slots)
  try {
    reserve(withAdmitter(handedOver, admitter), vm, decision.slot, shell, ledger)
    ledger.record(holdingClone)
    target.clone(placement.base(decision.slot), vm)
    target.launch(vm, {window: request.window, network: 'isolated', mic: request.audio.mic})
    const handed = shell.store.write(handedOver)
    ledger.record(held => holdingLease(held, handed))
    return handed
  } catch (error) {
    abandon(vm, admitter !== undefined, target, ledger, shell, report)
    throw error
  }
}

const selfIn = (table: readonly Proc[], pid: number): Owner | undefined => {
  const entry = table.find(row => row.pid === pid)
  return entry === undefined ? undefined : {pid: entry.pid, started: entry.started}
}

// The owner, the process table, and the admitter are read here, because the wait for the admission lock can outlast the owners they named.
async function admitUnderLock(request: UpRequest, owner: Owner | undefined, hypervisors: Hypervisors, target: IHypervisor, placement: Placement, shell: AdmissionShell, report: Report, ledger: Ledger): Promise<StoredLease> {
  const id: VmId = {pr: request.pr, platform: request.platform}
  const table = shell.readTable()
  const caller: Caller = {table, owner}
  const first = shell.lock.hold(id, () => {
    const vms = target.listVms()
    const leases = shell.store.read()
    refuseUnclaimed(id, vms, leases, caller)
    return {vms, leases}
  })
  const run = newReclaimRun()
  reclaimAbandoned(planAbandoned(first.leases, table), abandonedReservations, hypervisors, shell, run, report)
  const candidates = enabledVms(hypervisors).flatMap(list => planReclaim(list.vms, shell.store.read(), table)).filter(candidate => candidate.vm !== vmName(id))
  reclaimAbandoned(candidates, abandonedVms, hypervisors, shell, run, report)
  if (hypervisors.win !== undefined) {
    reclaimSlots(hypervisors.win, shell, report)
    reclaimPartials(shell.clones, table, report)
  }
  staleNotices(staleLeases(first.vms, first.leases, table)).forEach(report.warn)
  const admission: Admission = {request, owner, admitter: selfIn(table, shell.selfPid), hypervisors, target, placement, unreclaimed: run.unreclaimed, ledger}
  return shell.lock.hold(id, () => cloneAdmitted(admission, shell, report))
}

// Claims, reclaims on every enabled platform, decides, reserves the slot and the lease, clones, and launches under
// the host admission lock, so no other vm up decides on a host state this one is about to change. A full Mac guest
// limit refuses in admission, not in tart run. The per-VM lock still guards the claim and the lease writes against
// down and restart.
export async function prepareLease(
  request: UpRequest,
  readOwner: () => Owner | undefined,
  hypervisors: Hypervisors,
  placement: Placement,
  shell: AdmissionShell,
  report: Report = STDERR,
  ledger: Ledger = createLedger()
): Promise<StoredLease> {
  const target = hypervisors[request.platform]
  if (target === undefined) throw new VmError(`vm up has no hypervisor for ${request.platform}`, EXIT.unavailable)
  if (shell.lock.holdsAny()) throw new VmError(`vm up broke the lock order: it holds a per-VM lock and must not wait for the admission lock`, EXIT.unavailable)
  return shell.admission(() => admitUnderLock(request, readOwner(), hypervisors, target, placement, shell, report, ledger))
}

export function replaceOldClone(hypervisor: IHypervisor, vm: string): void {
  try {
    hypervisor.destroy(vm)
  } catch (error) {
    throw new VmError(errorText(error), EXIT.unavailable, {cause: error})
  }
}

function checkOrRefuse(id: VmId, env: Env, shell: LeaseShell, force = false) {
  try {
    const caller = shell.readCaller(env)
    const leases = shell.store.read()
    const forced = forceVmOwner(id, leases, caller.owner, caller.table)
    const check = force ? (forced.ok ? {ok: true as const} : forced) : checkVmOwner(id, leases, caller.owner, caller.table)
    return {caller, leases: leases.filter(stored => sameVmId(stored.id, id)), check, overridden: force && forced.ok ? forced.overridden : []}
  } catch (error) {
    throw new VmError(`could not check who owns ${vmName(id)}, so it was left alone: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export type OwnerCheck = {leases: StoredLease[]; caller: Caller; overridden: string[]}

// Returns the leases of the VM id it checked, so a caller that holds the lock can release exactly those,
// and the caller it checked them against, so a later step does not read the process table again.
// With force, overridden names each live owner the check let through.
export function guardOwner(id: VmId, env: Env, shell: LeaseShell = FILE_SHELL, force = false): OwnerCheck {
  const {caller, leases, check, overridden} = checkOrRefuse(id, env, shell, force)
  if (!check.ok) throw new VmError(`refusing ${vmName(id)}: ${check.reason}`, EXIT.inUse)
  return {leases, caller, overridden}
}
