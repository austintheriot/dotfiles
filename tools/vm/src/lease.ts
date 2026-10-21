import {z} from 'zod'
import type {HypervisorVm, StopOutcome, VmState} from './vm-types'

// Only a VM the hypervisor reports as stopped is free, so a suspended or transitioning VM is never reclaimed.
export const occupied = (state: VmState): boolean => state !== 'stopped'

export type Proc = {pid: number; ppid: number; started: string; command: string}
export type Owner = {pid: number; started: string}
export type Lease = {vm: string; owner: Owner}
export type Vm = {name: string; state: VmState}
export type Reclaim = {vm: string; reason: string}
export type Claim = {ok: true} | {ok: false; reason: string}

export const QA_VM = /^pr-qa-(\d+)$/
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

export const qaVms = (vms: readonly HypervisorVm[]): Vm[] => vms.flatMap(vm => (QA_VM.test(vm.name) ? [{name: vm.name, state: vm.state}] : []))

// Cloning a base that is not exactly stopped, including a suspended one, copies a disk another process can still write.
export function baseState(vms: readonly HypervisorVm[], base: string): 'missing' | 'running' | 'stopped' {
  const vm = vms.find(entry => entry.name === base)
  if (vm === undefined) return 'missing'
  return vm.state === 'stopped' ? 'stopped' : 'running'
}

const LeaseFile = z.object({vm: z.string().regex(QA_VM), owner: z.object({pid: z.number().int().positive(), started: z.string()})})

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

const sameProcess = (table: Proc[], owner: Owner) => table.some(entry => entry.pid === owner.pid && entry.started === owner.started)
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

// Only a stopped VM is reclaimed. A resumed Claude session gets a new pid, so an exited owner does not
// prove that nothing uses an occupied VM.
export function planReclaim(vms: Vm[], leases: Lease[], table: Proc[]): Reclaim[] {
  return vms.flatMap(vm => {
    if (occupied(vm.state)) return []
    const held = leases.find(entry => entry.vm === vm.name)
    if (held) return sameProcess(table, held.owner) ? [] : [{vm: vm.name, reason: `its owner, pid ${held.owner.pid}, exited`}]
    return [{vm: vm.name, reason: 'it is stopped and has no lease'}]
  })
}

export type Stale = {vm: string; ownerPid: number; state: VmState}

const staleLease = (vm: Vm, leases: Lease[], table: Proc[]): Stale | undefined => {
  const held = leases.find(entry => entry.vm === vm.name)
  if (!held || !occupied(vm.state) || sameProcess(table, held.owner)) return undefined
  return {vm: vm.name, ownerPid: held.owner.pid, state: vm.state}
}

export const staleLeases = (vms: Vm[], leases: Lease[], table: Proc[]): Stale[] => vms.flatMap(vm => staleLease(vm, leases, table) ?? [])

const staleMark = (stale: Stale) => `stale (owner ${stale.ownerPid} exited)`

export const staleNotices = (target: string, stale: Stale[]): string[] =>
  stale
    .filter(entry => entry.vm !== target)
    .map(entry => `${entry.vm} is ${entry.state}, ${staleMark(entry)}. vm up leaves it alone. If nothing uses it, run vm down ${QA_VM.exec(entry.vm)?.[1] ?? entry.vm}`)

export function claimVm(name: string, vms: Vm[], leases: Lease[], table: Proc[], self: Owner | undefined): Claim {
  const vm = vms.find(entry => entry.name === name)
  if (!vm) return {ok: true}
  const held = leases.find(entry => entry.vm === name)
  if (held) {
    const mine = self !== undefined && held.owner.pid === self.pid && held.owner.started === self.started
    return mine || !sameProcess(table, held.owner) ? {ok: true} : {ok: false, reason: `${name} belongs to pid ${held.owner.pid}, which is still running`}
  }
  if (!occupied(vm.state)) return {ok: true}
  const pr = QA_VM.exec(name)?.[1] ?? name
  return {ok: false, reason: `${name} is ${vm.state} and has no lease, so its owner is unknown. If nothing uses it, run vm down ${pr}, then vm up`}
}

export type VmRow = {vm: string; state: VmState; owner: string; stale: Stale | undefined}

export function describeVms(vms: Vm[], leases: Lease[], table: Proc[]): VmRow[] {
  return vms.map(vm => {
    const held = leases.find(entry => entry.vm === vm.name)
    const running = held && table.find(entry => entry.pid === held.owner.pid && entry.started === held.owner.started)
    const owner = !held ? 'unknown' : running ? `pid ${held.owner.pid} (${running.command.split('/').at(-1)})` : `pid ${held.owner.pid} (exited)`
    return {vm: vm.name, state: vm.state, owner, stale: staleLease(vm, leases, table)}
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
  return claim.ok ? {kind: 'restart'} : {kind: 'refused', reason: claim.reason}
}

// A boot check against a VM that never stopped finds the old instance and reports a reboot that did not happen.
export function confirmStopped(name: string, vms: Vm[], stop: StopOutcome): Claim {
  const vm = vms.find(entry => entry.name === name)
  if (!vm) return {ok: false, reason: `${name} disappeared during tart stop`}
  if (!occupied(vm.state)) return {ok: true}
  const detail = stop.ok ? '' : stop.detail.trim()
  return {ok: false, reason: `${name} is still ${vm.state} after tart stop${detail === '' ? '' : `: ${detail}`}`}
}
