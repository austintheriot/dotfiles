import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {LEASE_DIR, EXIT} from './config'
import {claimVm, findOwner, parseLease, parseProcessTable, planReclaim, qaVms, staleLeases, staleNotices, type Lease, type Owner, type Proc, type Vm} from './lease'
import type {IHypervisor} from './platform/types'
import {VmError} from './errors'
import {output, warn} from './proc'

const leasePath = (vm: string) => join(LEASE_DIR, `${vm}.json`)

export const processTable = (): Proc[] => parseProcessTable(output(['/bin/ps', '-A', '-o', 'pid=,ppid=,lstart=,comm='], {env: {LC_ALL: 'C'}}))

export function readLeases(): Lease[] {
  if (!existsSync(LEASE_DIR)) return []
  return readdirSync(LEASE_DIR).flatMap(file => parseLease(readFileSync(join(LEASE_DIR, file), 'utf8')) ?? [])
}

export const releaseLease = (vm: string) => rmSync(leasePath(vm), {force: true})

export interface ILeaseStore {
  read(): Lease[]
  take(vm: string, owner: Owner | undefined): void
  release(vm: string): void
}

export type Ownership = {vms: Vm[]; table: Proc[]; leases: Lease[]; owner: Owner | undefined}

export function readOwnership(env: Record<string, string | undefined>, hypervisor: IHypervisor, store: ILeaseStore = FILE_LEASES): Ownership {
  const vms = qaVms(hypervisor.listVms())
  const table = processTable()
  const named = env['QA_VM_OWNER_PID']
  return {vms, table, leases: store.read(), owner: findOwner(table, process.pid, named ? Number(named) : undefined)}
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
export function prepareLease(vm: string, ownership: Ownership, hypervisor: IHypervisor, store: ILeaseStore = FILE_LEASES, report: Report = STDERR): void {
  const {vms, table, leases, owner} = ownership

  const claim = claimVm(vm, vms, leases, table, owner)
  if (!claim.ok) throw new VmError(`refusing ${vm}: ${claim.reason}`, claim.refusal === 'stale' ? EXIT.tempFail : EXIT.inUse)

  for (const {vm: abandoned, reason} of planReclaim(vms, leases, table)) {
    hypervisor.stop(abandoned)
    const deleted = destroyed(hypervisor, abandoned)
    if (deleted) store.release(abandoned)
    report.note(deleted ? `reclaimed ${abandoned}: ${reason}` : `could not reclaim ${abandoned} (${reason})`)
  }
  staleNotices(staleLeases(vms, leases, table)).forEach(report.warn)

  store.take(vm, owner)
}

export function takeLease(vm: string, owner: Owner | undefined): void {
  mkdirSync(LEASE_DIR, {recursive: true})
  if (owner === undefined) {
    releaseLease(vm)
    warn(`no owner found for ${vm}, so it is never reclaimed automatically. Run vm down when done`)
  } else {
    writeFileSync(leasePath(vm), `${JSON.stringify({vm, owner} satisfies Lease)}\n`)
  }
}

const FILE_LEASES: ILeaseStore = {read: readLeases, take: takeLease, release: releaseLease}
