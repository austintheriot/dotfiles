import {describe, expect, test} from 'bun:test'
import {admit, DISK, diskOk, hardFloorDecision, hostRunningClones, parseCapacity, planSlotRelease, runningClones, slotCount, type AdmitInput, type DiskFacts, type Slot, type WinCapacity} from './admission'
import {EXIT} from './config'
import type {HostGuest} from './host-guests-core'
import {leaseId, type Audio, type Lease, type Owner, type Proc, type StoredLease} from './lease'
import {vmName, type VmId} from './naming'
import type {HypervisorVm, VmState} from './vm-types'

const GB = 2 ** 30
const STARTED = 'Wed Oct 14 10:00:21 2026'
const AUDIO: Audio = {mic: 'none', access: 'prompt'}
const SELF: Owner = {pid: 100, started: STARTED}
const OTHER: Owner = {pid: 200, started: STARTED}
const THIRD: Owner = {pid: 300, started: STARTED}
const DEAD: Owner = {pid: 900, started: STARTED}
const LIVE: Proc[] = [SELF, OTHER, THIRD].map(owner => ({pid: owner.pid, ppid: 1, started: owner.started, command: 'claude'}))

const MAC_3: VmId = {pr: 3, platform: 'mac'}
const WIN_9: VmId = {pr: 9, platform: 'win'}
const MAC_GUESTS = {kind: 'guests', max: 2} as const
const SLOTS = {kind: 'slots'} as const

const vm = (name: string, state: VmState = 'running'): HypervisorVm => ({name, state})
const tartGuest = (entry: HypervisorVm): HostGuest => ({...entry, hypervisor: 'tart', os: 'macos'})
const parallelsGuest = (name: string, os: HostGuest['os'], state: VmState = 'running'): HostGuest => ({name, hypervisor: 'parallels', os, state})
const macLease = (pr: number, owner: Owner): StoredLease => known({version: 2, platform: 'mac', pr, owner, audio: AUDIO})
const winLease = (pr: number, slot: number, owner: Owner): StoredLease => known({version: 2, platform: 'win', pr, slot, owner, audio: AUDIO})
const known = (lease: Lease): StoredLease => ({file: `${vmName(leaseId(lease))}.json`, id: leaseId(lease), kind: 'known', lease})
const roomyDisk: DiskFacts = {freeBytes: 100 * GB, runningClones: {mac: 0, win: 0}, reclaimableBytes: 0}

// The census of a mac up lists the Tart VMs it is given, as vm up builds it from tart list.
function input(overrides: Partial<AdmitInput> & Pick<AdmitInput, 'id'>): AdmitInput {
  const vms = overrides.vms ?? []
  const base: AdmitInput = {id: overrides.id, capacity: MAC_GUESTS, vms, hostGuests: vms.map(tartGuest), leases: [], processes: LIVE, owner: SELF, slots: [], disk: roomyDisk}
  return {...base, ...overrides}
}

const winInput = (overrides: Partial<AdmitInput> = {}, winCapacity: WinCapacity = {kind: 'unlicensed'}) =>
  input({id: WIN_9, capacity: SLOTS, winCapacity, ...overrides})

describe('admit on mac', () => {
  test('refuses with 75 when two mac VMs owned by live processes run, and names both VMs and owner pids', () => {
    const decision = admit(input({id: MAC_3, vms: [vm('pr-qa-1-mac'), vm('pr-qa-2-mac')], leases: [macLease(1, OTHER), macLease(2, THIRD)]}))
    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') return
    expect(decision.code).toBe(EXIT.tempFail)
    for (const part of ['pr-qa-1-mac', 'pr-qa-2-mac', 'pid 200', 'pid 300']) expect(decision.reason).toContain(part)
  })

  test('refuses its own running VM whose owner exited with 73, because no retry clears it, and names vm down', () => {
    const decision = admit(input({id: MAC_3, vms: [vm('pr-qa-3-mac')], leases: [macLease(3, DEAD)]}))
    expect(decision.kind === 'refuse' ? {code: decision.code, namesDown: decision.reason.includes('run vm down 3 mac')} : decision).toEqual({code: EXIT.inUse, namesDown: true})
  })

  test('admits with no slot when one mac VM runs', () => {
    expect(admit(input({id: MAC_3, vms: [vm('pr-qa-1-mac')], leases: [macLease(1, OTHER)]}))).toEqual({kind: 'admit'})
  })

  test('does not count stopped or suspended mac VMs against the limit', () => {
    const vms = [vm('pr-qa-1-mac', 'stopped'), vm('pr-qa-2-mac', 'suspended'), vm('pr-qa-4-mac')]
    expect(admit(input({id: MAC_3, vms, leases: [macLease(1, OTHER), macLease(2, THIRD), macLease(4, THIRD)]}))).toEqual({kind: 'admit'})
  })

  test('does not count the caller own VM, because up replaces it', () => {
    const vms = [vm('pr-qa-3-mac'), vm('pr-qa-2-mac')]
    expect(admit(input({id: MAC_3, vms, leases: [macLease(3, SELF), macLease(2, OTHER)]}))).toEqual({kind: 'admit'})
  })

  test('counts a running base image against the limit, because it is a mac guest too', () => {
    const decision = admit(input({id: MAC_3, vms: [vm('pr-qa-base-mac'), vm('pr-qa-1-mac')], leases: [macLease(1, OTHER)]}))
    expect(decision).toMatchObject({kind: 'refuse', code: EXIT.tempFail})
  })

  test('two running Parallels macOS guests refuse a Tart up with 75 and name both', () => {
    const hostGuests = [parallelsGuest('pr-qa-spike-macpd-base', 'macos'), parallelsGuest('pr-qa-spike-macpd', 'macos')]
    const decision = admit(input({id: MAC_3, hostGuests}))
    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') return
    expect(decision.code).toBe(EXIT.tempFail)
    expect(decision.reason).toContain('pr-qa-spike-macpd-base (parallels, owner unknown)')
    expect(decision.reason).toContain('pr-qa-spike-macpd (parallels, owner unknown)')
  })

  test('one Tart and one Parallels macOS guest refuse a third', () => {
    const vms = [vm('pr-qa-1-mac')]
    const decision = admit(input({id: MAC_3, vms, hostGuests: [...vms.map(tartGuest), parallelsGuest('pr-qa-spike-macpd-base', 'macos')], leases: [macLease(1, OTHER)]}))
    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') return
    expect(decision.code).toBe(EXIT.tempFail)
    expect(decision.reason).toContain('pr-qa-1-mac (tart, owner pid 200')
    expect(decision.reason).toContain('pr-qa-spike-macpd-base (parallels, owner unknown)')
  })

  test('a running Windows guest does not count against the macOS limit', () => {
    const vms = [vm('pr-qa-1-mac')]
    const hostGuests = [...vms.map(tartGuest), parallelsGuest('pr-qa-5-win', 'windows'), parallelsGuest('Windows 11', 'windows')]
    expect(admit(input({id: MAC_3, vms, hostGuests, leases: [macLease(1, OTHER)]}))).toEqual({kind: 'admit'})
  })

  test('a suspended Parallels macOS guest does not count', () => {
    const vms = [vm('pr-qa-1-mac')]
    const hostGuests = [...vms.map(tartGuest), parallelsGuest('pr-qa-spike-macpd-base', 'macos', 'suspended')]
    expect(admit(input({id: MAC_3, vms, hostGuests, leases: [macLease(1, OTHER)]}))).toEqual({kind: 'admit'})
  })

  test('refuses with 73 when the same VM id is leased to another live owner', () => {
    const decision = admit(input({id: MAC_3, vms: [vm('pr-qa-3-mac')], leases: [macLease(3, OTHER)]}))
    expect(decision).toEqual({kind: 'refuse', code: EXIT.inUse, reason: 'pr-qa-3-mac belongs to pid 200, which is still running'})
  })
})

describe('Windows capacity', () => {
  test('parseCapacity reads 0 as unlicensed and 2 as licensed 2', () => {
    expect(parseCapacity(0)).toEqual({kind: 'unlicensed'})
    expect(parseCapacity(2)).toEqual({kind: 'licensed', count: 2})
  })

  test('unlicensed gives one slot, licensed 1 gives one, licensed 3 gives three', () => {
    expect(slotCount({kind: 'unlicensed'})).toBe(1)
    expect(slotCount({kind: 'licensed', count: 1})).toBe(1)
    expect(slotCount({kind: 'licensed', count: 3})).toBe(3)
  })
})

describe('admit on win', () => {
  test('admits on slot 1 when nothing holds a slot', () => {
    expect(admit(winInput())).toEqual({kind: 'admit', slot: 1})
  })

  test('refuses with 75 and names the holder when a slot file holds the only slot', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-5-win', owner: OTHER}]
    const decision = admit(winInput({vms: [vm('pr-qa-5-win')], slots, leases: [winLease(5, 1, OTHER)]}))
    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') return
    expect(decision.code).toBe(EXIT.tempFail)
    expect(decision.reason).toContain('pr-qa-5-win')
    expect(decision.reason).toContain('pid 200')
  })

  test('refuses with 75 when a registered clone has no slot file, because it holds an unknown slot', () => {
    const decision = admit(winInput({vms: [vm('pr-qa-5-win', 'stopped')]}, {kind: 'licensed', count: 3}))
    expect(decision.kind).toBe('refuse')
    if (decision.kind !== 'refuse') return
    expect(decision.code).toBe(EXIT.tempFail)
    expect(decision.reason).toContain('pr-qa-5-win')
    expect(decision.reason).toContain('unknown slot')
  })

  test('a suspended clone holds its slot', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-5-win', owner: DEAD}]
    expect(admit(winInput({vms: [vm('pr-qa-5-win', 'suspended')], slots}))).toMatchObject({kind: 'refuse', code: EXIT.tempFail})
  })

  test('an image step that holds slot 1 blocks a clone on slot 1', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-base-win-1', owner: OTHER}]
    const decision = admit(winInput({vms: [vm('pr-qa-base-win-1')], slots}))
    expect(decision).toMatchObject({kind: 'refuse', code: EXIT.tempFail})
  })

  test('with licensed 2 and slot 1 held, admits on slot 2', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-5-win', owner: OTHER}]
    expect(admit(winInput({vms: [vm('pr-qa-5-win')], slots}, {kind: 'licensed', count: 2}))).toEqual({kind: 'admit', slot: 2})
  })

  test('a slot the caller own clone holds counts as free, because up replaces that clone', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-9-win', owner: SELF}]
    expect(admit(winInput({vms: [vm('pr-qa-9-win', 'stopped')], slots, leases: [winLease(9, 1, SELF)]}))).toEqual({kind: 'admit', slot: 1})
  })

  test('mac VMs do not limit win admission', () => {
    expect(admit(winInput({vms: [vm('pr-qa-1-mac'), vm('pr-qa-2-mac')]}))).toEqual({kind: 'admit', slot: 1})
  })
})

describe('the disk decision', () => {
  const noClones = (freeBytes: number): DiskFacts => ({freeBytes, runningClones: {mac: 0, win: 0}, reclaimableBytes: 0})

  test('refuses below the threshold, refuses at it, and admits above it, with no clones', () => {
    expect(diskOk(noClones(DISK.thresholdBytes - 1))).toBe(false)
    expect(diskOk(noClones(DISK.thresholdBytes))).toBe(false)
    expect(diskOk(noClones(DISK.thresholdBytes + 1))).toBe(true)
  })

  test('refuses with 74 when free space is above the threshold but not after 5 GB per running win clone', () => {
    const disk: DiskFacts = {freeBytes: DISK.thresholdBytes + 8 * GB, runningClones: {mac: 0, win: 2}, reclaimableBytes: 0}
    expect(diskOk(disk)).toBe(false)
    const decision = admit(winInput({disk}, {kind: 'licensed', count: 3}))
    expect(decision).toMatchObject({kind: 'refuse', code: EXIT.ioErr})
  })

  test('mac clones take no headroom', () => {
    expect(diskOk({freeBytes: DISK.thresholdBytes + 1, runningClones: {mac: 2, win: 0}, reclaimableBytes: 0})).toBe(true)
  })

  test('counts reclaimable bytes toward free space', () => {
    const tight: DiskFacts = {freeBytes: DISK.thresholdBytes - GB, runningClones: {mac: 0, win: 0}, reclaimableBytes: 2 * GB}
    expect(diskOk(tight)).toBe(true)
  })

  test('the hard floor is 3 GB, below the admission threshold', () => {
    expect(DISK.hardFloorBytes).toBe(3 * GB)
    expect(DISK.hardFloorBytes).toBeLessThan(DISK.thresholdBytes)
  })

  test('hostRunningClones counts the running clones of both platforms from the census, whichever platform asks', () => {
    const hostGuests = [tartGuest(vm('pr-qa-4-mac')), tartGuest(vm('pr-qa-base-mac')), parallelsGuest('pr-qa-7-win', 'windows'), parallelsGuest('pr-qa-8-win', 'windows', 'paused'), parallelsGuest('pr-qa-9-win', 'windows', 'suspended'), parallelsGuest('pr-qa-spike-macpd-base', 'macos')]
    expect(hostRunningClones(hostGuests)).toEqual({mac: 1, win: 2})
  })

  test('runningClones counts the QA clones that run, per platform', () => {
    const vms = [vm('pr-qa-1-win'), vm('pr-qa-2-win', 'stopped'), vm('pr-qa-3-win', 'paused'), vm('pr-qa-base-win-1'), vm('pr-qa-4-mac')]
    expect(runningClones('win', vms)).toEqual({mac: 0, win: 2})
    expect(runningClones('mac', vms)).toEqual({mac: 1, win: 0})
  })
})

describe('the hard floor', () => {
  test('lets a command act at or above the floor', () => {
    expect(hardFloorDecision(DISK.hardFloorBytes, 'vm exec')).toEqual({ok: true})
    expect(hardFloorDecision(50 * GB, 'vm push')).toEqual({ok: true})
  })

  test('refuses below the floor with exit 74 and names the free space', () => {
    expect(hardFloorDecision(2.5 * GB, 'vm record start')).toEqual({
      ok: false,
      code: EXIT.ioErr,
      reason: 'the host has 2.5 GB free, and vm record start needs at least 3.0 GB. Free disk space, then retry'
    })
  })

  test('sits below the vm up threshold', () => {
    expect(DISK.hardFloorBytes).toBeLessThan(DISK.thresholdBytes)
  })
})

describe('planSlotRelease', () => {
  test('releases the slot of a missing VM whose vm up exited, even while its owner runs', () => {
    const slot: Slot = {slot: 1, vm: 'pr-qa-5-win', owner: SELF, admitter: DEAD}
    expect(planSlotRelease([slot], [], LIVE)).toEqual([{slot, reason: 'pr-qa-5-win is missing and its vm up, pid 900, exited'}])
  })

  test('releases the ownerless slot of a missing VM whose vm up exited', () => {
    const slot: Slot = {slot: 1, vm: 'pr-qa-5-win', admitter: DEAD}
    expect(planSlotRelease([slot], [], LIVE)).toEqual([{slot, reason: 'pr-qa-5-win is missing and its vm up, pid 900, exited'}])
  })

  test('keeps the slot of a missing VM while its vm up still runs, because that up clones next', () => {
    expect(planSlotRelease([{slot: 1, vm: 'pr-qa-5-win', admitter: THIRD}], [], LIVE)).toEqual([])
  })

  test('releases a slot whose owner is confirmed dead and whose VM is gone', () => {
    const slot: Slot = {slot: 1, vm: 'pr-qa-5-win', owner: DEAD}
    expect(planSlotRelease([slot], [], LIVE)).toEqual([{slot, reason: 'pr-qa-5-win is missing and its owner, pid 900, exited'}])
  })

  test('releases a slot whose owner is dead and whose base is stopped after an image step died', () => {
    const slot: Slot = {slot: 2, vm: 'pr-qa-base-win-2', owner: DEAD}
    expect(planSlotRelease([slot], [vm('pr-qa-base-win-2', 'stopped')], LIVE).map(entry => entry.slot)).toEqual([slot])
  })

  test('releases a slot whose owner is dead and whose mac base is stopped, so the base rule follows pr-qa-base-mac', () => {
    const slot: Slot = {slot: 1, vm: 'pr-qa-base-mac', owner: DEAD}
    expect(planSlotRelease([slot], [vm('pr-qa-base-mac', 'stopped')], LIVE).map(entry => entry.slot)).toEqual([slot])
  })

  test('keeps the slot of a registered clone that is stopped, because a clone holds its slot in every state except missing', () => {
    expect(planSlotRelease([{slot: 1, vm: 'pr-qa-5-win', owner: DEAD}], [vm('pr-qa-5-win', 'stopped')], LIVE)).toEqual([])
  })

  test('keeps a slot whose owner is live', () => {
    expect(planSlotRelease([{slot: 1, vm: 'pr-qa-5-win', owner: OTHER}], [], LIVE)).toEqual([])
  })

  test('keeps a slot whose owner is dead while its clone is suspended or running', () => {
    const slots: Slot[] = [
      {slot: 1, vm: 'pr-qa-5-win', owner: DEAD},
      {slot: 2, vm: 'pr-qa-6-win', owner: DEAD}
    ]
    expect(planSlotRelease(slots, [vm('pr-qa-5-win', 'suspended'), vm('pr-qa-6-win', 'running')], LIVE)).toEqual([])
  })

  test('keeps a slot with no owner, which only vm down or the reclaim of its VM releases', () => {
    expect(planSlotRelease([{slot: 1, vm: 'pr-qa-5-win'}], [], LIVE)).toEqual([])
  })

  test('the next admission takes a slot that the plan released', () => {
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-5-win', owner: DEAD}]
    const released = planSlotRelease(slots, [], LIVE).map(entry => entry.slot)
    const remaining = slots.filter(slot => !released.includes(slot))
    expect(admit(winInput({slots: remaining}))).toEqual({kind: 'admit', slot: 1})
  })
})
