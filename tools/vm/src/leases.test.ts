import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from './config'
import {VmError} from './errors'
import {leaseId, type Audio, type Lease, type Owner, type Proc} from './lease'
import {fileLeaseStore, guardOwner, prepareLease, readLeases, writeLease, type ILeaseStore, type Ownership} from './leases'
import {vmName, type VmId} from './naming'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {createFakeTart} from './test-support/fake-tart'
import {vmErrorFrom} from './test-support/vm-error'
import type {VmState} from './vm-types'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const BOOTED_AUDIO: Audio = {mic: 'loopback', access: 'granted'}
const SELF: Owner = {pid: 100, started: STARTED}
const TABLE: Proc[] = [
  {pid: 100, ppid: 1, started: STARTED, command: 'claude'},
  {pid: 200, ppid: 1, started: STARTED, command: 'claude'}
]

const macLease = (pr: number, owner: Owner | undefined): Lease =>
  owner === undefined ? {version: 2, platform: 'mac', pr, audio: BOOTED_AUDIO} : {version: 2, platform: 'mac', pr, owner, audio: BOOTED_AUDIO}
const exitedLease = (pr: number): Lease => macLease(pr, {pid: 300, started: STARTED})
const macRequest = (pr: number) => ({platform: 'mac', pr, audio: BOOTED_AUDIO}) as const

const memoryLeases = (initial: Lease[]) => {
  const held = new Map(initial.map(lease => [vmName(leaseId(lease)), lease]))
  const store: ILeaseStore = {
    read: () => [...held.values()],
    write: lease => void held.set(vmName(leaseId(lease)), lease),
    release: id => void held.delete(vmName(id))
  }
  return {held, store}
}

const collectingReport = () => {
  const notes: string[] = []
  const warnings: string[] = []
  return {notes, warnings, report: {note: (message: string) => void notes.push(message), warn: (message: string) => void warnings.push(message)}}
}

function setup(vms: Record<string, VmState>, leases: Lease[], {owner}: {owner: Owner | undefined} = {owner: SELF}) {
  const tart = createFakeTart(vms)
  const hypervisor = createMacHypervisor(tart.runner)
  const store = memoryLeases(leases)
  const sinks = collectingReport()
  const ownership = (): Ownership => ({vms: Object.entries(vms).map(([name, state]) => ({name, state})), table: TABLE, leases: store.store.read(), owner})
  const prepare = (pr: number) => prepareLease(macRequest(pr), ownership(), hypervisor, store.store, sinks.report)
  return {tart, store, sinks, prepare}
}

const refusalFrom = (action: () => void): {exitCode: number; message: string} => {
  const error = vmErrorFrom(action)
  return {exitCode: error.exitCode, message: error.message}
}

describe('prepareLease for vm up', () => {
  test('refuses its own occupied VM whose owner exited with exit 75, and changes nothing', () => {
    const world = setup({'pr-qa-1-mac': 'running'}, [exitedLease(1)])
    expect(refusalFrom(() => world.prepare(1))).toEqual({
      exitCode: EXIT.tempFail,
      message:
        'refusing pr-qa-1-mac: pr-qa-1-mac is running and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1, then vm up'
    })
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect([...world.store.held.values()]).toEqual([exitedLease(1)])
    expect(world.sinks.notes).toEqual([])
    expect(world.sinks.warnings).toEqual([])
  })

  test('refuses a VM another live session owns with exit 73', () => {
    const other = macLease(1, {pid: 200, started: STARTED})
    const world = setup({'pr-qa-1-mac': 'running'}, [other])
    expect(refusalFrom(() => world.prepare(1))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-1-mac: pr-qa-1-mac belongs to pid 200, which is still running'})
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect([...world.store.held.values()]).toEqual([other])
  })

  test('refuses when another live session holds the lease of the VM id, even when only its legacy VM exists', () => {
    const world = setup({'pr-qa-1': 'running'}, [macLease(1, {pid: 200, started: STARTED})])
    expect(refusalFrom(() => world.prepare(1)).exitCode).toBe(EXIT.inUse)
    expect([...world.tart.table]).toEqual([['pr-qa-1', 'running']])
  })

  test('takes over its own stopped VM whose owner exited, with a v2 lease', () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    world.prepare(1)
    expect([...world.store.held.values()]).toEqual([macLease(1, SELF)])
  })

  test('takes a lease with no owner when no owner is known', () => {
    const world = setup({}, [], {owner: undefined})
    world.prepare(1)
    expect([...world.store.held.values()]).toStrictEqual([macLease(1, undefined)])
  })

  test('warns about a stale VM of another PR, leaves it running, and takes the lease for its own PR', () => {
    const world = setup({'pr-qa-1-mac': 'running'}, [exitedLease(1)])
    world.prepare(2)
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect([...world.store.held.values()]).toEqual([exitedLease(1), macLease(2, SELF)])
    expect(world.sinks.warnings).toEqual(['pr-qa-1-mac is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1'])
  })

  test('reclaims a stopped VM of another PR whose owner exited, and releases its lease', () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    world.prepare(2)
    expect([...world.tart.table.keys()]).toEqual([])
    expect([...world.store.held.values()]).toEqual([macLease(2, SELF)])
    expect(world.sinks.notes).toEqual(['reclaimed pr-qa-1-mac: its owner, pid 300, exited'])
  })
})

const withLeaseDir = (body: (dir: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), 'vm-leases-'))
  try {
    body(join(root, 'vm-leases'))
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

const winLease: Lease = {version: 2, platform: 'win', pr: 12, slot: 1, owner: SELF, audio: {mic: 'host', access: 'prompt'}}

describe('the lease files', () => {
  test('writeLease writes one file named for the VM, and readLeases reads it back', () => {
    withLeaseDir(dir => {
      writeLease(dir, macLease(12, SELF))
      expect(readdirSync(dir)).toEqual(['pr-qa-12-mac.json'])
      expect(readLeases(dir)).toEqual([macLease(12, SELF)])
    })
  })

  test('writeLease replaces the lease of the same VM id', () => {
    withLeaseDir(dir => {
      writeLease(dir, exitedLease(12))
      writeLease(dir, macLease(12, SELF))
      expect(readdirSync(dir)).toEqual(['pr-qa-12-mac.json'])
      expect(readLeases(dir)).toEqual([macLease(12, SELF)])
    })
  })

  test('readLeases reads a v1 file that the installed vm writes, next to a v2 win file', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-12.json'), `${JSON.stringify({vm: 'pr-qa-12', owner: SELF})}\n`)
      writeLease(dir, winLease)
      expect(readLeases(dir).sort((left, right) => left.platform.localeCompare(right.platform))).toEqual([macLease(12, SELF), winLease])
    })
  })

  test('readLeases skips a file it cannot parse or read, and keeps reading', () => {
    withLeaseDir(dir => {
      mkdirSync(join(dir, 'pr-qa-1-mac.json'), {recursive: true})
      writeFileSync(join(dir, 'pr-qa-2-mac.json'), '{"version":2,')
      writeFileSync(join(dir, 'pr-qa-3-mac.json'), '{"version":9}')
      writeLease(dir, macLease(4, SELF))
      expect(readLeases(dir)).toEqual([macLease(4, SELF)])
    })
  })

  test('readLeases ignores a file that is not JSON by name, such as a temp file', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, '.pr-qa-1-mac.json.123.tmp'), JSON.stringify(macLease(1, SELF)))
      expect(readLeases(dir)).toEqual([])
    })
  })

  test('readLeases is empty when the lease directory does not exist', () => {
    withLeaseDir(dir => {
      expect(readLeases(dir)).toEqual([])
    })
  })

  test('release removes the v2 file and the v1 file of a mac VM id, and leaves the win lease of the same PR', () => {
    withLeaseDir(dir => {
      const store = fileLeaseStore(dir, () => {})
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-12.json'), JSON.stringify({vm: 'pr-qa-12', owner: SELF}))
      store.write(macLease(12, SELF))
      store.write(winLease)
      store.release({pr: 12, platform: 'mac'})
      expect(readdirSync(dir)).toEqual(['pr-qa-12-win.json'])
    })
  })

  test('the store writes a lease with no owner and warns that only vm down removes the occupied VM', () => {
    withLeaseDir(dir => {
      const warnings: string[] = []
      const store = fileLeaseStore(dir, message => void warnings.push(message))
      store.write(macLease(12, undefined))
      expect(JSON.parse(readFileSync(join(dir, 'pr-qa-12-mac.json'), 'utf8'))).toEqual({version: 2, platform: 'mac', pr: 12, audio: BOOTED_AUDIO})
      expect(warnings).toEqual(['no owner found for pr-qa-12-mac, so vm up never reclaims it while it runs. Run vm down when done'])
    })
  })
})

describe('guardOwner', () => {
  const mac1: VmId = {pr: 1, platform: 'mac'}
  const asSelf = {QA_VM_OWNER_PID: '100'}

  test('refuses with exit 73 when a different live session holds the lease', () => {
    const leases = memoryLeases([macLease(1, {pid: 200, started: STARTED})])
    expect(refusalFrom(() => guardOwner(mac1, asSelf, leases.store, () => TABLE))).toEqual({
      exitCode: EXIT.inUse,
      message: 'refusing pr-qa-1-mac: pr-qa-1-mac belongs to pid 200, which is still running'
    })
  })

  test('refuses a caller with no known owner when a live session holds the lease', () => {
    const leases = memoryLeases([macLease(1, {pid: 200, started: STARTED})])
    expect(refusalFrom(() => guardOwner(mac1, {}, leases.store, () => TABLE)).exitCode).toBe(EXIT.inUse)
  })

  test('allows the caller its own lease', () => {
    const leases = memoryLeases([macLease(1, SELF)])
    expect(() => guardOwner(mac1, asSelf, leases.store, () => TABLE)).not.toThrow()
  })

  test('allows the caller when the holder exited', () => {
    const leases = memoryLeases([exitedLease(1)])
    expect(() => guardOwner(mac1, asSelf, leases.store, () => TABLE)).not.toThrow()
  })

  test('allows the caller when a live session holds only the lease of another PR', () => {
    const leases = memoryLeases([macLease(2, {pid: 200, started: STARTED})])
    expect(() => guardOwner(mac1, asSelf, leases.store, () => TABLE)).not.toThrow()
  })

  test('refuses with exit 69 when it cannot read the process table', () => {
    const leases = memoryLeases([])
    const broken = (): Proc[] => {
      throw new Error('ps: not found')
    }
    expect(refusalFrom(() => guardOwner(mac1, asSelf, leases.store, broken))).toEqual({
      exitCode: EXIT.unavailable,
      message: 'could not check who owns pr-qa-1-mac, so it was left alone: ps: not found'
    })
  })

  test('throws a VmError, so main prints the refusal and exits with its code', () => {
    const leases = memoryLeases([macLease(1, {pid: 200, started: STARTED})])
    expect(() => guardOwner(mac1, asSelf, leases.store, () => TABLE)).toThrow(VmError)
  })
})
