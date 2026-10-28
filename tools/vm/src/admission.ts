import {holdsGuest, macGuestsHeld, type HostGuest} from './host-guests-core'
import {claimVm, describeVms, type Owner, type Proc, type StoredLease} from './lease'
import {parseVmName, vmName, type PlatformName, type VmId} from './naming'
import type {Capacity, HypervisorVm, VmState} from './vm-types'

export type WinCapacity = {kind: 'unlicensed'} | {kind: 'licensed'; count: number}
export type Slot = {slot: number; vm: string; owner?: Owner; admitter?: Owner}
export type DiskFacts = {freeBytes: number; runningClones: Record<PlatformName, number>; reclaimableBytes: number}
export type AdmitInput = {
  id: VmId
  capacity: Capacity
  winCapacity?: WinCapacity
  vms: HypervisorVm[]
  hostGuests: readonly HostGuest[]
  leases: StoredLease[]
  processes: Proc[]
  owner: Owner | undefined
  slots: Slot[]
  disk: DiskFacts
}
export type Admit = {kind: 'admit'; slot?: number} | {kind: 'refuse'; reason: string; code: 73 | 74 | 75}

const GB = 2 ** 30
export const DISK = {thresholdBytes: 10 * GB, headroomPerCloneBytes: {mac: 0, win: 5 * GB}, hardFloorBytes: 3 * GB}

export const parseCapacity = (licenses: number): WinCapacity =>
  Number.isSafeInteger(licenses) && licenses >= 1 ? {kind: 'licensed', count: licenses} : {kind: 'unlicensed'}

export const slotCount = (capacity: WinCapacity): number => (capacity.kind === 'licensed' ? capacity.count : 1)

const headroomBytes = (clones: Record<PlatformName, number>): number =>
  clones.mac * DISK.headroomPerCloneBytes.mac + clones.win * DISK.headroomPerCloneBytes.win

const spareBytes = (facts: DiskFacts): number => facts.freeBytes + facts.reclaimableBytes - headroomBytes(facts.runningClones)

const gigabytes = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`

export const diskOk = (facts: DiskFacts): boolean => spareBytes(facts) > DISK.thresholdBytes

export type FloorDecision = {ok: true} | {ok: false; reason: string; code: 74}

// exec, push, and record start write to the disk that vm up checked, but they never clone, so a lower floor guards them.
export function hardFloorDecision(freeBytes: number, command: string): FloorDecision {
  if (freeBytes >= DISK.hardFloorBytes) return {ok: true}
  return {ok: false, code: 74, reason: `the host has ${gigabytes(freeBytes)} free, and ${command} needs at least ${gigabytes(DISK.hardFloorBytes)}. Free disk space, then retry`}
}

const isCloneOf = (platform: PlatformName, vm: HypervisorVm): boolean => parseVmName(vm.name)?.id.platform === platform

export function runningClones(platform: PlatformName, vms: readonly HypervisorVm[]): Record<PlatformName, number> {
  const count = vms.filter(vm => isCloneOf(platform, vm) && holdsGuest(vm.state)).length
  return platform === 'mac' ? {mac: count, win: 0} : {mac: 0, win: count}
}

export const hostRunningClones = (guests: readonly HypervisorVm[]): Record<PlatformName, number> => ({mac: runningClones('mac', guests).mac, win: runningClones('win', guests).win})

const sameOwner = (left: Owner, right: Owner): boolean => left.pid === right.pid && left.started === right.started
const isLive = (owner: Owner, processes: readonly Proc[]): boolean => processes.some(entry => sameOwner({pid: entry.pid, started: entry.started}, owner))
const stateOf = (name: string, vms: readonly HypervisorVm[]): VmState => vms.find(vm => vm.name === name)?.state ?? 'missing'

export type SlotRelease = {slot: Slot; reason: string}

// A slot whose VM is missing is free once the process that could still use it is gone: the vm up that
// took it (it clones after the take), or else its owner. A slot with neither stays held until vm down.
// A registered clone holds its slot in every state but missing, or the clone is left with no slot file and blocks every win up.
// A base is an image step, so stopped frees it.
const releasable = (vm: string, state: VmState): boolean => state === 'missing' || (state === 'stopped' && parseVmName(vm) === undefined)

function slotHolderGone(slot: Slot, state: VmState, processes: readonly Proc[]): string | undefined {
  if (!releasable(slot.vm, state)) return undefined
  if (slot.admitter !== undefined && state === 'missing') return isLive(slot.admitter, processes) ? undefined : `its vm up, pid ${slot.admitter.pid}, exited`
  if (slot.owner === undefined || isLive(slot.owner, processes)) return undefined
  return `its owner, pid ${slot.owner.pid}, exited`
}

export const planSlotRelease = (slots: readonly Slot[], vms: readonly HypervisorVm[], processes: readonly Proc[]): SlotRelease[] =>
  slots.flatMap(slot => {
    const state = stateOf(slot.vm, vms)
    const gone = slotHolderGone(slot, state, processes)
    return gone === undefined ? [] : [{slot, reason: `${slot.vm} is ${state} and ${gone}`}]
  })

const refuse = (reason: string, code: 73 | 74 | 75): Admit => ({kind: 'refuse', reason, code})

function diskRefusal(disk: DiskFacts): Admit {
  const headroom = headroomBytes(disk.runningClones)
  const detail = headroom > 0 ? `, less ${gigabytes(headroom)} of headroom for the running clones,` : ''
  return refuse(`the host has ${gigabytes(disk.freeBytes + disk.reclaimableBytes)} free${detail} and vm up needs more than ${gigabytes(DISK.thresholdBytes)}. Free disk space, then retry`, 74)
}

function ownerTexts(input: AdmitInput): Map<string, string> {
  return new Map(describeVms(input.vms, input.leases, [], input.processes).map(row => [row.vm, row.owner]))
}

// Only Tart VMs have leases, so a Parallels guest has no owner that vm knows.
function guestLimit(input: AdmitInput, max: number): Admit {
  const guests = macGuestsHeld(input.hostGuests, vmName(input.id))
  if (guests.length < max) return {kind: 'admit'}
  const owners = ownerTexts(input)
  const ownerOf = (guest: HostGuest): string => (guest.hypervisor === 'tart' ? (owners.get(guest.name) ?? 'unknown') : 'unknown')
  const named = guests.map(guest => `${guest.name} (${guest.hypervisor}, owner ${ownerOf(guest)})`).join(', ')
  return refuse(`the host already runs ${guests.length} macOS guests, its limit: ${named}. Retry when one stops`, 75)
}

const slotOwnerText = (slot: Slot, processes: readonly Proc[]): string => {
  if (slot.owner === undefined) return 'no owner'
  return isLive(slot.owner, processes) ? `pid ${slot.owner.pid}` : `pid ${slot.owner.pid} (exited)`
}

function slotChoice(input: AdmitInput, capacity: WinCapacity): Admit {
  const own = vmName(input.id)
  const slots = input.slots.filter(slot => slot.vm !== own)
  const unknown = input.vms.filter(vm => vm.name !== own && isCloneOf('win', vm) && vm.state !== 'missing' && !slots.some(slot => slot.vm === vm.name))
  if (unknown.length > 0) {
    const names = unknown.map(vm => vm.name).join(', ')
    return refuse(`${names} has no slot file, so it holds an unknown slot. If nothing uses it, run vm down for it, then retry`, 75)
  }
  const held = new Set(slots.map(slot => slot.slot))
  const free = Array.from({length: slotCount(capacity)}, (_, index) => index + 1).find(slot => !held.has(slot))
  if (free !== undefined) return {kind: 'admit', slot: free}
  const holders = slots.map(slot => `slot ${slot.slot} by ${slot.vm} (owner ${slotOwnerText(slot, input.processes)})`).join(', ')
  return refuse(`every Windows slot is taken: ${holders}. Retry when one is free`, 75)
}

export function admit(input: AdmitInput): Admit {
  const claim = claimVm(input.id, input.vms, input.leases, input.processes, input.owner)
  if (!claim.ok) return refuse(claim.reason, 73)
  if (!diskOk(input.disk)) return diskRefusal(input.disk)
  if (input.capacity.kind === 'guests') return guestLimit(input, input.capacity.max)
  return slotChoice(input, input.winCapacity ?? {kind: 'unlicensed'})
}
