import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from './config'
import {VmError} from './errors'
import {leaseId, type Audio, type Lease, type Owner, type Proc, type StoredLease} from './lease'
import {callerFrom, fileLeaseLock, fileLeaseStore, guardOwner, prepareLease, readLeases, releaseLease, writeLease, type Caller, type LeaseShell} from './leases'
import {vmName, type VmId} from './naming'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {createFakeTart} from './test-support/fake-tart'
import {createMemoryLeases, createMemoryLock} from './test-support/memory-leases'
import {vmErrorFrom} from './test-support/vm-error'
import type {VmState} from './vm-types'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const BOOTED_AUDIO: Audio = {mic: 'loopback', access: 'granted'}
const SELF: Owner = {pid: 100, started: STARTED}
const OTHER: Owner = {pid: 200, started: STARTED}
const TABLE: Proc[] = [
  {pid: 100, ppid: 1, started: STARTED, command: 'claude'},
  {pid: 200, ppid: 1, started: STARTED, command: 'claude'}
]

const macLease = (pr: number, owner: Owner | undefined): Lease =>
  owner === undefined ? {version: 2, platform: 'mac', pr, audio: BOOTED_AUDIO} : {version: 2, platform: 'mac', pr, owner, audio: BOOTED_AUDIO}
const stored = (lease: Lease, file = `${vmName(leaseId(lease))}.json`): StoredLease => ({file, id: leaseId(lease), kind: 'known', lease})
const exitedLease = (pr: number): StoredLease => stored(macLease(pr, {pid: 300, started: STARTED}))
const v1Lease = (pr: number, owner: Owner): StoredLease => stored(macLease(pr, owner), `pr-qa-${pr}.json`)
const macRequest = (pr: number) => ({platform: 'mac', pr, audio: BOOTED_AUDIO}) as const

const collectingReport = () => {
  const notes: string[] = []
  const warnings: string[] = []
  return {notes, warnings, report: {note: (message: string) => void notes.push(message), warn: (message: string) => void warnings.push(message)}}
}

type World = {tart: ReturnType<typeof createFakeTart>; store: ReturnType<typeof createMemoryLeases>}
type SetupOptions = {owner: Owner | undefined; freshTable?: Proc[]; afterFirstRead?: (world: World) => void}

// afterFirstRead runs right after prepareLease takes its first snapshot, so a test can act as another session in that gap.
function setup(vms: Record<string, VmState>, leases: StoredLease[], {owner, freshTable = TABLE, afterFirstRead}: SetupOptions = {owner: SELF}) {
  const tart = createFakeTart(vms)
  const hypervisor = createMacHypervisor(tart.runner)
  const reads = {count: 0}
  const store = createMemoryLeases(leases, () => {
    reads.count += 1
    if (reads.count === 1) afterFirstRead?.({tart, store})
  })
  const lock = createMemoryLock()
  const sinks = collectingReport()
  const caller: Caller = {table: TABLE, owner}
  const prepare = (pr: number) => prepareLease(macRequest(pr), caller, hypervisor, {store: store.store, lock: lock.lock, readTable: () => freshTable}, sinks.report)
  return {tart, store, lock, sinks, prepare}
}

const heldLeases = (world: {store: {files: Map<string, StoredLease>}}) => [...world.store.files.values()]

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
        'refusing pr-qa-1-mac: pr-qa-1-mac is running and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>'
    })
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toEqual([exitedLease(1)])
    expect(world.sinks.notes).toEqual([])
    expect(world.sinks.warnings).toEqual([])
  })

  test('refuses a VM another live session owns with exit 73', () => {
    const other = stored(macLease(1, OTHER))
    const world = setup({'pr-qa-1-mac': 'running'}, [other])
    expect(refusalFrom(() => world.prepare(1))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-1-mac: pr-qa-1-mac belongs to pid 200, which is still running'})
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toEqual([other])
  })

  for (const [order, leases] of [
    ['v2 file listed first', [stored(macLease(12, SELF)), v1Lease(12, OTHER)]],
    ['v1 file listed first', [v1Lease(12, OTHER), stored(macLease(12, SELF))]]
  ] as const) {
    test(`refuses its own VM id while the installed vm holds a live v1 lease for it, ${order}`, () => {
      const world = setup({'pr-qa-12-mac': 'running', 'pr-qa-12': 'running'}, [...leases])
      expect(refusalFrom(() => world.prepare(12))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-12-mac: pr-qa-12 belongs to pid 200, which is still running'})
      expect(world.store.files.get('pr-qa-12.json')).toEqual(v1Lease(12, OTHER))
    })
  }

  test('takes over its own stopped VM whose owner exited, with a v2 lease', () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    world.prepare(1)
    expect(heldLeases(world)).toEqual([stored(macLease(1, SELF))])
  })

  test('takes a lease with no owner when no owner is known', () => {
    const world = setup({}, [], {owner: undefined})
    world.prepare(1)
    expect(heldLeases(world)).toStrictEqual([stored(macLease(1, undefined))])
  })

  test('returns the lease it took, so a failed boot can release exactly that lease', () => {
    const world = setup({}, [])
    expect(world.prepare(1)).toEqual(stored(macLease(1, SELF)))
  })

  test('warns about a stale VM of another PR, leaves it running, and takes the lease for its own PR', () => {
    const world = setup({'pr-qa-1-mac': 'running'}, [exitedLease(1)])
    world.prepare(2)
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toEqual([exitedLease(1), stored(macLease(2, SELF))])
    expect(world.sinks.warnings).toEqual(['pr-qa-1-mac is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1 mac'])
  })

  test('reclaims a stopped VM of another PR whose owner exited, and releases its lease', () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    world.prepare(2)
    expect([...world.tart.table.keys()]).toEqual([])
    expect(heldLeases(world)).toEqual([stored(macLease(2, SELF))])
    expect(world.sinks.notes).toEqual(['reclaimed pr-qa-1-mac: its owner, pid 300, exited'])
  })

  test('keeps the v1 lease of a reclaimed legacy VM, because the installed vm owns that file', () => {
    const world = setup({'pr-qa-1': 'stopped'}, [v1Lease(1, {pid: 300, started: STARTED})])
    world.prepare(2)
    expect([...world.tart.table.keys()]).toEqual([])
    expect(world.store.files.has('pr-qa-1.json')).toBe(true)
  })

  test('lets only one of two concurrent prepares on one VM id win', () => {
    const tart = createFakeTart({})
    const hypervisor = createMacHypervisor(tart.runner)
    const lock = createMemoryLock()
    const sinks = collectingReport()
    const refusals: number[] = []
    const store = createMemoryLeases([], () => {
      if (refusals.length > 0) return
      refusals.push(refusalFrom(() => prepareLease(macRequest(12), {table: TABLE, owner: OTHER}, hypervisor, {store: store.store, lock: lock.lock, readTable: () => TABLE}, sinks.report)).exitCode)
    })
    prepareLease(macRequest(12), {table: TABLE, owner: SELF}, hypervisor, {store: store.store, lock: lock.lock, readTable: () => TABLE}, sinks.report)
    expect(refusals).toEqual([EXIT.inUse])
    expect([...store.files.values()]).toEqual([stored(macLease(12, SELF))])
    expect([...lock.held]).toEqual([])
  })

  test('leaves a VM alone that another up cloned and booted after the first snapshot', () => {
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)], {
      owner: SELF,
      afterFirstRead: ({tart, store}) => {
        store.store.write(macLease(2, OTHER))
        tart.table.set('pr-qa-2-mac', 'running')
      }
    })
    world.prepare(1)
    expect([...world.tart.table]).toEqual([['pr-qa-2-mac', 'running']])
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(stored(macLease(2, OTHER)))
    expect(world.sinks.notes).toEqual([])
  })

  test('leaves a stopped VM alone when a fresh read shows its new owner, who started after the first process table', () => {
    const resumed: Owner = {pid: 400, started: STARTED}
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)], {
      owner: SELF,
      freshTable: [...TABLE, {pid: 400, ppid: 1, started: STARTED, command: 'claude'}],
      afterFirstRead: ({store}) => void store.store.write(macLease(2, resumed))
    })
    world.prepare(1)
    expect([...world.tart.table]).toEqual([['pr-qa-2-mac', 'stopped']])
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(stored(macLease(2, resumed)))
  })

  test('skips the reclaim of a VM whose lock another vm command holds', () => {
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)])
    world.lock.held.add('pr-qa-2-mac')
    world.prepare(1)
    expect([...world.tart.table]).toEqual([['pr-qa-2-mac', 'stopped']])
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(exitedLease(2))
    expect(world.sinks.notes).toEqual(['left pr-qa-2-mac alone: another vm command holds its lock'])
  })

  test('keeps its own ownerless lease when it reclaims the old ownerless clone of its VM id', () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [stored(macLease(1, undefined))], {owner: undefined})
    world.prepare(1)
    expect([...world.tart.table.keys()]).toEqual([])
    expect(heldLeases(world)).toStrictEqual([stored(macLease(1, undefined))])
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
const knownLeases = (dir: string) => readLeases(dir).flatMap(entry => (entry.kind === 'known' ? [entry.lease] : []))

describe('the lease files', () => {
  test('writeLease writes one file named for the VM, and readLeases reads it back', () => {
    withLeaseDir(dir => {
      expect(writeLease(dir, macLease(12, SELF))).toEqual(stored(macLease(12, SELF)))
      expect(readdirSync(dir)).toEqual(['pr-qa-12-mac.json'])
      expect(readLeases(dir)).toEqual([stored(macLease(12, SELF))])
    })
  })

  test('writeLease writes its temp file in a sibling directory, so the installed vm never lists it', () => {
    withLeaseDir(dir => {
      writeLease(dir, macLease(12, SELF))
      expect(readdirSync(dir)).toEqual(['pr-qa-12-mac.json'])
      expect(existsSync(`${dir}.tmp`)).toBe(true)
      expect(readdirSync(`${dir}.tmp`)).toEqual([])
    })
  })

  test('writeLease replaces the lease of the same VM id', () => {
    withLeaseDir(dir => {
      writeLease(dir, macLease(12, {pid: 300, started: STARTED}))
      writeLease(dir, macLease(12, SELF))
      expect(readdirSync(dir)).toEqual(['pr-qa-12-mac.json'])
      expect(knownLeases(dir)).toEqual([macLease(12, SELF)])
    })
  })

  test('readLeases reads a v1 file that the installed vm writes, next to a v2 win file', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-12.json'), `${JSON.stringify({vm: 'pr-qa-12', owner: SELF})}\n`)
      writeLease(dir, winLease)
      expect(readLeases(dir).sort((left, right) => left.file.localeCompare(right.file))).toEqual([stored(winLease), v1Lease(12, SELF)])
    })
  })

  test('readLeases reads a lease of a newer version as a holder with an unknown owner', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-12-mac.json'), '{"version":3,"platform":"mac","pr":12}')
      expect(readLeases(dir)).toEqual([{file: 'pr-qa-12-mac.json', id: {pr: 12, platform: 'mac'}, kind: 'unknown-version', version: 3}])
    })
  })

  test('readLeases skips a file it cannot parse, and keeps reading', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-2-mac.json'), '{"version":2,')
      writeLease(dir, macLease(4, SELF))
      expect(knownLeases(dir)).toEqual([macLease(4, SELF)])
    })
  })

  test('readLeases exits 69 on a read error other than a missing file, so a lease it cannot read never counts as no lease', () => {
    withLeaseDir(dir => {
      mkdirSync(join(dir, 'pr-qa-1-mac.json'), {recursive: true})
      const error = vmErrorFrom(() => readLeases(dir))
      expect(error.exitCode).toBe(EXIT.unavailable)
      expect(error.message).toStartWith(`could not read the lease ${join(dir, 'pr-qa-1-mac.json')}: `)
    })
  })

  test('readLeases ignores a file that is not JSON by name', () => {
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

  test('release removes the v2 file that still names the checked owner, and keeps the win lease of the same PR', () => {
    withLeaseDir(dir => {
      const checked = writeLease(dir, macLease(12, SELF))
      writeLease(dir, winLease)
      releaseLease(dir, checked)
      expect(readdirSync(dir)).toEqual(['pr-qa-12-win.json'])
    })
  })

  test('release keeps a lease whose owner changed after the check', () => {
    withLeaseDir(dir => {
      const checked = writeLease(dir, macLease(12, {pid: 300, started: STARTED}))
      writeLease(dir, macLease(12, OTHER))
      releaseLease(dir, checked)
      expect(knownLeases(dir)).toEqual([macLease(12, OTHER)])
    })
  })

  test('release keeps a v1 file whose owner is live', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      writeFileSync(join(dir, 'pr-qa-12.json'), JSON.stringify({vm: 'pr-qa-12', owner: OTHER}))
      releaseLease(dir, v1Lease(12, OTHER))
      expect(readdirSync(dir)).toEqual(['pr-qa-12.json'])
    })
  })

  test('the store writes a lease with no owner and warns that vm up never reclaims it while it runs', () => {
    withLeaseDir(dir => {
      const warnings: string[] = []
      const store = fileLeaseStore(dir, message => void warnings.push(message))
      store.write(macLease(12, undefined))
      expect(JSON.parse(readFileSync(join(dir, 'pr-qa-12-mac.json'), 'utf8'))).toEqual({version: 2, platform: 'mac', pr: 12, audio: BOOTED_AUDIO})
      expect(warnings).toEqual(['no owner found for pr-qa-12-mac, so vm up never reclaims it while it runs. Run vm down 12 mac when done'])
    })
  })
})

const MAC12: VmId = {pr: 12, platform: 'mac'}

const fakeClock = (onSleep: (elapsedMs: number) => void = () => {}) => {
  const state = {nowMs: 0, sleeps: 0}
  return {
    state,
    clock: {
      now: () => state.nowMs,
      sleep: (ms: number) => {
        state.nowMs += ms
        state.sleeps += 1
        onSleep(state.nowMs)
      }
    }
  }
}

const lockOptions = (clock: {now: () => number; sleep: (ms: number) => void}, alive: (pid: number) => boolean) => ({pid: 4242, isAlive: alive, clock, timeoutMs: 30_000, pollMs: 250})

const LOCK = 'pr-qa-12-mac.lock'

const plantLock = (dir: string, pid: number | undefined) => {
  rmSync(join(dir, LOCK), {recursive: true, force: true})
  mkdirSync(join(dir, LOCK), {recursive: true})
  writeFileSync(join(dir, LOCK, 'pid'), pid === undefined ? '' : `${pid}\n`)
}

const lockPid = (dir: string) => readFileSync(join(dir, LOCK, 'pid'), 'utf8')

describe('fileLeaseLock', () => {
  test('holds a lock directory with its pid while the body runs, and removes it after', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      const seen = lock.hold(MAC12, () => readFileSync(join(dir, 'pr-qa-12-mac.lock', 'pid'), 'utf8'))
      expect(seen).toBe('4242\n')
      expect(readdirSync(dir)).toEqual([])
    })
  })

  test('removes the lock when the body throws', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      expect(() =>
        lock.hold(MAC12, () => {
          throw new Error('boom')
        })
      ).toThrow('boom')
      expect(readdirSync(dir)).toEqual([])
    })
  })

  test('breaks a stale lock whose pid exited, then takes it', () => {
    withLeaseDir(dir => {
      plantLock(dir, 999)
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, pid => pid !== 999))
      expect(lock.hold(MAC12, () => readFileSync(join(dir, 'pr-qa-12-mac.lock', 'pid'), 'utf8'))).toBe('4242\n')
    })
  })

  test('waits for a live holder and takes the lock when the holder lets go', () => {
    withLeaseDir(dir => {
      plantLock(dir, 555)
      const clock = fakeClock(() => rmSync(join(dir, 'pr-qa-12-mac.lock'), {recursive: true, force: true}))
      const lock = fileLeaseLock(dir, lockOptions(clock.clock, () => true))
      expect(lock.hold(MAC12, () => 'ran')).toBe('ran')
      expect(clock.state.sleeps).toBe(1)
    })
  })

  test('exits 73 and names the pid when a live holder keeps the lock for 30 s', () => {
    withLeaseDir(dir => {
      plantLock(dir, 555)
      const clock = fakeClock()
      const lock = fileLeaseLock(dir, lockOptions(clock.clock, () => true))
      expect(refusalFrom(() => lock.hold(MAC12, () => 'ran'))).toEqual({
        exitCode: EXIT.inUse,
        message: 'pr-qa-12-mac is locked by pid 555, which is still running. Retry when it finishes'
      })
      expect(clock.state.nowMs).toBe(30_000)
      expect(readFileSync(join(dir, 'pr-qa-12-mac.lock', 'pid'), 'utf8')).toBe('555\n')
    })
  })

  test('creates the lock in one rename, so the lock directory never exists without its pid and no temp directory stays', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      const seen = lock.hold(MAC12, () => ({entries: readdirSync(dir), inside: readdirSync(join(dir, LOCK)), pid: lockPid(dir)}))
      expect(seen).toEqual({entries: [LOCK], inside: ['pid'], pid: '4242\n'})
      expect(readdirSync(dir)).toEqual([])
    })
  })

  test('tryHold reports busy at once when the rename meets a live lock, and leaves no temp directory', () => {
    withLeaseDir(dir => {
      plantLock(dir, 555)
      const clock = fakeClock()
      const lock = fileLeaseLock(dir, lockOptions(clock.clock, () => true))
      expect(lock.tryHold(MAC12, () => 'ran')).toEqual({held: false})
      expect(clock.state.sleeps).toBe(0)
      expect(readdirSync(dir)).toEqual([LOCK])
      expect(lockPid(dir)).toBe('555\n')
    })
  })

  test('tryHold takes a free lock, runs the body, and removes the lock', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      expect(lock.tryHold(MAC12, () => lockPid(dir))).toEqual({held: true, result: '4242\n'})
      expect(readdirSync(dir)).toEqual([])
    })
  })

  test('lets only one of two commands that break one stale lock hold it', () => {
    withLeaseDir(dir => {
      plantLock(dir, 999)
      const first = {done: false}
      const alive = (pid: number) => {
        if (pid === 999 && !first.done) {
          first.done = true
          plantLock(dir, 1111)
        }
        return pid !== 999
      }
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, alive))
      expect(lock.tryHold(MAC12, () => 'ran')).toEqual({held: false})
      expect(lockPid(dir)).toBe('1111\n')
      expect(readdirSync(dir)).toEqual([LOCK])
    })
  })

  test('does not break a stale lock while another command holds the break guard', () => {
    withLeaseDir(dir => {
      plantLock(dir, 999)
      mkdirSync(join(dir, `${LOCK}.break`))
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, pid => pid !== 999))
      expect(refusalFrom(() => lock.hold(MAC12, () => 'ran'))).toEqual({
        exitCode: EXIT.inUse,
        message: `pr-qa-12-mac is locked by pid 999, which exited, and another vm command holds ${join(dir, `${LOCK}.break`)}. If no vm command runs, remove it`
      })
      expect(lockPid(dir)).toBe('999\n')
    })
  })

  test('removes only its own lock when it lets go', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      lock.hold(MAC12, () => plantLock(dir, 777))
      expect(lockPid(dir)).toBe('777\n')
    })
  })

  test('exits 73 and names the lock directory when the lock has no pid', () => {
    withLeaseDir(dir => {
      plantLock(dir, undefined)
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      expect(refusalFrom(() => lock.hold(MAC12, () => 'ran'))).toEqual({
        exitCode: EXIT.inUse,
        message: `pr-qa-12-mac is locked, and the lock names no pid. If no vm command runs, remove ${join(dir, 'pr-qa-12-mac.lock')}`
      })
    })
  })
})

const testShell = (leases: StoredLease[], readTable: () => Proc[] = () => TABLE): LeaseShell & {files: Map<string, StoredLease>} => {
  const memory = createMemoryLeases(leases)
  return {files: memory.files, store: memory.store, lock: createMemoryLock().lock, readTable, readCaller: env => callerFrom(env, readTable())}
}

describe('guardOwner', () => {
  const mac1: VmId = {pr: 1, platform: 'mac'}
  const asSelf = {QA_VM_OWNER_PID: '100'}

  test('refuses with exit 73 when a different live session holds the lease', () => {
    expect(refusalFrom(() => guardOwner(mac1, asSelf, testShell([stored(macLease(1, OTHER))])))).toEqual({
      exitCode: EXIT.inUse,
      message: 'refusing pr-qa-1-mac: pr-qa-1-mac belongs to pid 200, which is still running'
    })
  })

  for (const [order, leases] of [
    ['v2 file listed first', [stored(macLease(12, SELF)), v1Lease(12, OTHER)]],
    ['v1 file listed first', [v1Lease(12, OTHER), stored(macLease(12, SELF))]]
  ] as const) {
    test(`refuses exec on its own VM while the installed vm holds a live v1 lease for the VM id, ${order}`, () => {
      expect(refusalFrom(() => guardOwner(MAC12, asSelf, testShell([...leases])))).toEqual({
        exitCode: EXIT.inUse,
        message: 'refusing pr-qa-12-mac: pr-qa-12 belongs to pid 200, which is still running'
      })
    })
  }

  test('refuses a caller with no known owner when a live session holds the lease', () => {
    expect(refusalFrom(() => guardOwner(mac1, {}, testShell([stored(macLease(1, OTHER))]))).exitCode).toBe(EXIT.inUse)
  })

  test('allows the caller its own lease, and returns the leases it checked', () => {
    expect(guardOwner(mac1, asSelf, testShell([stored(macLease(1, SELF))]))).toEqual([stored(macLease(1, SELF))])
  })

  test('allows the caller when the holder exited', () => {
    expect(() => guardOwner(mac1, asSelf, testShell([exitedLease(1)]))).not.toThrow()
  })

  test('allows the caller when a live session holds only the lease of another PR', () => {
    expect(() => guardOwner(mac1, asSelf, testShell([stored(macLease(2, OTHER))]))).not.toThrow()
  })

  test('refuses with exit 69 when it cannot read the process table', () => {
    const broken = (): Proc[] => {
      throw new Error('ps: not found')
    }
    expect(refusalFrom(() => guardOwner(mac1, asSelf, testShell([], broken)))).toEqual({
      exitCode: EXIT.unavailable,
      message: 'could not check who owns pr-qa-1-mac, so it was left alone: ps: not found'
    })
  })

  test('throws a VmError, so main prints the refusal and exits with its code', () => {
    expect(() => guardOwner(mac1, asSelf, testShell([stored(macLease(1, OTHER))]))).toThrow(VmError)
  })
})
