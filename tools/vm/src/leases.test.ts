import {describe, expect, test} from 'bun:test'
import {EXIT} from './config'
import {VmError} from './errors'
import type {Lease, Owner, Proc, Vm} from './lease'
import {prepareLease, type ILeaseStore, type Ownership} from './leases'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {createFakeTart} from './test-support/fake-tart'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const SELF: Owner = {pid: 100, started: STARTED}
const TABLE: Proc[] = [
  {pid: 100, ppid: 1, started: STARTED, command: 'claude'},
  {pid: 200, ppid: 1, started: STARTED, command: 'claude'}
]

const memoryLeases = (initial: Lease[]) => {
  const held = new Map(initial.map(lease => [lease.vm, lease]))
  const store: ILeaseStore = {
    read: () => [...held.values()],
    take: (vm, owner) => void (owner === undefined ? held.delete(vm) : held.set(vm, {vm, owner})),
    release: vm => void held.delete(vm)
  }
  return {held, store}
}

const collectingReport = () => {
  const notes: string[] = []
  const warnings: string[] = []
  return {notes, warnings, report: {note: (message: string) => void notes.push(message), warn: (message: string) => void warnings.push(message)}}
}

function setup(vms: Record<string, Vm['state']>, leases: Lease[]) {
  const tart = createFakeTart(vms)
  const hypervisor = createMacHypervisor(tart.runner)
  const store = memoryLeases(leases)
  const sinks = collectingReport()
  const ownership = (): Ownership => ({vms: Object.entries(vms).map(([name, state]) => ({name, state})), table: TABLE, leases: store.store.read(), owner: SELF})
  const prepare = (vm: string) => prepareLease(vm, ownership(), hypervisor, store.store, sinks.report)
  return {tart, store, sinks, prepare}
}

const refusalFrom = (action: () => void): {exitCode: number; message: string} | undefined => {
  try {
    action()
    return undefined
  } catch (error) {
    if (error instanceof VmError) return {exitCode: error.exitCode, message: error.message}
    throw error
  }
}

const exitedLease =(vm: string): Lease => ({vm, owner: {pid: 300, started: STARTED}})

describe('prepareLease for vm up', () => {
  test('refuses its own occupied VM whose owner exited with exit 75, and changes nothing', () => {
    const world = setup({'pr-qa-1': 'running'}, [exitedLease('pr-qa-1')])
    expect(refusalFrom(() => world.prepare('pr-qa-1'))).toEqual({
      exitCode: EXIT.tempFail,
      message:
        'refusing pr-qa-1: pr-qa-1 is running and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1, then vm up'
    })
    expect([...world.tart.table]).toEqual([['pr-qa-1', 'running']])
    expect([...world.store.held.values()]).toEqual([exitedLease('pr-qa-1')])
    expect(world.sinks.notes).toEqual([])
    expect(world.sinks.warnings).toEqual([])
  })

  test('refuses a VM another live session owns with exit 73', () => {
    const other: Lease = {vm: 'pr-qa-1', owner: {pid: 200, started: STARTED}}
    const world = setup({'pr-qa-1': 'running'}, [other])
    expect(refusalFrom(() => world.prepare('pr-qa-1'))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-1: pr-qa-1 belongs to pid 200, which is still running'})
    expect([...world.tart.table]).toEqual([['pr-qa-1', 'running']])
    expect([...world.store.held.values()]).toEqual([other])
  })

  test('takes over its own stopped VM whose owner exited', () => {
    const world = setup({'pr-qa-1': 'stopped'}, [exitedLease('pr-qa-1')])
    world.prepare('pr-qa-1')
    expect([...world.store.held.values()]).toEqual([{vm: 'pr-qa-1', owner: SELF}])
  })

  test('warns about a stale VM of another PR, leaves it running, and takes the lease for its own PR', () => {
    const world = setup({'pr-qa-1': 'running'}, [exitedLease('pr-qa-1')])
    world.prepare('pr-qa-2')
    expect([...world.tart.table]).toEqual([['pr-qa-1', 'running']])
    expect([...world.store.held.values()]).toEqual([exitedLease('pr-qa-1'), {vm: 'pr-qa-2', owner: SELF}])
    expect(world.sinks.warnings).toEqual(['pr-qa-1 is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1'])
  })

  test('reclaims a stopped VM of another PR whose owner exited, and releases its lease', () => {
    const world = setup({'pr-qa-1': 'stopped'}, [exitedLease('pr-qa-1')])
    world.prepare('pr-qa-2')
    expect([...world.tart.table.keys()]).toEqual([])
    expect([...world.store.held.values()]).toEqual([{vm: 'pr-qa-2', owner: SELF}])
    expect(world.sinks.notes).toEqual(['reclaimed pr-qa-1: its owner, pid 300, exited'])
  })
})
