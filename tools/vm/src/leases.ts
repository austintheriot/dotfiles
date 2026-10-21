import {randomUUID} from 'node:crypto'
import {mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {LEASE_DIR, EXIT} from './config'
import {checkVmOwner, claimVm, findOwner, leaseId, parseLease, parseProcessTable, planReclaim, staleLeases, staleNotices, withOwner, type Lease, type LeaseRequest, type Owner, type Proc} from './lease'
import {vmName, type VmId} from './naming'
import type {IHypervisor} from './platform/types'
import type {HypervisorVm} from './vm-types'
import {errorText, VmError} from './errors'
import {output, warn} from './proc'

type Env = Record<string, string | undefined>

export const processTable = (): Proc[] => parseProcessTable(output(['/bin/ps', '-A', '-o', 'pid=,ppid=,lstart=,comm='], {env: {LC_ALL: 'C'}}))

const isMissing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'

function leaseFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.json'))
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

// The installed vm shares this directory: it writes v1 files and can delete one between the listing and the read.
export function readLeases(dir: string): Lease[] {
  return leaseFiles(dir).flatMap(file => {
    const text = readText(join(dir, file))
    return (text === undefined ? undefined : parseLease(text)) ?? []
  })
}

// A reader never sees a half-written lease, because the rename replaces the file in one step.
export function writeLease(dir: string, lease: Lease): void {
  mkdirSync(dir, {recursive: true})
  const file = `${vmName(leaseId(lease))}.json`
  const temp = join(dir, `.${file}.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, `${JSON.stringify(lease)}\n`)
    renameSync(temp, join(dir, file))
  } catch (error) {
    rmSync(temp, {force: true})
    throw error
  }
}

const legacyLeaseFiles = (id: VmId): string[] => (id.platform === 'mac' ? [`pr-qa-${id.pr}.json`] : [])

export function releaseLease(dir: string, id: VmId): void {
  for (const file of [`${vmName(id)}.json`, ...legacyLeaseFiles(id)]) rmSync(join(dir, file), {force: true})
}

export interface ILeaseStore {
  read(): Lease[]
  write(lease: Lease): void
  release(id: VmId): void
}

export const fileLeaseStore = (dir: string, report: (message: string) => void = warn): ILeaseStore => ({
  read: () => readLeases(dir),
  write: lease => {
    if (lease.owner === undefined) report(`no owner found for ${vmName(leaseId(lease))}, so vm up never reclaims it while it runs. Run vm down when done`)
    writeLease(dir, lease)
  },
  release: id => releaseLease(dir, id)
})

export const FILE_LEASES = fileLeaseStore(LEASE_DIR)

export type Ownership = {vms: HypervisorVm[]; table: Proc[]; leases: Lease[]; owner: Owner | undefined}

function callerOwner(env: Env, table: Proc[]): Owner | undefined {
  const named = env['QA_VM_OWNER_PID']
  return findOwner(table, process.pid, named ? Number(named) : undefined)
}

export function readOwnership(env: Env, hypervisor: IHypervisor, store: ILeaseStore = FILE_LEASES): Ownership {
  const vms = hypervisor.listVms()
  const table = processTable()
  return {vms, table, leases: store.read(), owner: callerOwner(env, table)}
}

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

// Refuses a VM another live session owns or an occupied VM whose owner exited, reclaims stopped abandoned VMs,
// and takes the lease before the clone,
// so a concurrent up never mistakes the new clone for an abandoned one.
export function prepareLease(request: LeaseRequest, ownership: Ownership, hypervisor: IHypervisor, store: ILeaseStore = FILE_LEASES, report: Report = STDERR): void {
  const {vms, table, leases, owner} = ownership
  const id: VmId = {pr: request.pr, platform: request.platform}

  const claim = claimVm(id, vms, leases, table, owner)
  if (!claim.ok) throw new VmError(`refusing ${vmName(id)}: ${claim.reason}`, claim.refusal === 'stale' ? EXIT.tempFail : EXIT.inUse)

  for (const abandoned of planReclaim(vms, leases, table)) {
    hypervisor.stop(abandoned.vm)
    const deleted = destroyed(hypervisor, abandoned.vm)
    if (deleted) store.release(abandoned.id)
    report.note(deleted ? `reclaimed ${abandoned.vm}: ${abandoned.reason}` : `could not reclaim ${abandoned.vm} (${abandoned.reason})`)
  }
  staleNotices(staleLeases(vms, leases, table)).forEach(report.warn)

  store.write(withOwner(request, owner))
}

function checkOrRefuse(id: VmId, env: Env, store: ILeaseStore, readTable: () => Proc[]) {
  try {
    const table = readTable()
    return checkVmOwner(id, store.read(), callerOwner(env, table), table)
  } catch (error) {
    throw new VmError(`could not check who owns ${vmName(id)}, so it was left alone: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export function guardOwner(id: VmId, env: Env, store: ILeaseStore = FILE_LEASES, readTable: () => Proc[] = processTable): void {
  const check = checkOrRefuse(id, env, store, readTable)
  if (!check.ok) throw new VmError(`refusing ${vmName(id)}: ${check.reason}`, EXIT.inUse)
}
