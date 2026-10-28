import {describe, expect, test} from 'bun:test'
import {existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Slot, WinCapacity} from './admission'
import {EXIT} from './config'
import {VmError} from './errors'
import {leaseId, type Audio, type Lease, type Owner, type Proc, type StoredLease} from './lease'
import {
  callerFrom,
  fileLeaseLock,
  fileLeaseStore,
  guardOwner,
  prepareLease,
  readLeases,
  releaseLease,
  replaceOldClone,
  writeLease,
  type LeaseShell,
  type Placement,
  type UpRequest
} from './leases'
import {baseName, vmName, type VmId} from './naming'
import {ADMISSION_WAIT_MS, HOLDER_WORST_CASE_MS, RECLAIM_LIMIT, VM_LOCK_POLL_MS, VM_LOCK_TIMEOUT_MS} from './admission-budget'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {memoryBundleStore} from './platform/win/bundles'
import {fakePrlctl, fakeVm, type FakeVm} from './platform/win/fake-prlctl'
import {createRealPrlctl} from './platform/win/prlctl'
import {installedParallelsGuests} from './platform/win/parallels-host'
import type {RunResult} from './proc'
import {LAUNCH_POLL_MS, LAUNCH_TIMEOUT_MS, PRLCTL_TIMEOUT_MS, TART_CLONE_TIMEOUT_MS, TART_DELETE_TIMEOUT_MS, TART_LIST_TIMEOUT_MS, TART_STOP_TIMEOUT_MS} from './platform/time-bounds'
import type {Hypervisors, IHypervisor} from './platform/types'
import {createFakeTart, type TartFailures} from './test-support/fake-tart'
import {createMemoryHypervisor} from './test-support/memory-hypervisor'
import {createMemoryAdmission, createMemoryLeases, createMemoryLock, createMemorySlots} from './test-support/memory-leases'
import {vmErrorFrom} from './test-support/vm-error'
import {withFifo} from './test-support/fifo'
import type {VmState} from './vm-types'

const GB = 2 ** 30
const STARTED = 'Wed Oct 14 10:00:21 2026'
const BOOTED_AUDIO: Audio = {mic: 'loopback', access: 'granted'}
const WIN_AUDIO: Audio = {mic: 'none', access: 'prompt'}
const SELF: Owner = {pid: 100, started: STARTED}
const OTHER: Owner = {pid: 200, started: STARTED}
const DEAD: Owner = {pid: 900, started: STARTED}
const TABLE: Proc[] = [
  {pid: 100, ppid: 1, started: STARTED, command: 'claude'},
  {pid: 200, ppid: 1, started: STARTED, command: 'claude'}
]

const macLease = (pr: number, owner: Owner | undefined): Lease =>
  owner === undefined ? {version: 2, platform: 'mac', pr, audio: BOOTED_AUDIO} : {version: 2, platform: 'mac', pr, owner, audio: BOOTED_AUDIO}
const stored = (lease: Lease, file = `${vmName(leaseId(lease))}.json`): StoredLease => ({file, id: leaseId(lease), kind: 'known', lease})
const exitedLease = (pr: number): StoredLease => stored(macLease(pr, {pid: 300, started: STARTED}))
const v1Lease = (pr: number, owner: Owner): StoredLease => stored(macLease(pr, owner), `pr-qa-${pr}.json`)
const macRequest = (pr: number): UpRequest => ({platform: 'mac', pr, audio: BOOTED_AUDIO, window: false})
const winRequest = (pr: number): UpRequest => ({platform: 'win', pr, audio: WIN_AUDIO, window: false})

const MAC_PLACEMENT: Placement = {capacity: {kind: 'guests', max: 2}, base: () => 'pr-qa-base-mac'}
const winPlacement = (winCapacity: WinCapacity): Placement => ({capacity: {kind: 'slots'}, winCapacity, base: slot => baseName('win', slot)})

const ADMITTER: Owner = {pid: 500, started: STARTED}
const SESSION_EXITED: Proc[] = TABLE.filter(row => row.pid !== SELF.pid)
const WITH_ADMITTER: Proc[] = [...TABLE, {pid: ADMITTER.pid, ppid: SELF.pid, started: STARTED, command: 'bun'}]

const on = (platform: 'mac' | 'win', hypervisor: IHypervisor): Hypervisors => (platform === 'mac' ? {mac: hypervisor} : {win: hypervisor})

const collectingReport = () => {
  const notes: string[] = []
  const warnings: string[] = []
  return {notes, warnings, report: {note: (message: string) => void notes.push(message), warn: (message: string) => void warnings.push(message)}}
}

type World = {tart: ReturnType<typeof createFakeTart>; store: ReturnType<typeof createMemoryLeases>}
type SetupOptions = {
  owner: Owner | undefined
  freshTable?: Proc[]
  afterFirstRead?: (world: World) => void
  freeBytes?: number
  slots?: Slot[]
  placement?: Placement
  tart?: Partial<TartFailures>
  others?: Hypervisors
  pullDir?: string
  parallels?: FakeVm[]
  prlctlList?: RunResult
  partials?: string[]
}

const NO_PULL_DIR = join(tmpdir(), 'vm-leases-test-no-pull-dir')
const CLONE_DIR = '/Users/qauser/Parallels'

// afterFirstRead runs right after prepareLease takes its first snapshot, so a test can act as another session in that gap.
function setup(vms: Record<string, VmState>, leases: StoredLease[], options: SetupOptions = {owner: SELF}) {
  const {owner, freshTable = TABLE, afterFirstRead, freeBytes = 100 * GB, slots = [], placement = MAC_PLACEMENT, tart: failures = {}, others = {}, pullDir = NO_PULL_DIR, parallels = [], prlctlList, partials = []} = options
  const tart = createFakeTart(vms, failures)
  const hypervisor = createMacHypervisor(tart.runner, tart)
  const reads = {count: 0}
  const store = createMemoryLeases(leases, () => {
    reads.count += 1
    if (reads.count === 1) afterFirstRead?.({tart, store})
  })
  const lock = createMemoryLock()
  const admission = createMemoryAdmission()
  const slotStore = createMemorySlots(slots)
  const sinks = collectingReport()
  const prlctl = fakePrlctl(parallels)
  // prlctlList runs the real prlctl wrapper over one canned result, so its failure and time-bound errors are the real ones.
  const parallelsGuests = prlctlList === undefined ? () => prlctl.list() : installedParallelsGuests(() => true, () => createRealPrlctl(() => prlctlList))
  const bundles = memoryBundleStore()
  partials.forEach(path => bundles.seed(path, {'config.pvs': '<ParallelsVirtualMachine/>'}))
  const shell = {store: store.store, lock: lock.lock, readTable: () => freshTable, admission: admission.admission, slots: slotStore.store, freeBytes: () => freeBytes, selfPid: ADMITTER.pid, pullDir, parallelsGuests, clones: {bundles, dir: CLONE_DIR}}
  const prepareAs = (request: UpRequest, onHypervisor: IHypervisor = hypervisor) => prepareLease(request, () => owner, {...others, ...on(request.platform, onHypervisor)}, placement, shell, sinks.report)
  const prepare = (pr: number) => prepareAs(macRequest(pr))
  return {tart, hypervisor, store, lock, admission, slots: slotStore, sinks, shell, bundles, prepare, prepareAs}
}

const heldLeases = (world: {store: {files: Map<string, StoredLease>}}) => [...world.store.files.values()]

const refusalFrom = (action: () => void): {exitCode: number; message: string} => {
  const error = vmErrorFrom(action)
  return {exitCode: error.exitCode, message: error.message}
}

async function rejectionOf(action: () => Promise<unknown>): Promise<{exitCode: number; message: string}> {
  const outcome = await action().then(
    () => undefined,
    (error: unknown) => error
  )
  if (!(outcome instanceof VmError)) throw new Error(`expected a VmError, got ${String(outcome)}`)
  return {exitCode: outcome.exitCode, message: outcome.message}
}

describe('prepareLease for vm up', () => {
  test('refuses its own occupied VM whose owner exited with exit 73, because no retry clears it, and changes nothing', async () => {
    const world = setup({'pr-qa-1-mac': 'running'}, [exitedLease(1)])
    expect(await rejectionOf(() => world.prepare(1))).toEqual({
      exitCode: EXIT.inUse,
      message:
        'refusing pr-qa-1-mac: pr-qa-1-mac is running and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>'
    })
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toEqual([exitedLease(1)])
    expect(world.sinks.notes).toEqual([])
    expect(world.sinks.warnings).toEqual([])
  })

  test('refuses a VM another live session owns with exit 73', async () => {
    const other = stored(macLease(1, OTHER))
    const world = setup({'pr-qa-1-mac': 'running'}, [other])
    expect(await rejectionOf(() => world.prepare(1))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-1-mac: pr-qa-1-mac belongs to pid 200, which is still running'})
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toEqual([other])
  })

  for (const [order, leases] of [
    ['v2 file listed first', [stored(macLease(12, SELF)), v1Lease(12, OTHER)]],
    ['v1 file listed first', [v1Lease(12, OTHER), stored(macLease(12, SELF))]]
  ] as const) {
    test(`refuses its own VM id while the installed vm holds a live v1 lease for it, ${order}`, async () => {
      const world = setup({'pr-qa-12-mac': 'running', 'pr-qa-12': 'running'}, [...leases])
      expect(await rejectionOf(() => world.prepare(12))).toEqual({exitCode: EXIT.inUse, message: 'refusing pr-qa-12-mac: pr-qa-12 belongs to pid 200, which is still running'})
      expect(world.store.files.get('pr-qa-12.json')).toEqual(v1Lease(12, OTHER))
    })
  }

  test('takes over its own stopped VM whose owner exited, with a v2 lease and a fresh clone', async () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    await world.prepare(1)
    expect(heldLeases(world)).toEqual([stored(macLease(1, SELF))])
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(world.sinks.notes).toEqual([])
  })

  test('takes a lease with no owner when no owner is known', async () => {
    const world = setup({}, [], {owner: undefined})
    await world.prepare(1)
    expect(heldLeases(world)).toStrictEqual([stored(macLease(1, undefined))])
  })

  test('returns the lease it took, so a failed boot can release exactly that lease', async () => {
    const world = setup({}, [])
    expect(await world.prepare(1)).toEqual(stored(macLease(1, SELF)))
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
  })

  test('warns about a stale VM of another PR, leaves it running, and takes the lease for its own PR', async () => {
    const world = setup({'pr-qa-1-mac': 'running'}, [exitedLease(1)])
    await world.prepare(2)
    expect([...world.tart.table]).toEqual([
      ['pr-qa-1-mac', 'running'],
      ['pr-qa-2-mac', 'running']
    ])
    expect(heldLeases(world)).toEqual([exitedLease(1), stored(macLease(2, SELF))])
    expect(world.sinks.warnings).toEqual(['pr-qa-1-mac is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1 mac'])
  })

  test('reclaims a stopped VM of another PR whose owner exited, and releases its lease', async () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [exitedLease(1)])
    await world.prepare(2)
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-2-mac'])
    expect(heldLeases(world)).toEqual([stored(macLease(2, SELF))])
    expect(world.sinks.notes).toEqual(['reclaimed pr-qa-1-mac: its owner, pid 300, exited'])
  })

  test('deletes the inbox, the fonts, and the pull directory of a VM it reclaims, and keeps those of a VM it leaves alone', async () => {
    const pullDir = mkdtempSync(join(tmpdir(), 'vm-reclaim-inbox-'))
    try {
      for (const vm of ['pr-qa-1-mac', 'pr-qa-3-mac']) for (const entry of ['inbox', 'fonts']) mkdirSync(join(pullDir, vm, entry), {recursive: true})
      writeFileSync(join(pullDir, 'pr-qa-1-mac-image.txt'), 'image\n')
      const world = setup({'pr-qa-1-mac': 'stopped', 'pr-qa-3-mac': 'running'}, [exitedLease(1), stored(macLease(3, OTHER))], {owner: SELF, pullDir})
      await world.prepare(2)
      expect(readdirSync(pullDir).sort()).toEqual(['pr-qa-1-mac-image.txt', 'pr-qa-3-mac'])
      expect(readdirSync(join(pullDir, 'pr-qa-3-mac')).sort()).toEqual(['fonts', 'inbox'])
    } finally {
      rmSync(pullDir, {recursive: true, force: true})
    }
  })

  test('keeps the v1 lease of a reclaimed legacy VM, because the installed vm owns that file', async () => {
    const world = setup({'pr-qa-1': 'stopped'}, [v1Lease(1, {pid: 300, started: STARTED})])
    await world.prepare(2)
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-2-mac'])
    expect(world.store.files.has('pr-qa-1.json')).toBe(true)
  })

  test('lets only one of two concurrent ups on one VM id win, and the loser clones nothing', async () => {
    const world = setup({}, [])
    const results = await Promise.allSettled([world.prepare(12), prepareLease(macRequest(12), () => OTHER, {mac: world.hypervisor}, MAC_PLACEMENT, world.shell, world.sinks.report)])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    const refusal = results[1]
    expect(refusal?.status === 'rejected' && refusal.reason instanceof VmError ? refusal.reason.exitCode : undefined).toBe(EXIT.inUse)
    expect(heldLeases(world)).toEqual([stored(macLease(12, SELF))])
    expect([...world.tart.table]).toEqual([['pr-qa-12-mac', 'running']])
    expect([...world.lock.held]).toEqual([])
  })

  test('leaves a VM alone that another up cloned and booted after the first snapshot', async () => {
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)], {
      owner: SELF,
      afterFirstRead: ({tart, store}) => {
        store.store.write(macLease(2, OTHER))
        tart.table.set('pr-qa-2-mac', 'running')
      }
    })
    await world.prepare(1)
    expect(world.tart.table.get('pr-qa-2-mac')).toBe('running')
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(stored(macLease(2, OTHER)))
    expect(world.sinks.notes).toEqual([])
  })

  test('leaves a stopped VM alone when a fresh read shows its new owner, who started after the first process table', async () => {
    const resumed: Owner = {pid: 400, started: STARTED}
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)], {
      owner: SELF,
      freshTable: [...TABLE, {pid: 400, ppid: 1, started: STARTED, command: 'claude'}],
      afterFirstRead: ({store}) => void store.store.write(macLease(2, resumed))
    })
    await world.prepare(1)
    expect(world.tart.table.get('pr-qa-2-mac')).toBe('stopped')
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(stored(macLease(2, resumed)))
  })

  test('skips the reclaim of a VM whose lock another vm command holds', async () => {
    const world = setup({'pr-qa-2-mac': 'stopped'}, [exitedLease(2)])
    world.lock.held.add('pr-qa-2-mac')
    await world.prepare(1)
    expect(world.tart.table.get('pr-qa-2-mac')).toBe('stopped')
    expect(world.store.files.get('pr-qa-2-mac.json')).toEqual(exitedLease(2))
    expect(world.sinks.notes).toEqual(['left pr-qa-2-mac alone: another vm command holds its lock'])
  })

  test('keeps its own ownerless lease when it replaces the old ownerless clone of its VM id', async () => {
    const world = setup({'pr-qa-1-mac': 'stopped'}, [stored(macLease(1, undefined))], {owner: undefined})
    await world.prepare(1)
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(heldLeases(world)).toStrictEqual([stored(macLease(1, undefined))])
  })
})

describe('prepareLease admits under one host lock', () => {
  test('refuses with 75 and clones nothing when two other mac guests run', async () => {
    const world = setup({'pr-qa-1-mac': 'running', 'pr-qa-2-mac': 'running'}, [stored(macLease(1, OTHER)), stored(macLease(2, OTHER))])
    const refusal = await rejectionOf(() => world.prepare(3))
    expect(refusal.exitCode).toBe(EXIT.tempFail)
    expect(refusal.message).toContain('pr-qa-1-mac (tart, owner pid 200 (claude))')
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-1-mac', 'pr-qa-2-mac'])
    expect(heldLeases(world)).toEqual([stored(macLease(1, OTHER)), stored(macLease(2, OTHER))])
  })

  test('refuses with 74 and clones nothing when the disk is short', async () => {
    const world = setup({}, [], {owner: SELF, freeBytes: 4 * GB})
    expect((await rejectionOf(() => world.prepare(1))).exitCode).toBe(EXIT.ioErr)
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
  })

  test('reads the owner after the wait for the admission lock', async () => {
    const world = setup({}, [])
    const readUnderLock: boolean[] = []
    const readOwner = () => {
      readUnderLock.push(world.admission.queue.holding)
      return SELF
    }
    await prepareLease(macRequest(1), readOwner, {mac: world.hypervisor}, MAC_PLACEMENT, world.shell, world.sinks.report)
    expect(readUnderLock).toEqual([true])
    expect(heldLeases(world)).toEqual([stored(macLease(1, SELF))])
  })

  test('fails at once, before it waits for the host lock, when the caller already holds a per-VM lock', async () => {
    const world = setup({}, [])
    const pending = world.lock.lock.hold({pr: 9, platform: 'mac'}, () => world.prepare(1))
    const refusal = await rejectionOf(() => pending)
    expect(refusal.message).toContain('lock order')
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
  })

  test('a waiting up cannot reclaim an ownerless up clone, because the clone runs before the admission lock is released', async () => {
    const world = setup({}, [], {owner: undefined})
    const events: string[] = []
    const otherShell = {
      ...world.shell,
      lock: world.lock.otherProcess(),
      admission: <Result>(body: () => Promise<Result>) =>
        world.shell.admission(async () => {
          events.push(`second up admitted, pr-qa-1-mac ${world.tart.table.get('pr-qa-1-mac') ?? 'missing'}`)
          return body()
        })
    }
    const pending: {second?: Promise<unknown>} = {}
    const racing: IHypervisor = {
      ...world.hypervisor,
      clone: (base, vm) => {
        world.hypervisor.clone(base, vm)
        events.push('first up cloned')
        pending.second = prepareLease(macRequest(2), () => OTHER, {mac: world.hypervisor}, MAC_PLACEMENT, otherShell, world.sinks.report)
      }
    }
    const watchedShell = {
      ...world.shell,
      store: {
        ...world.shell.store,
        write: (lease: Lease) => {
          if (lease.pr === 1) events.push(`first up wrote its lease, pr-qa-1-mac ${world.tart.table.has('pr-qa-1-mac') ? 'exists' : 'missing'}`)
          return world.shell.store.write(lease)
        }
      }
    }
    await prepareLease(macRequest(1), () => undefined, {mac: racing}, MAC_PLACEMENT, watchedShell, world.sinks.report)
    await pending.second
    expect(events).toEqual(['first up wrote its lease, pr-qa-1-mac missing', 'first up cloned', 'first up wrote its lease, pr-qa-1-mac exists', 'second up admitted, pr-qa-1-mac running'])
    expect(world.tart.table.get('pr-qa-1-mac')).toBe('running')
    expect(heldLeases(world).map(entry => entry.file).sort()).toEqual(['pr-qa-1-mac.json', 'pr-qa-2-mac.json'])
  })

  test('of two overlapping mac ups with one VM already running, exactly one admits and the other gets 75 from admission', async () => {
    const world = setup({'pr-qa-5-mac': 'running'}, [stored(macLease(5, OTHER))])
    const outcomes = await Promise.allSettled([world.prepare(1), world.prepare(2)])
    expect(outcomes.map(outcome => outcome.status)).toEqual(['fulfilled', 'rejected'])
    const refusal = outcomes[1]?.status === 'rejected' ? outcomes[1].reason : undefined
    expect(refusal instanceof VmError ? refusal.exitCode : refusal).toBe(EXIT.tempFail)
    expect(refusal instanceof VmError ? refusal.message : '').toContain('pr-qa-1-mac (tart, owner pid 100 (claude))')
    expect(world.tart.launched.map(entry => entry.vm)).toEqual(['pr-qa-1-mac'])
    expect([...world.tart.table]).toEqual([
      ['pr-qa-5-mac', 'running'],
      ['pr-qa-1-mac', 'running']
    ])
  })

  test('deletes the clone and releases the lease under the lock when tart run exits at the VM limit, and exits 75', async () => {
    const world = setup({}, [], {owner: SELF, tart: {launch: 'exits-at-limit'}})
    const deletedUnderLock: boolean[] = []
    const watching: IHypervisor = {...world.hypervisor, destroy: vm => void (deletedUnderLock.push(world.admission.queue.holding), world.hypervisor.destroy(vm))}
    expect((await rejectionOf(() => world.prepareAs(macRequest(1), watching))).exitCode).toBe(EXIT.tempFail)
    expect(deletedUnderLock).toEqual([true])
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
  })

  test('kills a hung tart run, deletes the clone, and releases the lease and the slot, and exits 69', async () => {
    const world = setup({}, [], {owner: SELF, tart: {launch: 'hangs'}, placement: winPlacement({kind: 'unlicensed'})})
    const refusal = await rejectionOf(() => world.prepareAs(winRequest(9)))
    expect(refusal.exitCode).toBe(EXIT.unavailable)
    expect(world.tart.runs.get('pr-qa-9-win')?.isAlive()).toBe(false)
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
    expect(world.slots.store.read()).toEqual([])
  })

  test('takes a win slot, clones that slot base, and records the slot in the lease', async () => {
    const world = setup({'pr-qa-5-win': 'running'}, [], {owner: SELF, slots: [{slot: 1, vm: 'pr-qa-5-win', owner: OTHER}], placement: winPlacement({kind: 'licensed', count: 2})})
    const cloned: string[] = []
    const watching: IHypervisor = {...world.hypervisor, clone: (base, vm) => void (cloned.push(base), world.hypervisor.clone(base, vm))}
    const taken = await world.prepareAs(winRequest(9), watching)
    expect(taken.kind === 'known' ? taken.lease : undefined).toEqual({version: 2, platform: 'win', pr: 9, slot: 2, owner: SELF, audio: WIN_AUDIO})
    expect(cloned).toEqual(['pr-qa-base-win-2'])
    expect(world.slots.store.read()).toEqual([
      {slot: 1, vm: 'pr-qa-5-win', owner: OTHER},
      {slot: 2, vm: 'pr-qa-9-win', owner: SELF}
    ])
  })

  test('releases a slot whose owner is confirmed dead, and the same admission takes that slot', async () => {
    const world = setup({}, [], {owner: SELF, slots: [{slot: 1, vm: 'pr-qa-5-win', owner: DEAD}], placement: winPlacement({kind: 'unlicensed'})})
    await world.prepareAs(winRequest(9))
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF}])
    expect(world.sinks.notes).toEqual(['released Windows slot 1: pr-qa-5-win is missing and its owner, pid 900, exited'])
  })

  test('reclaim removes an unregistered pr-qa-990001-win.pvm.partial bundle', async () => {
    const partial = `${CLONE_DIR}/pr-qa-990001-win.pvm.partial-4242`
    const world = setup({}, [], {owner: SELF, placement: winPlacement({kind: 'unlicensed'}), partials: [partial]})
    await world.prepareAs(winRequest(9))
    expect(world.bundles.directories()).toEqual([])
    expect(world.sinks.notes).toEqual([`removed ${partial}: the vm up that copied it, pid 4242, exited`])
  })

  test('reclaim keeps a partial bundle whose copying process still runs, and one that is not a win clone copy', async () => {
    const live = `${CLONE_DIR}/pr-qa-990001-win.pvm.partial-200`
    const foreign = `${CLONE_DIR}/Windows 11.pvm.partial-4242`
    const world = setup({}, [], {owner: SELF, placement: winPlacement({kind: 'unlicensed'}), partials: [live, foreign]})
    await world.prepareAs(winRequest(9))
    expect(world.bundles.directories().sort()).toEqual([foreign, live].sort())
    expect(world.sinks.notes).toEqual([])
  })

  test('a mac vm up leaves partial win bundles alone, because only the win platform owns them', async () => {
    const partial = `${CLONE_DIR}/pr-qa-990001-win.pvm.partial-4242`
    const world = setup({}, [], {owner: SELF, partials: [partial]})
    await world.prepare(1)
    expect(world.bundles.directories()).toEqual([partial])
  })

  test('releases the slot of a win VM that it reclaims', async () => {
    const world = setup({'pr-qa-5-win': 'stopped'}, [], {owner: SELF, slots: [{slot: 1, vm: 'pr-qa-5-win'}], placement: winPlacement({kind: 'unlicensed'})})
    await world.prepareAs(winRequest(9))
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-9-win'])
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF}])
  })

  test('refuses with 75 and clones nothing when a running win clone has no slot file', async () => {
    const world = setup({'pr-qa-5-win': 'running'}, [stored({version: 2, platform: 'win', pr: 5, slot: 1, owner: OTHER, audio: WIN_AUDIO})], {
      owner: SELF,
      placement: winPlacement({kind: 'licensed', count: 2})
    })
    const refusal = await rejectionOf(() => world.prepareAs(winRequest(9)))
    expect(refusal.exitCode).toBe(EXIT.tempFail)
    expect(refusal.message).toContain('unknown slot')
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-5-win'])
    expect(world.slots.store.read()).toEqual([])
  })

  test('re-ups its own win VM on the same slot and leaves exactly one slot file', async () => {
    const ownLease = stored({version: 2, platform: 'win', pr: 9, slot: 1, owner: SELF, audio: WIN_AUDIO})
    const world = setup({'pr-qa-9-win': 'stopped'}, [ownLease], {owner: SELF, slots: [{slot: 1, vm: 'pr-qa-9-win', owner: SELF}], placement: winPlacement({kind: 'licensed', count: 2})})
    const taken = await world.prepareAs(winRequest(9))
    expect(taken.kind === 'known' && taken.lease.platform === 'win' ? taken.lease.slot : undefined).toBe(1)
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-9-win'])
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF}])
  })

  test('re-ups its own win VM on a different slot and leaves exactly one slot file', async () => {
    const ownLease = stored({version: 2, platform: 'win', pr: 9, slot: 2, owner: SELF, audio: WIN_AUDIO})
    const world = setup({'pr-qa-9-win': 'stopped'}, [ownLease], {owner: SELF, slots: [{slot: 2, vm: 'pr-qa-9-win', owner: SELF}], placement: winPlacement({kind: 'licensed', count: 2})})
    const taken = await world.prepareAs(winRequest(9))
    expect(taken.kind === 'known' && taken.lease.platform === 'win' ? taken.lease.slot : undefined).toBe(1)
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF}])
  })

  test('re-ups its own win VM whose clone is already gone and takes over its own slot file', async () => {
    const world = setup({}, [], {owner: SELF, slots: [{slot: 1, vm: 'pr-qa-9-win', owner: SELF}], placement: winPlacement({kind: 'unlicensed'})})
    await world.prepareAs(winRequest(9))
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF}])
  })

  test('deletes the clone and frees the slot when the lease cannot be written', async () => {
    const world = setup({}, [], {owner: SELF, placement: winPlacement({kind: 'unlicensed'})})
    const failingShell = {
      ...world.shell,
      store: {
        ...world.shell.store,
        write: () => {
          throw new Error('lease directory is read-only')
        }
      }
    }
    await expect(prepareLease(winRequest(9), () => SELF, {win: world.hypervisor}, winPlacement({kind: 'unlicensed'}), failingShell, world.sinks.report)).rejects.toThrow('lease directory is read-only')
    expect([...world.tart.table]).toEqual([])
    expect(world.slots.store.read()).toEqual([])
  })
})

describe('prepareLease on every enabled platform', () => {
  test('reclaims a stopped win clone whose owner exited during a mac up, and releases its lease and slot', async () => {
    const win = createMemoryHypervisor({'pr-qa-7-win': 'stopped'})
    const world = setup({}, [stored({version: 2, platform: 'win', pr: 7, slot: 1, owner: DEAD, audio: WIN_AUDIO})], {owner: SELF, others: {win: win.hypervisor}, slots: [{slot: 1, vm: 'pr-qa-7-win', owner: DEAD}]})
    await world.prepare(1)
    expect([...win.table]).toEqual([])
    expect(heldLeases(world).map(entry => entry.file)).toEqual(['pr-qa-1-mac.json'])
    expect(world.slots.store.read()).toEqual([])
  })

  test('counts the headroom of running win clones in the disk check of a mac up', async () => {
    const win = createMemoryHypervisor({'pr-qa-7-win': 'running', 'pr-qa-8-win': 'running'})
    const parallels = [fakeVm({name: 'pr-qa-7-win', state: 'running'}), fakeVm({name: 'pr-qa-8-win', state: 'running'})]
    const world = setup({}, [], {owner: SELF, freeBytes: 15 * GB, others: {win: win.hypervisor}, parallels})
    const refusal = await rejectionOf(() => world.prepare(1))
    expect(refusal.exitCode).toBe(EXIT.ioErr)
    expect(refusal.message).toContain('less 10.0 GB of headroom')
    expect([...world.tart.table]).toEqual([])
  })

  test('a mac up counts the headroom of two running win clones', async () => {
    const parallels = [fakeVm({name: 'pr-qa-7-win', state: 'running'}), fakeVm({name: 'pr-qa-8-win', state: 'running'})]
    const world = setup({}, [], {owner: SELF, freeBytes: 15 * GB, parallels})
    const refusal = await rejectionOf(() => world.prepare(1))
    expect(refusal.exitCode).toBe(EXIT.ioErr)
    expect(refusal.message).toContain('less 10.0 GB of headroom')
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
  })

  test('a running Parallels macOS guest takes a guest of the limit in a mac up, so a third guest is refused with 75 before any clone', async () => {
    const parallels = [fakeVm({name: 'pr-qa-spike-macpd-base', os: 'macos', state: 'running'}), fakeVm({name: 'pr-qa-5-win', state: 'running'})]
    const world = setup({'pr-qa-5-mac': 'running'}, [stored(macLease(5, OTHER))], {owner: SELF, parallels})
    const refusal = await rejectionOf(() => world.prepare(1))
    expect(refusal.exitCode).toBe(EXIT.tempFail)
    expect(refusal.message).toBe(
      'refusing pr-qa-1-mac: the host already runs 2 macOS guests, its limit: pr-qa-5-mac (tart, owner pid 200 (claude)), pr-qa-spike-macpd-base (parallels, owner unknown). Retry when one stops'
    )
    expect([...world.tart.table]).toEqual([['pr-qa-5-mac', 'running']])
    expect(heldLeases(world)).toEqual([stored(macLease(5, OTHER))])
  })

  test('a failing prlctl list admits a mac up on Tart rows and warns', async () => {
    const world = setup({'pr-qa-5-mac': 'running'}, [stored(macLease(5, OTHER))], {owner: SELF, prlctlList: {code: 1, stdout: '', stderr: 'Parallels Desktop license has expired\n'}})
    await world.prepare(1)
    expect([...world.tart.table]).toEqual([
      ['pr-qa-5-mac', 'running'],
      ['pr-qa-1-mac', 'running']
    ])
    expect(world.sinks.notes).toEqual(['vm: could not list Parallels guests (prlctl list failed: Parallels Desktop license has expired); counting Tart guests only'])
  })

  test('a prlctl list past its bound admits on Tart rows and warns', async () => {
    const world = setup({}, [], {owner: SELF, prlctlList: {code: 1, stdout: '', stderr: '', timedOut: true}})
    await world.prepare(1)
    expect([...world.tart.table]).toEqual([['pr-qa-1-mac', 'running']])
    expect(world.sinks.notes).toEqual(['vm: could not list Parallels guests (prlctl list ran longer than its 60 s bound, so vm killed it); counting Tart guests only'])
  })

  test('a failing prlctl list still counts the Tart guests, so two running Tart guests refuse a third with 75', async () => {
    const world = setup({'pr-qa-5-mac': 'running', 'pr-qa-6-mac': 'running'}, [stored(macLease(5, OTHER)), stored(macLease(6, OTHER))], {owner: SELF, prlctlList: {code: 1, stdout: '', stderr: 'no license\n'}})
    const refusal = await rejectionOf(() => world.prepare(1))
    expect(refusal.exitCode).toBe(EXIT.tempFail)
    expect(world.tart.table.has('pr-qa-1-mac')).toBe(false)
  })

  test('refuses with 69 when no hypervisor serves the requested platform', async () => {
    const world = setup({}, [], {owner: SELF})
    const refusal = await rejectionOf(() => prepareLease(winRequest(9), () => SELF, {mac: world.hypervisor}, winPlacement({kind: 'unlicensed'}), world.shell, world.sinks.report))
    expect(refusal.exitCode).toBe(EXIT.unavailable)
  })
})

type CrashPoint = 'slot taken' | 'lease written' | 'clone made' | 'launch started'
const CRASH_POINTS: readonly CrashPoint[] = ['slot taken', 'lease written', 'clone made', 'launch started']

// Once tripped, every later call of the crashed vm up throws, so none of its cleanup runs: the host keeps the state a kill leaves.
function crashSwitch(point: CrashPoint) {
  const process = {dead: false}
  const guarded =
    <Args extends unknown[], Result>(action: (...args: Args) => Result, step?: CrashPoint) =>
    (...args: Args): Result => {
      if (process.dead) throw new Error('the crashed vm up runs no more code')
      const result = action(...args)
      if (step === point) {
        process.dead = true
        throw new Error(`vm up crashed after: ${point}`)
      }
      return result
    }
  return guarded
}

async function crashAnUp(point: CrashPoint, owner: Owner | undefined, platform: 'mac' | 'win', vms: Record<string, VmState> = {}, leases: StoredLease[] = []) {
  const placement = platform === 'win' ? winPlacement({kind: 'unlicensed'}) : MAC_PLACEMENT
  const world = setup(vms, leases, {owner, placement, freshTable: WITH_ADMITTER})
  const guarded = crashSwitch(point)
  const crashing = {
    ...world.shell,
    store: {read: guarded(world.shell.store.read), write: guarded(world.shell.store.write, 'lease written'), release: guarded(world.shell.store.release), releaseLegacy: guarded(world.shell.store.releaseLegacy)},
    slots: {read: guarded(world.shell.slots.read), take: guarded(world.shell.slots.take, 'slot taken'), release: guarded(world.shell.slots.release)}
  }
  const launching = createMacHypervisor(world.tart.runner, {startRun: guarded(world.tart.startRun, 'launch started'), clock: world.tart.clock})
  const hypervisor: IHypervisor = {
    ...launching,
    listVms: guarded(launching.listVms),
    clone: guarded(launching.clone, 'clone made'),
    stop: guarded(launching.stop),
    destroy: guarded(launching.destroy)
  }
  const request = platform === 'win' ? winRequest(9) : macRequest(9)
  await expect(prepareLease(request, () => owner, on(platform, hypervisor), placement, crashing, world.sinks.report)).rejects.toThrow()
  const nextUp = (pr: number, nextOwner: Owner = OTHER, table: Proc[] = SESSION_EXITED) =>
    prepareLease(platform === 'win' ? winRequest(pr) : macRequest(pr), () => nextOwner, on(platform, world.hypervisor), placement, {...world.shell, readTable: () => table}, world.sinks.report)
  return {world, nextUp}
}

describe('a tart command that hangs under the admission lock', () => {
  test('a hung clone exits 69 naming the command, its bound, and the VM, and leaves no clone, slot, or lease', async () => {
    const world = setup({}, [], {owner: SELF, freshTable: WITH_ADMITTER, tart: {clone: 'hangs'}, placement: winPlacement({kind: 'unlicensed'})})
    const refusal = await rejectionOf(() => world.prepareAs(winRequest(9)))
    expect(refusal).toEqual({exitCode: EXIT.unavailable, message: `pr-qa-9-win: tart clone pr-qa-base-win-1 pr-qa-9-win ran longer than its ${TART_CLONE_TIMEOUT_MS / 1000} s bound, so vm killed it`})
    expect([...world.tart.table]).toEqual([])
    expect(heldLeases(world)).toEqual([])
    expect(world.slots.store.read()).toEqual([])
  })

  test('a stop that hangs while an up undoes its admission skips the delete, warns, and keeps the slot and the reservation that name the VM', async () => {
    const world = setup({}, [], {owner: SELF, freshTable: WITH_ADMITTER, tart: {launch: 'hangs', stop: 'hangs'}, placement: winPlacement({kind: 'unlicensed'})})
    expect((await rejectionOf(() => world.prepareAs(winRequest(9)))).exitCode).toBe(EXIT.unavailable)
    expect(world.tart.bounds.map(bound => bound.verb).filter(verb => verb === 'delete')).toEqual([])
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-9-win'])
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF, admitter: ADMITTER}])
    expect(heldLeases(world).map(entry => (entry.kind === 'known' ? entry.lease : undefined))).toEqual([{version: 2, platform: 'win', pr: 9, slot: 1, owner: SELF, admitter: ADMITTER, audio: WIN_AUDIO}])
    expect(world.sinks.warnings).toEqual(['could not delete pr-qa-9-win after its admission failed (pr-qa-9-win: tart stop pr-qa-9-win ran longer than its 90 s bound, so vm killed it). The next vm up deletes it'])
  })

  test('a delete that hangs while an up undoes its admission leaves a reservation that the next up clears', async () => {
    const world = setup({}, [], {owner: SELF, freshTable: WITH_ADMITTER, tart: {launch: 'hangs', delete: 'hangs'}, placement: winPlacement({kind: 'unlicensed'})})
    expect((await rejectionOf(() => world.prepareAs(winRequest(9)))).exitCode).toBe(EXIT.unavailable)
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-9-win'])
    expect(world.slots.store.read()).toEqual([{slot: 1, vm: 'pr-qa-9-win', owner: SELF, admitter: ADMITTER}])
    world.tart.failures.launch = 'works'
    world.tart.failures.delete = 'works'
    await prepareLease(winRequest(10), () => OTHER, on('win', world.hypervisor), winPlacement({kind: 'unlicensed'}), {...world.shell, readTable: () => SESSION_EXITED}, world.sinks.report)
    expect([...world.tart.table.keys()]).toEqual(['pr-qa-10-win'])
    expect(world.slots.store.read().map(slot => [slot.slot, slot.vm])).toEqual([[1, 'pr-qa-10-win']])
    expect(heldLeases(world).map(entry => entry.file)).toEqual(['pr-qa-10-win.json'])
  })
})

describe('a finished up survives the next up after its vm up exited', () => {
  const UP_ONE: Owner = {pid: 501, started: STARTED}
  const UP_TWO: Owner = {pid: 502, started: STARTED}
  const withUp = (up: Owner): Proc[] => [...TABLE, {pid: up.pid, ppid: 1, started: STARTED, command: 'bun'}]

  for (const platform of ['mac', 'win'] as const) {
    for (const [kind, owner] of [
      ['ownerless', undefined],
      ['owned with a live owner', SELF]
    ] as const) {
      test(`${platform}, ${kind}`, async () => {
        const world = setup({}, [], {owner, placement: platform === 'mac' ? MAC_PLACEMENT : winPlacement({kind: 'licensed', count: 2})})
        const upAs = (pr: number, upOwner: Owner | undefined, up: Owner) =>
          prepareLease({...(platform === 'mac' ? macRequest(pr) : winRequest(pr))}, () => upOwner, on(platform, world.hypervisor), platform === 'mac' ? MAC_PLACEMENT : winPlacement({kind: 'licensed', count: 2}), {...world.shell, readTable: () => withUp(up), selfPid: up.pid}, world.sinks.report)
        await upAs(1, owner, UP_ONE)
        await upAs(2, undefined, UP_TWO)
        expect(world.tart.table.get(`pr-qa-1-${platform}`)).toBe('running')
        expect(heldLeases(world).map(entry => entry.file).sort()).toEqual([`pr-qa-1-${platform}.json`, `pr-qa-2-${platform}.json`])
        expect(world.slots.store.read().map(slot => slot.vm)).toEqual(platform === 'win' ? ['pr-qa-1-win', 'pr-qa-2-win'] : [])
      })
    }

    test(`${platform}, owned, and the owner exited before the next up`, async () => {
      const placement = platform === 'mac' ? MAC_PLACEMENT : winPlacement({kind: 'licensed', count: 2})
      const world = setup({}, [], {owner: SELF, placement})
      const upAs = (pr: number, upOwner: Owner | undefined, table: Proc[], up: Owner) =>
        prepareLease(platform === 'mac' ? macRequest(pr) : winRequest(pr), () => upOwner, on(platform, world.hypervisor), placement, {...world.shell, readTable: () => table, selfPid: up.pid}, world.sinks.report)
      await upAs(1, SELF, withUp(UP_ONE), UP_ONE)
      await upAs(2, undefined, [...SESSION_EXITED, {pid: UP_TWO.pid, ppid: 1, started: STARTED, command: 'bun'}], UP_TWO)
      expect(world.tart.table.get(`pr-qa-1-${platform}`)).toBe('running')
      expect(heldLeases(world).map(entry => entry.file).sort()).toEqual([`pr-qa-1-${platform}.json`, `pr-qa-2-${platform}.json`])
    })
  }
})

describe('a reclaim that fails on one VM', () => {
  const reservation = (pr: number): StoredLease => stored({...macLease(pr, undefined), admitter: DEAD})

  test('skips that VM, names it and the cause, and admits the up', async () => {
    const world = setup({'pr-qa-3-mac': 'running'}, [reservation(3)], {owner: SELF, tart: {stop: 'hangs'}})
    await world.prepare(7)
    expect(world.tart.table.get('pr-qa-7-mac')).toBe('running')
    expect(world.tart.table.get('pr-qa-3-mac')).toBe('running')
    expect(heldLeases(world).map(entry => entry.file).sort()).toEqual(['pr-qa-3-mac.json', 'pr-qa-7-mac.json'])
    expect(world.sinks.notes.filter(note => note.includes('pr-qa-3-mac'))).toEqual([
      `could not reclaim pr-qa-3-mac (its vm up, pid 900, exited before the VM was ready): pr-qa-3-mac: tart stop pr-qa-3-mac ran longer than its 90 s bound, so vm killed it`
    ])
  })

  test('counts that VM as occupied, so a full host refuses with 75 from admission', async () => {
    const world = setup({'pr-qa-3-mac': 'stopped', 'pr-qa-5-mac': 'running'}, [reservation(3), stored(macLease(5, OTHER))], {owner: SELF, tart: {delete: 'hangs'}})
    const refusal = await rejectionOf(() => world.prepare(7))
    expect(refusal.exitCode).toBe(EXIT.tempFail)
    expect(refusal.message).toContain('pr-qa-3-mac')
    expect([...world.tart.table.keys()].sort()).toEqual(['pr-qa-3-mac', 'pr-qa-5-mac'])
  })

  test('keeps the bound of a delete that timed out in its note', async () => {
    const world = setup({'pr-qa-3-mac': 'stopped'}, [exitedLease(3)], {owner: SELF, tart: {delete: 'hangs'}})
    await world.prepare(7)
    expect(world.sinks.notes.filter(note => note.includes('pr-qa-3-mac'))).toEqual([
      `could not reclaim pr-qa-3-mac (its owner, pid 300, exited): pr-qa-3-mac: tart delete pr-qa-3-mac ran longer than its 60 s bound, so vm killed it`
    ])
  })
})

describe('the reclaims of one admission', () => {
  test('stop at the limit the admission wait is derived from, and leave the rest for the next up', async () => {
    const pulls = Array.from({length: RECLAIM_LIMIT + 2}, (_unused, index) => 20 + index)
    const world = setup(Object.fromEntries(pulls.map(pr => [`pr-qa-${pr}-mac`, 'stopped' as const])), pulls.map(exitedLease), {owner: SELF})
    await world.prepare(7)
    expect([...world.tart.table.keys()].filter(vm => vm !== 'pr-qa-7-mac')).toHaveLength(2)
    expect(world.sinks.notes.filter(note => note.startsWith('left ') && note.includes('for the next vm up'))).toHaveLength(2)
  })

  test('a candidate that the fresh read no longer finds spends a reclaim credit, so the fresh lists stop at the limit', async () => {
    const pulls = Array.from({length: RECLAIM_LIMIT + 2}, (_unused, index) => 20 + index)
    const world = setup(Object.fromEntries(pulls.map(pr => [`pr-qa-${pr}-mac`, 'stopped' as const])), pulls.map(exitedLease), {owner: SELF})
    const lists = {count: 0}
    const vanishing: IHypervisor = {
      ...world.hypervisor,
      listVms: () => {
        lists.count += 1
        const vms = world.hypervisor.listVms()
        if (lists.count === 2) pulls.forEach(pr => world.tart.table.delete(`pr-qa-${pr}-mac`))
        return vms
      }
    }
    await world.prepareAs(macRequest(7), vanishing)
    const claimAndScan = 2
    const cloneDecision = 2
    expect(lists.count - claimAndScan - cloneDecision).toBe(RECLAIM_LIMIT)
    expect(world.sinks.notes.filter(note => note.startsWith('left ') && note.includes('for the next vm up'))).toHaveLength(2)
  })

  test('the holder worst case is what the slowest admission spends under the lock', async () => {
    const winTart = createFakeTart({'pr-qa-21-win': 'stopped'}, {delete: 'fails-after-removing'})
    const win = createMacHypervisor(winTart.runner, winTart)
    const world = setup({'pr-qa-7-mac': 'stopped', 'pr-qa-20-mac': 'stopped'}, [stored(macLease(7, SELF)), exitedLease(20), stored({version: 2, platform: 'win', pr: 21, slot: 1, owner: DEAD, audio: WIN_AUDIO})], {
      owner: SELF,
      freshTable: WITH_ADMITTER,
      tart: {delete: 'fails-after-removing', launch: 'hangs'}
    })
    const launchWindow = {from: 0, to: 0}
    const launching: IHypervisor = {
      ...world.hypervisor,
      launch: (vm, options) => {
        launchWindow.from = world.tart.bounds.length
        try {
          world.hypervisor.launch(vm, options)
        } finally {
          launchWindow.to = world.tart.bounds.length
        }
      }
    }
    const holds = {count: 0}
    const countingLock = {
      ...world.shell.lock,
      hold: <Result>(id: VmId, body: () => Result): Result => {
        holds.count += 1
        return world.shell.lock.hold(id, body)
      }
    }
    const census = {parallelsLists: 0}
    const countingCensus = () => {
      census.parallelsLists += 1
      return world.shell.parallelsGuests()
    }
    const refusal = await rejectionOf(() => prepareLease(macRequest(7), () => SELF, {mac: launching, win}, MAC_PLACEMENT, {...world.shell, lock: countingLock, parallelsGuests: countingCensus}, world.sinks.report))
    expect(refusal.exitCode).toBe(EXIT.unavailable)
    const outsideLaunch = [...world.tart.bounds.slice(0, launchWindow.from), ...world.tart.bounds.slice(launchWindow.to), ...winTart.bounds]
    const boundOf = (verb: string) => outsideLaunch.filter(bound => bound.verb === verb).length
    expect({list: boundOf('list'), stop: boundOf('stop'), delete: boundOf('delete'), clone: boundOf('clone'), holds: holds.count, parallelsLists: census.parallelsLists}).toEqual({
      list: 12,
      stop: 3,
      delete: 4,
      clone: 1,
      holds: 2,
      parallelsLists: 1
    })
    const spentMs =
      outsideLaunch.reduce((total, bound) => total + (bound.timeoutMs ?? Number.NaN), 0) +
      census.parallelsLists * PRLCTL_TIMEOUT_MS +
      (LAUNCH_TIMEOUT_MS + LAUNCH_POLL_MS + TART_LIST_TIMEOUT_MS) +
      holds.count * (VM_LOCK_TIMEOUT_MS + VM_LOCK_POLL_MS)
    expect(spentMs).toBe(HOLDER_WORST_CASE_MS)
  })

  test('the admission wait outlasts the worst case of one holder under the tart bounds', () => {
    expect(ADMISSION_WAIT_MS).toBeGreaterThan(HOLDER_WORST_CASE_MS)
    expect(HOLDER_WORST_CASE_MS).toBeGreaterThanOrEqual(RECLAIM_LIMIT * (TART_STOP_TIMEOUT_MS + TART_DELETE_TIMEOUT_MS) + TART_CLONE_TIMEOUT_MS + LAUNCH_TIMEOUT_MS)
  })
})

describe('the next vm up after a crashed vm up', () => {
  for (const point of CRASH_POINTS) {
    for (const [kind, owner] of [
      ['owned', SELF],
      ['ownerless', undefined]
    ] as const) {
      test(`admits without manual action after an ${kind} win up crashed after: ${point}, and the slot count stays right`, async () => {
        const {world, nextUp} = await crashAnUp(point, owner, 'win')
        await nextUp(10)
        expect(world.slots.store.read().map(slot => [slot.slot, slot.vm])).toEqual([[1, 'pr-qa-10-win']])
        expect([...world.tart.table.keys()]).toEqual(['pr-qa-10-win'])
        expect(heldLeases(world).map(entry => entry.file)).toEqual(['pr-qa-10-win.json'])
      })
    }
  }

  test('admits a mac up after an ownerless mac up crashed with its VM running, when another guest runs', async () => {
    const {world, nextUp} = await crashAnUp('launch started', undefined, 'mac', {'pr-qa-5-mac': 'running'}, [stored(macLease(5, OTHER))])
    expect(world.tart.table.get('pr-qa-9-mac')).toBe('running')
    await nextUp(10)
    expect([...world.tart.table]).toEqual([
      ['pr-qa-5-mac', 'running'],
      ['pr-qa-10-mac', 'running']
    ])
    expect(heldLeases(world).map(entry => entry.file).sort()).toEqual(['pr-qa-10-mac.json', 'pr-qa-5-mac.json'])
  })

  test('admits a mac up after an owned mac up crashed with its VM running and its session exited, when another guest runs', async () => {
    const {world, nextUp} = await crashAnUp('launch started', SELF, 'mac', {'pr-qa-5-mac': 'running'}, [stored(macLease(5, OTHER))])
    expect(world.tart.table.get('pr-qa-9-mac')).toBe('running')
    await nextUp(10)
    expect([...world.tart.table]).toEqual([
      ['pr-qa-5-mac', 'running'],
      ['pr-qa-10-mac', 'running']
    ])
    expect(heldLeases(world).map(entry => entry.file).sort()).toEqual(['pr-qa-10-mac.json', 'pr-qa-5-mac.json'])
  })

  test('the live owner of a crashed win up takes the same id again, and the host keeps one slot', async () => {
    const {world, nextUp} = await crashAnUp('launch started', SELF, 'win')
    await nextUp(9, SELF, TABLE)
    expect(world.slots.store.read().map(slot => [slot.slot, slot.vm])).toEqual([[1, 'pr-qa-9-win']])
    expect([...world.tart.table]).toEqual([['pr-qa-9-win', 'running']])
    expect(heldLeases(world)).toEqual([stored({version: 2, platform: 'win', pr: 9, slot: 1, owner: SELF, audio: WIN_AUDIO})])
  })

  test('another session that ups the same id after an owned crash gets 73 while the owner lives, and the VM stays', async () => {
    const {world, nextUp} = await crashAnUp('launch started', SELF, 'mac')
    const refusal = await rejectionOf(() => nextUp(9, OTHER, TABLE))
    expect(refusal.exitCode).toBe(EXIT.inUse)
    expect(world.tart.table.get('pr-qa-9-mac')).toBe('running')
    expect(heldLeases(world).map(entry => entry.file)).toEqual(['pr-qa-9-mac.json'])
  })

  test('a live owner keeps the running VM of its crashed up when another session ups another id', async () => {
    const {world, nextUp} = await crashAnUp('launch started', SELF, 'mac')
    await nextUp(10, OTHER, TABLE)
    expect([...world.tart.table]).toEqual([
      ['pr-qa-9-mac', 'running'],
      ['pr-qa-10-mac', 'running']
    ])
    expect(heldLeases(world).map(entry => entry.file).sort()).toEqual(['pr-qa-10-mac.json', 'pr-qa-9-mac.json'])
  })

  test('the lease of a finished up names no admitter, so a later stop of its VM never counts as a crash', async () => {
    const world = setup({}, [], {owner: SELF, freshTable: WITH_ADMITTER})
    const taken = await world.prepare(1)
    expect(taken).toEqual(stored(macLease(1, SELF)))
    expect(heldLeases(world)).toEqual([stored(macLease(1, SELF))])
  })

  test('writes the slot and the lease before the clone, both naming the vm up that admitted them', async () => {
    const world = setup({}, [], {owner: SELF, freshTable: WITH_ADMITTER, placement: winPlacement({kind: 'unlicensed'})})
    const atClone: unknown[] = []
    const watching: IHypervisor = {...world.hypervisor, clone: (base, vm) => void (atClone.push(world.slots.store.read(), heldLeases(world)), world.hypervisor.clone(base, vm))}
    await world.prepareAs(winRequest(9), watching)
    expect(atClone).toEqual([
      [{slot: 1, vm: 'pr-qa-9-win', owner: SELF, admitter: ADMITTER}],
      [stored({version: 2, platform: 'win', pr: 9, slot: 1, owner: SELF, admitter: ADMITTER, audio: WIN_AUDIO})]
    ])
  })
})

describe('replaceOldClone', () => {
  test('deletes the old clone', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'})
    replaceOldClone(createMacHypervisor(tart.runner), 'pr-qa-1')
    expect(tart.table.has('pr-qa-1')).toBe(false)
  })

  test('exits unavailable and keeps the delete error as the cause when tart cannot delete the clone', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped', 'pr-qa-2': 'running'})
    tart.failures.delete = 'fails'
    const error = vmErrorFrom(() => replaceOldClone(createMacHypervisor(tart.runner), 'pr-qa-1'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy')
    expect(error.cause).toBeInstanceOf(VmError)
    expect([...tart.table.keys()]).toEqual(['pr-qa-1', 'pr-qa-2'])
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

  test('readLeases reads no lease when the lease directory does not exist', () => {
    withLeaseDir(dir => {
      expect(readLeases(dir)).toEqual([])
    })
  })

  test('readLeases refuses a symlink at the lease directory and never lists where it points', () => {
    withLeaseDir(dir => {
      const elsewhere = `${dir}-elsewhere`
      mkdirSync(elsewhere, {recursive: true})
      writeLease(elsewhere, macLease(12, SELF))
      symlinkSync(elsewhere, dir)
      const error = vmErrorFrom(() => readLeases(dir))
      expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.usage, message: `refusing ${dir}: it is a symlink, and vm uses only a real directory there`})
    })
  })

  test('readLeases refuses a file at the lease directory', () => {
    withLeaseDir(dir => {
      writeFileSync(dir, '')
      const error = vmErrorFrom(() => readLeases(dir))
      expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.usage, message: `refusing ${dir}: it is not a directory`})
    })
  })

  const plantedLeaseError = (dir: string, plant: (lease: string, outside: string) => void) => {
    mkdirSync(dir, {recursive: true})
    const outside = join(dir, '..', 'outside.json')
    writeFileSync(outside, JSON.stringify(macLease(1, SELF)))
    const lease = join(dir, 'pr-qa-1-mac.json')
    plant(lease, outside)
    return {error: vmErrorFrom(() => readLeases(dir)), lease}
  }

  test('readLeases exits 69 on a symlink at a lease name and never reads where it points', () => {
    withLeaseDir(dir => {
      const {error, lease} = plantedLeaseError(dir, (lease, outside) => symlinkSync(outside, lease))
      expect(error.exitCode).toBe(EXIT.unavailable)
      expect(error.message).toBe(`could not read the lease ${lease}: it is a symlink, and vm never follows one`)
    })
  })

  test('readLeases exits 69 on a hard link at a lease name', () => {
    withLeaseDir(dir => {
      const {error} = plantedLeaseError(dir, (lease, outside) => linkSync(outside, lease))
      expect(error.exitCode).toBe(EXIT.unavailable)
      expect(error.message).toContain('hard link')
    })
  })

  test('readLeases exits 69 on a FIFO at a lease name without blocking on it', () => {
    withLeaseDir(dir => {
      mkdirSync(dir, {recursive: true})
      withFifo(join(dir, 'pr-qa-1-mac.json'), () => {
        const error = vmErrorFrom(() => readLeases(dir))
        expect(error.exitCode).toBe(EXIT.unavailable)
        expect(error.message).toContain('not a regular file')
      })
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

  test('an ownerless up warns once: the reservation write names its vm up and stays quiet, the confirm write warns', () => {
    withLeaseDir(dir => {
      const warnings: string[] = []
      const store = fileLeaseStore(dir, message => void warnings.push(message))
      store.write({...macLease(12, undefined), admitter: ADMITTER})
      store.write(macLease(12, undefined))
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

  test('holdsAny is true only while a body of this lock runs, so vm up can refuse the reverse lock order', () => {
    withLeaseDir(dir => {
      const lock = fileLeaseLock(dir, lockOptions(fakeClock().clock, () => true))
      expect(lock.holdsAny()).toBe(false)
      expect(lock.hold(MAC12, () => lock.holdsAny())).toBe(true)
      expect(lock.tryHold(MAC12, () => lock.holdsAny())).toEqual({held: true, result: true})
      expect(lock.holdsAny()).toBe(false)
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
    expect(guardOwner(mac1, asSelf, testShell([stored(macLease(1, SELF))])).leases).toEqual([stored(macLease(1, SELF))])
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
