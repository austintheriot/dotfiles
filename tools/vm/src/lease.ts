import {z} from 'zod'
import {parseVmName} from './naming'
import type {HypervisorVm, StopOutcome, VmState} from './vm-types'

// Only a VM the hypervisor reports as stopped is free, so a suspended or transitioning VM is never reclaimed.
export const occupied = (state: VmState): boolean => state !== 'stopped'

export type Proc = {pid: number; ppid: number; started: string; command: string}
export type Owner = {pid: number; started: string}
export type Lease = {vm: string; owner: Owner}
export type Vm = {name: string; state: VmState}
export type Reclaim = {vm: string; reason: string}
export type Claim = {ok: true} | {ok: false; reason: string}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+)$/

// Expects `ps -A -o pid=,ppid=,lstart=,comm=` run with LC_ALL=C.
export function parseProcessTable(output: string): Proc[] {
  return output.split('\n').flatMap(line => {
    const match = PS_LINE.exec(line)
    if (!match) return []
    const [, pid, ppid, started, command] = match
    return [{pid: Number(pid), ppid: Number(ppid), started: (started ?? '').replace(/\s+/g, ' '), command: (command ?? '').trim()}]
  })
}

export const qaVms = (vms: readonly HypervisorVm[]): Vm[] => vms.flatMap(vm => (parseVmName(vm.name) !== undefined ?[{name: vm.name, state: vm.state}] : []))

// Cloning a base that is not exactly stopped, including a suspended one, copies a disk another process can still write.
export function baseState(vms: readonly HypervisorVm[], base: string): 'missing' | 'running' | 'stopped' {
  const vm = vms.find(entry => entry.name === base)
  if (vm === undefined) return 'missing'
  return vm.state === 'stopped' ? 'stopped' : 'running'
}

const LeaseFile = z.object({vm: z.string().refine(name => parseVmName(name) !== undefined), owner: z.object({pid: z.number().int().positive(), started: z.string()})})

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function parseLease(text: string): Lease | undefined {
  const parsed = LeaseFile.safeParse(parseJson(text))
  return parsed.success ? parsed.data : undefined
}

const sameOwner = (left: Owner, right: Owner) => left.pid === right.pid && left.started === right.started
const asOwner = (entry: Proc): Owner => ({pid: entry.pid, started: entry.started})
const isClaude = (entry: Proc) => entry.command.split('/').at(-1) === 'claude'

// The owner is the long-lived process the VM serves: the process the caller names (a scheduler does),
// or else the nearest claude session above the caller.
export function findOwner(table: Proc[], callerPid: number, namedPid?: number): Owner | undefined {
  const byPid = new Map(table.map(entry => [entry.pid, entry]))
  if (namedPid !== undefined) {
    const named = byPid.get(namedPid)
    return named && asOwner(named)
  }
  const ancestors = (pid: number, seen: Set<number>): Proc | undefined => {
    const entry = byPid.get(pid)
    if (!entry || seen.has(pid)) return undefined
    return isClaude(entry) ? entry : ancestors(entry.ppid, new Set([...seen, pid]))
  }
  const claude = ancestors(callerPid, new Set())
  return claude && asOwner(claude)
}

type Holder = {kind: 'none'} | {kind: 'live'; lease: Lease; command: string} | {kind: 'exited'; lease: Lease}

const holderOf = (name: string, leases: Lease[], table: Proc[]): Holder => {
  const lease = leases.find(entry => entry.vm === name)
  if (!lease) return {kind: 'none'}
  const running = table.find(entry => sameOwner(asOwner(entry), lease.owner))
  return running ? {kind: 'live', lease, command: running.command} : {kind: 'exited', lease}
}

export const prOf = (vm: string): string => {
  const parsed = parseVmName(vm)
  return parsed === undefined ? vm : String(parsed.id.pr)
}

// Only a stopped VM is reclaimed. A resumed Claude session gets a new pid, so an exited owner does not
// prove that nothing uses an occupied VM.
export function planReclaim(vms: Vm[], leases: Lease[], table: Proc[]): Reclaim[] {
  return vms.flatMap(vm => {
    if (occupied(vm.state)) return []
    const holder = holderOf(vm.name, leases, table)
    if (holder.kind === 'live') return []
    return [{vm: vm.name, reason: holder.kind === 'exited' ? `its owner, pid ${holder.lease.owner.pid}, exited` : 'it is stopped and has no lease'}]
  })
}

export type Stale = {vm: string; ownerPid: number; state: VmState}

const staleLease = (vm: Vm, holder: Holder): Stale | undefined =>
  holder.kind === 'exited' && occupied(vm.state) ? {vm: vm.name, ownerPid: holder.lease.owner.pid, state: vm.state} : undefined

export const staleLeases = (vms: Vm[], leases: Lease[], table: Proc[]): Stale[] => vms.flatMap(vm => staleLease(vm, holderOf(vm.name, leases, table)) ?? [])

const staleMark = (stale: Stale) => `stale (owner ${stale.ownerPid} exited)`
const ownerExited = (stale: Stale) => `${stale.vm} is ${stale.state} and its owner, pid ${stale.ownerPid}, exited`

export const staleNotices = (stale: Stale[]): string[] =>
  stale.map(entry => `${ownerExited(entry)}. vm up leaves it alone. If nothing uses it, run vm down ${prOf(entry.vm)}`)

// A stale refusal is separate from in-use, because restart accepts a stale VM (it deletes nothing) and up exits 75 for it.
export type VmClaim = {ok: true} | {ok: false; refusal: 'in-use' | 'stale'; reason: string}

export function claimVm(name: string, vms: Vm[], leases: Lease[], table: Proc[], self: Owner | undefined): VmClaim {
  const vm = vms.find(entry => entry.name === name)
  if (!vm) return {ok: true}
  const holder = holderOf(name, leases, table)
  if (holder.kind === 'live') {
    const mine = self !== undefined && sameOwner(holder.lease.owner, self)
    return mine ? {ok: true} : {ok: false, refusal: 'in-use', reason: `${name} belongs to pid ${holder.lease.owner.pid}, which is still running`}
  }
  if (holder.kind === 'exited') {
    const stale = staleLease(vm, holder)
    if (stale === undefined) return {ok: true}
    return {ok: false, refusal: 'stale', reason: `${ownerExited(stale)}. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down ${prOf(name)}, then vm up`}
  }
  if (!occupied(vm.state)) return {ok: true}
  return {ok: false, refusal: 'in-use', reason: `${name} is ${vm.state} and has no lease, so its owner is unknown. If nothing uses it, run vm down ${prOf(name)}, then vm up`}
}

export type VmRow = {vm: string; state: VmState; owner: string; stale: Stale | undefined}

const ownerText = (holder: Holder): string => {
  if (holder.kind === 'none') return 'unknown'
  if (holder.kind === 'live') return `pid ${holder.lease.owner.pid} (${holder.command.split('/').at(-1)})`
  return `pid ${holder.lease.owner.pid} (exited)`
}

export function describeVms(vms: Vm[], leases: Lease[], table: Proc[]): VmRow[] {
  return vms.map(vm => {
    const holder = holderOf(vm.name, leases, table)
    return {vm: vm.name, state: vm.state, owner: ownerText(holder), stale: staleLease(vm, holder)}
  })
}

export function formatVmList(rows: VmRow[]): string[] {
  if (rows.length === 0) return ['no QA VMs']
  const width = Math.max(...rows.map(row => row.vm.length))
  const stateWidth = Math.max(...rows.map(row => row.state.length))
  return rows.map(row => `${row.vm.padEnd(width)}  ${row.state.padEnd(stateWidth)}  owner ${row.owner}${row.stale ? `  ${staleMark(row.stale)}` : ''}`)
}

export type RestartPlan = {kind: 'missing'} | {kind: 'refused'; reason: string} | {kind: 'restart'}

export function planRestart(name: string, vms: Vm[], leases: Lease[], table: Proc[], self: Owner | undefined): RestartPlan {
  if (!vms.some(entry => entry.name === name)) return {kind: 'missing'}
  const claim = claimVm(name, vms, leases, table, self)
  return claim.ok || claim.refusal === 'stale' ? {kind: 'restart'} : {kind: 'refused', reason: claim.reason}
}

// A boot check against a VM that never stopped finds the old instance and reports a reboot that did not happen.
export function confirmStopped(name: string, vms: Vm[], stop: StopOutcome): Claim {
  const vm = vms.find(entry => entry.name === name)
  if (!vm) return {ok: false, reason: `${name} disappeared during tart stop`}
  if (!occupied(vm.state)) return {ok: true}
  const detail = stop.ok ? '' : stop.detail.trim()
  return {ok: false, reason: `${name} is still ${vm.state} after tart stop${detail === '' ? '' : `: ${detail}`}`}
}
