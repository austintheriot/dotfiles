import {describe, expect, test} from 'bun:test'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Slot} from './admission'
import {EXIT} from './config'
import {holdingsOf} from './leases'
import {teardownPlan} from './teardown'
import {applyTeardown, releaseHeld} from './teardown-shell'
import {createMemoryHypervisor} from './test-support/memory-hypervisor'
import {createMemoryLeases, createMemoryLock, createMemorySlots} from './test-support/memory-leases'
import {vmErrorFrom} from './test-support/vm-error'

const VM = 'pr-qa-7-win'
const NO_PULL_DIR = join(tmpdir(), 'vm-teardown-shell-test-no-pull-dir')

function setup(slots: Slot[]) {
  const vms = createMemoryHypervisor({[VM]: 'running', 'pr-qa-8-win': 'running'})
  const slotStore = createMemorySlots(slots)
  const leases = createMemoryLeases([])
  const lock = createMemoryLock()
  const held = holdingsOf({vm: VM, clone: true, leases: [], slots: slotStore.store.read().filter(slot => slot.vm === VM), pullDir: NO_PULL_DIR})
  return {vms, slots: slotStore, lock, held, shell: {store: leases.store, slots: slotStore.store, lock: lock.lock}}
}

describe('applyTeardown', () => {
  test('releases every slot record that names the VM, and keeps the slot of another VM', () => {
    const world = setup([
      {slot: 1, vm: VM},
      {slot: 2, vm: VM},
      {slot: 3, vm: 'pr-qa-8-win'}
    ])
    expect(applyTeardown(teardownPlan(world.held.acquired), {vm: VM, hypervisor: world.vms.hypervisor, held: world.held}, world.shell)).toEqual([])
    expect(world.slots.store.read()).toEqual([{slot: 3, vm: 'pr-qa-8-win'}])
    expect([...world.vms.table.keys()]).toEqual(['pr-qa-8-win'])
  })
})

describe('releaseHeld', () => {
  test('refuses with 69 and releases nothing when the process already holds a per-VM lock', () => {
    const world = setup([{slot: 1, vm: VM}])
    const error = world.lock.lock.hold({pr: 8, platform: 'win'}, () => vmErrorFrom(() => releaseHeld({pr: 7, platform: 'win'}, world.vms.hypervisor, world.held, world.shell)))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('lock order')
    expect([...world.vms.table.keys()]).toEqual([VM, 'pr-qa-8-win'])
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: VM}])
  })

  test('releases what it holds under the lock of its own VM id', () => {
    const world = setup([{slot: 1, vm: VM}])
    const lockedDuring: string[][] = []
    const watching = {...world.vms.hypervisor, destroy: (vm: string) => void (lockedDuring.push([...world.lock.held]), world.vms.hypervisor.destroy(vm))}
    expect(releaseHeld({pr: 7, platform: 'win'}, watching, world.held, world.shell)).toEqual([])
    expect(lockedDuring).toEqual([[VM]])
    expect(world.slots.store.read()).toEqual([])
  })
})
