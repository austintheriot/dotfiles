import {describe, expect, spyOn, test} from 'bun:test'
import {inputMark} from '../video/recording-state'
import {chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join, relative} from 'node:path'
import type {Command} from './args'
import {collectVms, commandPlatform, down, execute, listVms, orderedSegments, ownedVm, restart, up, type ExecuteOptions, type VmCommand} from './commands'
import {dropRootFor, EXIT, fontsDir} from './config'
import {inboxDir} from './host-paths'
import {VmError} from './errors'
import {DEFAULT_AUDIO, leaseId, renderList, type Audio, type Lease, type Owner, type Proc, type StoredLease} from './lease'
import {callerFrom} from './leases'
import {PLATFORM_NAMES, requireStepName, vmName, type PlatformName, type VmId} from './naming'
import type {Hypervisors, IHypervisor, IImageBuilder, IPlatform, IWinPlatform, ImageFacts, ImageRequest} from './platform/types'
import type {Slot} from './admission'
import {MAC_STEPS, type Markers, type StepPolicy} from './image/steps'
import {createMemoryHypervisor} from './test-support/memory-hypervisor'
import {DEFAULT_PROFILE, profileFor, type PlatformProfile, type Profile} from './profile-core'
import {createMacHypervisor} from './platform/mac/hypervisor'
import * as sessionStore from './image/session-store'
import {createMacRecorder} from './platform/mac/recorder'
import {createFakeTart} from './test-support/fake-tart'
import {createFakeSignals, SignalExit} from './test-support/signal-host'
import {createMemoryAdmission, createMemoryLeases, createMemoryLock, createMemorySlots} from './test-support/memory-leases'
import {vmErrorFrom} from './test-support/vm-error'
import type {RunResult} from './proc'
import {COPY_COMPLETE, type GuestSetup, type VmState} from './vm-types'
import {memoryBundleStore} from './platform/win/bundles'
import {fakeVm, type FakeVm} from './platform/win/fake-prlctl'
import {fakeWinDeps} from './test-support/fake-win-deps'
import {createWinPlatform} from './platform/win/index'

const STEP_1 = requireStepName('1')
const MAC_1 = {pr: 1, platform: 'mac'} as const
const MAC_7 = {pr: 7, platform: 'mac'} as const
const MAC_12 = {pr: 12, platform: 'mac'} as const
const WIN_7 = {pr: 7, platform: 'win'} as const

const STARTED = 'Wed Oct 14 10:00:21 2026'
const SELF: Owner = {pid: 100, started: STARTED}
const OTHER: Owner = {pid: 200, started: STARTED}
const TABLE: Proc[] = [
  {pid: 100, ppid: 1, started: STARTED, command: 'claude'},
  {pid: 200, ppid: 1, started: STARTED, command: 'claude'}
]
const AS_SELF = {QA_VM_OWNER_PID: '100'}
const BOOTED: Audio = {mic: 'loopback', access: 'granted'}
const NO_MIC: Audio = {mic: 'none', access: 'prompt'}
const HEADLESS = {window: false, audio: NO_MIC}
const macLease = (pr: number, owner: Owner, audio: Audio = BOOTED): Lease => ({version: 2, platform: 'mac', pr, owner, audio})
const stored = (lease: Lease, file = `${vmName(leaseId(lease))}.json`): StoredLease => ({file, id: leaseId(lease), kind: 'known', lease})
const v1Lease = (pr: number, owner: Owner): StoredLease => stored(macLease(pr, owner), `pr-qa-${pr}.json`)

const leaseShell = (leases: StoredLease[]) => {
  const memory = createMemoryLeases(leases)
  const lock = createMemoryLock()
  return {files: memory.files, held: lock.held, shell: {store: memory.store, lock: lock.lock, readTable: () => TABLE, readCaller: (env: Record<string, string | undefined>) => callerFrom(env, TABLE)}}
}

const NO_PULL_DIR = join(tmpdir(), 'vm-commands-test-no-pull-dir')
// home names a directory that no test creates, so a test that writes to the drop root must pass its own temp home.
const HOST = {freeBytes: () => 100 * 2 ** 30, home: join(tmpdir(), 'vm-commands-test-no-home'), parallels: {parallelsGuests: () => [], clones: {bundles: memoryBundleStore(), dir: join(tmpdir(), 'vm-commands-test-no-parallels')}}}

const upShell = (leases: StoredLease[], pullDir: string = NO_PULL_DIR) => {
  const world = leaseShell(leases)
  const admission = createMemoryAdmission()
  const signals = createFakeSignals()
  return {
    ...world,
    signals,
    admissionQueue: admission.queue,
    shell: {...world.shell, admission: admission.admission, slots: createMemorySlots([]).store, freeBytes: () => 100 * 2 ** 30, selfPid: 4242, pullDir, signals: signals.host, parallelsGuests: () => [], clones: {bundles: memoryBundleStore(), dir: join(pullDir, 'Parallels')}}
  }
}

const rejectionOf = async (action: () => Promise<unknown>): Promise<VmError> => {
  const outcome = await action().then(
    () => undefined,
    (error: unknown) => error
  )
  if (outcome instanceof VmError) return outcome
  throw new Error(`expected a VmError, got ${String(outcome)}`)
}

const downShell = (leases: StoredLease[], pullDir: string = NO_PULL_DIR) => {
  const world = leaseShell(leases)
  return {...world, shell: {...world.shell, slots: createMemorySlots([]).store, pullDir}}
}

const plantFonts = (pullDir: string, vm: string): void => {
  mkdirSync(fontsDir(vm, pullDir), {recursive: true})
  writeFileSync(join(fontsDir(vm, pullDir), 'ui.woff2'), 'font')
}

const hasFonts = (pullDir: string, vm: string): boolean => existsSync(join(fontsDir(vm, pullDir), 'ui.woff2'))

function withPullDir(body: (pullDir: string) => void): void {
  const pullDir = mkdtempSync(join(tmpdir(), 'vm-commands-pull-'))
  try {
    body(pullDir)
  } finally {
    rmSync(pullDir, {recursive: true, force: true})
  }
}

async function withPullDirAsync(body: (pullDir: string) => Promise<void>): Promise<void> {
  const pullDir = mkdtempSync(join(tmpdir(), 'vm-commands-pull-'))
  try {
    await body(pullDir)
  } finally {
    rmSync(pullDir, {recursive: true, force: true})
  }
}

describe('down', () => {
  test('deletes the empty pull directory of the VM and keeps its image summary and its videos', () => {
    withPullDir(pullDir => {
      mkdirSync(inboxDir('pr-qa-1-mac', pullDir), {recursive: true})
      writeFileSync(join(pullDir, 'pr-qa-1-mac-image.txt'), 'image\n')
      mkdirSync(join(pullDir, 'pr-qa-1-mac-video'))
      const tart = createFakeTart({'pr-qa-1-mac': 'running'})
      const world = downShell([stored(macLease(1, SELF))], pullDir)
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect(readdirSync(pullDir).sort()).toEqual(['pr-qa-1-mac-image.txt', 'pr-qa-1-mac-video'])
    })
  })

  test('deletes the VM, its lease, and its fonts, and leaves other VMs alone', () =>
    withPullDir(pullDir => {
      plantFonts(pullDir, 'pr-qa-1-mac')
      plantFonts(pullDir, 'pr-qa-2-mac')
      const tart = createFakeTart({'pr-qa-1-mac': 'running', 'pr-qa-2-mac': 'running'})
      const world = downShell([stored(macLease(1, SELF)), stored(macLease(2, OTHER))], pullDir)
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect([...tart.table.keys()]).toEqual(['pr-qa-2-mac'])
      expect([...world.files.keys()]).toEqual(['pr-qa-2-mac.json'])
      expect(readdirSync(pullDir)).toEqual(['pr-qa-2-mac'])
      expect(hasFonts(pullDir, 'pr-qa-2-mac')).toBe(true)
      expect([...world.held]).toEqual([])
    }))

  test('throws and keeps the lease and fonts when tart cannot delete the VM', () =>
    withPullDir(pullDir => {
      plantFonts(pullDir, 'pr-qa-1-mac')
      const tart = createFakeTart({'pr-qa-1-mac': 'running'})
      tart.failures.delete = 'fails'
      const world = downShell([stored(macLease(1, SELF))], pullDir)
      expect(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)).toThrow('tart delete pr-qa-1-mac failed: failed to delete "pr-qa-1-mac": resource busy')
      expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
      expect([...world.files.keys()]).toEqual(['pr-qa-1-mac.json'])
      expect(hasFonts(pullDir, 'pr-qa-1-mac')).toBe(true)
    }))

  test('exits 69 and keeps the lease when tart stop runs past its bound', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'}, {stop: 'hangs'})
    const world = downShell([stored(macLease(1, SELF))])
    expect(refusalFrom(() => down(createMacHypervisor(tart.runner, tart), MAC_1, AS_SELF, world.shell))).toEqual({
      exitCode: EXIT.unavailable,
      message: 'pr-qa-1-mac: tart stop pr-qa-1-mac ran longer than its 90 s bound, so vm killed it'
    })
    expect([...world.files.keys()]).toEqual(['pr-qa-1-mac.json'])
  })

  test('--force deletes a VM another live session owns, with its lease, and names the pid it overrode on stderr', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'})
    const world = downShell([stored(macLease(1, OTHER))])
    const stderr = spyOn(console, 'error').mockImplementation(() => {})
    try {
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell, {force: true})
      expect([...tart.table.keys()]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
      expect(stderr.mock.calls.flat().join('\n')).toContain('pid 200')
    } finally {
      stderr.mockRestore()
    }
  })

  test('without --force, a VM another live session owns stays, with its lease', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'})
    const world = downShell([stored(macLease(1, OTHER))])
    expect(refusalFrom(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell))).toMatchObject({exitCode: EXIT.inUse})
    expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
  })

  test('--force still refuses a lease this vm cannot read, because its owner is unknown', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'})
    const world = downShell([{file: 'pr-qa-1-mac.json', id: MAC_1, kind: 'unknown-version', version: 9}])
    expect(refusalFrom(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell, {force: true}))).toMatchObject({exitCode: EXIT.inUse})
    expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
  })

  test('deletes the inbox of the VM', () =>
    withPullDir(pullDir => {
      mkdirSync(inboxDir('pr-qa-1-mac', pullDir), {recursive: true})
      const tart = createFakeTart({'pr-qa-1-mac': 'running'})
      const world = downShell([stored(macLease(1, SELF))], pullDir)
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect(existsSync(inboxDir('pr-qa-1-mac', pullDir))).toBe(false)
    }))

  test('removes the lease and fonts of a VM that no longer exists', () =>
    withPullDir(pullDir => {
      plantFonts(pullDir, 'pr-qa-1-mac')
      const tart = createFakeTart({})
      const world = downShell([stored(macLease(1, SELF))], pullDir)
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect([...world.files.keys()]).toEqual([])
      expect(readdirSync(pullDir)).toEqual([])
    }))

  test('refuses with exit 73 and deletes nothing when another live session holds the lease', () =>
    withPullDir(pullDir => {
      plantFonts(pullDir, 'pr-qa-1-mac')
      const tart = createFakeTart({'pr-qa-1-mac': 'running'})
      const world = downShell([stored(macLease(1, OTHER))], pullDir)
      expect(vmErrorFrom(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)).exitCode).toBe(EXIT.inUse)
      expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
      expect([...world.files.keys()]).toEqual(['pr-qa-1-mac.json'])
      expect(hasFonts(pullDir, 'pr-qa-1-mac')).toBe(true)
    }))

  for (const [order, leases] of [
    ['v2 file listed first', [stored(macLease(12, SELF)), v1Lease(12, OTHER)]],
    ['v1 file listed first', [v1Lease(12, OTHER), stored(macLease(12, SELF))]]
  ] as const) {
    test(`refuses while the installed vm holds a live v1 lease for the VM id, and keeps both leases, ${order}`, () => {
      const tart = createFakeTart({'pr-qa-12-mac': 'running', 'pr-qa-12': 'running'})
      const world = downShell([...leases])
      expect(refusalFrom(() => down(createMacHypervisor(tart.runner), MAC_12, AS_SELF, world.shell))).toEqual({
        exitCode: EXIT.inUse,
        message: 'refusing pr-qa-12-mac: pr-qa-12 belongs to pid 200, which is still running'
      })
      expect([...tart.table.keys()].sort()).toEqual(['pr-qa-12', 'pr-qa-12-mac'])
      expect([...world.files.keys()].sort()).toEqual(['pr-qa-12-mac.json', 'pr-qa-12.json'])
    })
  }

  test('keeps an exited v1 lease when it deletes the VM, because the installed vm owns that file', () => {
    const tart = createFakeTart({'pr-qa-12-mac': 'running'})
    const world = downShell([stored(macLease(12, SELF)), v1Lease(12, {pid: 300, started: STARTED})])
    down(createMacHypervisor(tart.runner), MAC_12, AS_SELF, world.shell)
    expect([...tart.table.keys()]).toEqual([])
    expect([...world.files.keys()]).toEqual(['pr-qa-12.json'])
  })

  describe('a VM that the installed vm started under the bare name', () => {
    const exited: Owner = {pid: 300, started: STARTED}

    test('deletes the running bare VM and its fonts, and releases the v1 lease the caller holds', () =>
      withPullDir(pullDir => {
        plantFonts(pullDir, 'pr-qa-1')
        const tart = createFakeTart({'pr-qa-1': 'running'})
        const world = downShell([v1Lease(1, SELF)], pullDir)
        down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
        expect([...tart.table.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
        expect(readdirSync(pullDir)).toEqual([])
      }))

    test('releases the v1 lease the caller holds even when the process table cannot be read after the delete', () => {
      const tart = createFakeTart({'pr-qa-1': 'running'})
      const world = downShell([v1Lease(1, SELF)])
      const afterDelete = (): never => {
        throw new Error('ps failed')
      }
      const shell = {
        ...world.shell,
        readTable: () => (tart.table.size === 0 ? afterDelete() : world.shell.readTable()),
        readCaller: (env: Record<string, string | undefined>) => (tart.table.size === 0 ? afterDelete() : world.shell.readCaller(env))
      }
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, shell)
      expect([...tart.table.keys()]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
    })

    test('refuses with exit 73 and deletes nothing while another live session holds the v1 lease', () => {
      const tart = createFakeTart({'pr-qa-1': 'running'})
      const world = downShell([v1Lease(1, OTHER)])
      expect(refusalFrom(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell))).toEqual({
        exitCode: EXIT.inUse,
        message: 'refusing pr-qa-1-mac: pr-qa-1 belongs to pid 200, which is still running'
      })
      expect([...tart.table.keys()]).toEqual(['pr-qa-1'])
      expect([...world.files.keys()]).toEqual(['pr-qa-1.json'])
    })

    test('releases an exited v1 lease with the VM it named', () => {
      const tart = createFakeTart({'pr-qa-1': 'running'})
      const world = downShell([v1Lease(1, exited)])
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect([...tart.table.keys()]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
    })

    test('keeps the v1 lease when the VM delete fails', () => {
      const tart = createFakeTart({'pr-qa-1': 'running'})
      tart.failures.delete = 'fails'
      const world = downShell([v1Lease(1, SELF)])
      expect(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)).toThrow()
      expect([...world.files.keys()]).toEqual(['pr-qa-1.json'])
    })

    test('lets another session run up for the PR right after the owner ran down', async () => {
      await withWorktree(async worktree => {
        const vms: FakeVms = new Map([['pr-qa-12', 'running']])
        const world = upShell([v1Lease(12, SELF)])
        const hypervisor = fakeHypervisor(vms)
        down(hypervisor, MAC_12, AS_SELF, world.shell)
        await up(quietPlatform(hypervisor), MAC_12, worktree, HEADLESS, {QA_VM_OWNER_PID: '200'}, MAC_DEFAULT, world.shell)
        expect([...vms]).toEqual([['pr-qa-12-mac', 'running']])
        expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, OTHER, NO_MIC)))
      })
    })

    test('the lease records the run stamp of this vm up', async () => {
      await withWorktree(async worktree => {
        const world = upShell([])
        await up(quietPlatform(fakeHypervisor(new Map())), MAC_12, worktree, {...HEADLESS, run: 'run-20261028-134100'}, AS_SELF, MAC_DEFAULT, world.shell)
        expect(world.shell.store.read().map(entry => (entry.kind === 'known' ? entry.lease.run : undefined))).toEqual(['run-20261028-134100'])
      })
    })

    test('deletes only the new VM when both exist, and keeps the v1 lease of the bare VM that stays', () => {
      const tart = createFakeTart({'pr-qa-1': 'running', 'pr-qa-1-mac': 'running'})
      const world = downShell([stored(macLease(1, SELF)), v1Lease(1, SELF)])
      down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)
      expect([...tart.table.keys()]).toEqual(['pr-qa-1'])
      expect([...world.files.keys()]).toEqual(['pr-qa-1.json'])
    })

    test('leaves a stopped bare VM and its v1 lease alone, and names tart delete', async () => {
      const tart = createFakeTart({'pr-qa-1': 'stopped'})
      const world = downShell([v1Lease(1, SELF)])
      const printed = await captured('log', async () => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell))
      expect(printed).toEqual(['pr-qa-1-mac does not exist. pr-qa-1 is not running, so vm does not reach it. To remove it, run tart delete pr-qa-1'])
      expect([...tart.table.keys()]).toEqual(['pr-qa-1'])
      expect([...world.files.keys()]).toEqual(['pr-qa-1.json'])
    })
  })

  test('refuses with exit 73 when another vm command holds the lock of the VM id', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'})
    const world = downShell([stored(macLease(1, SELF))])
    world.held.add('pr-qa-1-mac')
    expect(vmErrorFrom(() => down(createMacHypervisor(tart.runner), MAC_1, AS_SELF, world.shell)).exitCode).toBe(EXIT.inUse)
    expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
  })
})

const refusalFrom = (action: () => void): {exitCode: number; message: string} => {
  const error = vmErrorFrom(action)
  return {exitCode: error.exitCode, message: error.message}
}

type FakeVms = Map<string, VmState>

const fakeHypervisor = (vms: FakeVms, failures: {launch?: boolean; agent?: boolean; destroy?: boolean} = {}): IHypervisor => ({
  listVms: () => [...vms].map(([name, state]) => ({name, state})),
  clone: (_base, vm) => void vms.set(vm, 'stopped'),
  launch: vm => {
    if (failures.launch) throw new VmError(`tart run ${vm} failed: no network`, EXIT.unavailable)
    vms.set(vm, 'running')
  },
  waitForAgent: async vm => {
    if (failures.agent) throw new VmError(`guest agent in ${vm} never answered`, EXIT.unavailable)
  },
  stop: vm => {
    vms.set(vm, 'stopped')
    return {ok: true}
  },
  destroy: vm => {
    if (failures.destroy) throw new VmError(`tart delete ${vm} failed: resource busy`, EXIT.unavailable)
    if (vms.get(vm) === 'running') throw new VmError(`tart delete ${vm} failed: the VM is running`, EXIT.unavailable)
    vms.delete(vm)
  },
  rename: unused('rename')
})

const quietPlatform = (hypervisor: IHypervisor): IPlatform => ({
  ...untouchedPlatform,
  hypervisor,
  guest: {...untouchedPlatform.guest, copyCheckout: () => {}, prepare: () => {}, sync: () => {}}
})

async function withWorktree(body: (worktree: string) => Promise<void>): Promise<void> {
  const worktree = mkdtempSync(join(tmpdir(), 'vm-up-wt-'))
  try {
    await body(worktree)
  } finally {
    rmSync(worktree, {recursive: true, force: true})
  }
}

describe('up', () => {
  test('a kernel refusal at launch exits 75 and leaves no clone', async () => {
    await withWorktree(async worktree => {
      const tart = createFakeTart({}, {launch: 'exits-at-limit'})
      const world = upShell([])
      const refusal = await rejectionOf(() => up(quietPlatform(createMacHypervisor(tart.runner, tart)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
      expect({exitCode: refusal.exitCode, message: refusal.message}).toEqual({
        exitCode: EXIT.tempFail,
        message: 'pr-qa-12-mac did not start: the host refused a third macOS guest: The number of VMs exceeds the system limit (other running VMs: pr-qa-64956-mac)'
      })
      expect([...tart.table]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
      expect([...world.held]).toEqual([])
    })
  })

  test('deletes the VM and releases the lease it took when the launch fails', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map()
      const world = upShell([])
      await expect(up(quietPlatform(fakeHypervisor(vms, {launch: true})), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)).rejects.toThrow('tart run pr-qa-12-mac failed: no network')
      expect([...vms.keys()]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
      expect([...world.held]).toEqual([])
    })
  })

  test('deletes the VM, its lease, and its inbox when the guest agent never answers after the lock is released', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        await expect(up(quietPlatform(fakeHypervisor(vms, {agent: true})), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)).rejects.toThrow('guest agent in pr-qa-12-mac never answered')
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
        expect(existsSync(inboxDir('pr-qa-12-mac', pullDir))).toBe(false)
        expect([...world.held]).toEqual([])
      })
    )
  })

  test('deletes the VM, its lease, and its inbox when the checkout copy fails', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const platform = quietPlatform(fakeHypervisor(vms))
        const failing: IPlatform = {
          ...platform,
          guest: {
            ...platform.guest,
            copyCheckout: () => {
              throw new VmError('tart exec pr-qa-12-mac tar failed', EXIT.unavailable)
            }
          }
        }
        await expect(up(failing, MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)).rejects.toThrow('tart exec pr-qa-12-mac tar failed')
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
        expect(existsSync(inboxDir('pr-qa-12-mac', pullDir))).toBe(false)
      })
    )
  })

  test('names the fonts in the release when the fonts directory cannot be replaced', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const locked = join(fontsDir('pr-qa-12-mac', pullDir), 'locked')
        mkdirSync(locked, {recursive: true})
        writeFileSync(join(locked, 'old.ttf'), '')
        chmodSync(locked, 0o555)
        try {
          let failure: unknown
          const warnings = await captured('error', () => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell).catch(error => (failure = error)))
          expect(failure).toBeInstanceOf(Error)
          expect(warnings.some(line => line.startsWith('WARNING:') && line.includes(fontsDir('pr-qa-12-mac', pullDir)))).toBe(true)
          expect([...vms.keys()]).toEqual([])
          expect([...world.files.keys()]).toEqual([])
        } finally {
          chmodSync(locked, 0o755)
        }
      })
    )
  })

  test('warns, and keeps the lease that names the VM, when the VM cannot be deleted after the agent never answers', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const warnings = await captured('error', () => up(quietPlatform(fakeHypervisor(vms, {agent: true, destroy: true})), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(warnings).toEqual(['WARNING: could not delete pr-qa-12-mac after vm up stopped: tart delete pr-qa-12-mac failed: resource busy. Run vm down 12 mac'])
        expect([...vms.keys()]).toEqual(['pr-qa-12-mac'])
        expect([...world.files.values()]).toEqual([stored(macLease(12, SELF, NO_MIC))])
        expect(existsSync(inboxDir('pr-qa-12-mac', pullDir))).toBe(false)
      })
    )
  })

  test('installs the fonts from a relative worktree path, which vm resolves before it changes directory', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        mkdirSync(join(worktree, 'fonts'))
        for (const name of ['Ui.woff2', 'UiBold.woff2', 'Mono.woff2']) writeFileSync(join(worktree, 'fonts', name), `font ${name}`)
        const profile: PlatformProfile = {...MAC_DEFAULT, fonts: {ui: 'fonts/Ui.woff2', uiBold: 'fonts/UiBold.woff2', mono: 'fonts/Mono.woff2'}}
        const world = upShell([], pullDir)
        const warnings = await captured('error', () => up(quietPlatform(fakeHypervisor(new Map())), MAC_12, relative(process.cwd(), worktree), HEADLESS, AS_SELF, profile, world.shell))
        expect(warnings).toEqual([])
        expect(readFileSync(join(fontsDir('pr-qa-12-mac', pullDir), 'ui-bold.woff2'), 'utf8')).toBe('font UiBold.woff2')
      })
    )
  })

  test('prints the real error when a font cannot be read', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const profile: PlatformProfile = {...MAC_DEFAULT, fonts: {ui: 'fonts/Ui.woff2', uiBold: 'fonts/UiBold.woff2', mono: 'fonts/Mono.woff2'}}
        mkdirSync(join(worktree, 'fonts'))
        for (const name of ['Ui.woff2', 'UiBold.woff2', 'Mono.woff2']) writeFileSync(join(worktree, 'fonts', name), 'font')
        chmodSync(join(worktree, 'fonts', 'Ui.woff2'), 0o000)
        const world = upShell([], pullDir)
        const warnings = await captured('error', () => up(quietPlatform(fakeHypervisor(new Map())), MAC_12, worktree, HEADLESS, AS_SELF, profile, world.shell))
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('EACCES')
        expect(warnings[0]).toContain('QA videos fall back to system fonts')
      })
    )
  })

  test('creates the inbox of the VM as a real directory with mode 0700', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const world = upShell([], pullDir)
        await up(quietPlatform(fakeHypervisor(new Map())), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
        expect(lstatSync(inboxDir('pr-qa-12-mac', pullDir)).isDirectory()).toBe(true)
        expect(lstatSync(inboxDir('pr-qa-12-mac', pullDir)).mode & 0o777).toBe(0o700)
      })
    )
  })

  test('refuses with 64 when a symlink sits at the inbox path, and deletes the VM and its lease', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        mkdirSync(join(pullDir, 'pr-qa-12-mac'))
        symlinkSync(worktree, inboxDir('pr-qa-12-mac', pullDir))
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const refusal = await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(refusal.exitCode).toBe(EXIT.usage)
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
        expect(existsSync(worktree)).toBe(true)
      })
    )
  })

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    test(`a ${signal} during the agent wait deletes the VM, its lease, and its inbox at the next checkpoint, then raises ${signal}, and the checkout is never copied`, async () => {
      await withWorktree(worktree =>
        withPullDirAsync(async pullDir => {
          const vms: FakeVms = new Map()
          const world = upShell([], pullDir)
          const copied: string[] = []
          const platform = quietPlatform(fakeHypervisor(vms))
          const interrupted: IPlatform = {
            ...platform,
            hypervisor: {...platform.hypervisor, waitForAgent: async () => void world.signals.pending.push(signal)},
            guest: {...platform.guest, copyCheckout: vm => void copied.push(vm)}
          }
          const outcome = await up(interrupted, MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell).then(
            () => undefined,
            (error: unknown) => error
          )
          expect(outcome).toBeInstanceOf(SignalExit)
          expect(world.signals.raised).toEqual([signal])
          expect(copied).toEqual([])
          expect([...vms.keys()]).toEqual([])
          expect([...world.files.keys()]).toEqual([])
          expect(existsSync(inboxDir('pr-qa-12-mac', pullDir))).toBe(false)
          expect([...world.held]).toEqual([])
        })
      )
    })
  }

  type Step = 'launch' | 'waitForAgent' | 'copyCheckout' | 'prepare'

  // Each step records that it ran, and the step named by signalAt also queues a signal, the way a signal lands during a synchronous section.
  const steppingPlatform = (vms: FakeVms, ran: Step[], interrupt: {at: Step; signals: ReturnType<typeof createFakeSignals>; fails?: boolean}): IPlatform => {
    const platform = quietPlatform(fakeHypervisor(vms))
    const step = (name: Step): void => {
      ran.push(name)
      if (name !== interrupt.at) return
      interrupt.signals.pending.push('SIGINT')
      if (interrupt.fails === true) throw new VmError(`${name} failed (child signal SIGINT)`, EXIT.unavailable)
    }
    return {
      ...platform,
      hypervisor: {
        ...platform.hypervisor,
        launch: (vm, options) => {
          platform.hypervisor.launch(vm, options)
          step('launch')
        },
        waitForAgent: async () => step('waitForAgent')
      },
      guest: {...platform.guest, copyCheckout: () => step('copyCheckout'), prepare: () => step('prepare')}
    }
  }

  const outcomeOf = (action: () => Promise<void>): Promise<unknown> =>
    action().then(
      () => undefined,
      (error: unknown) => error
    )

  for (const [at, next] of [
    ['launch', 'waitForAgent'],
    ['waitForAgent', 'copyCheckout'],
    ['copyCheckout', 'prepare'],
    ['prepare', undefined]
  ] as const) {
    test(`a SIGINT during ${at} tears down at the checkpoint after it and raises SIGINT${next === undefined ? ', so vm up never reports success' : `, before ${next} runs`}`, async () => {
      await withWorktree(worktree =>
        withPullDirAsync(async pullDir => {
          const vms: FakeVms = new Map()
          const world = upShell([], pullDir)
          const ran: Step[] = []
          const outcome = await outcomeOf(() => up(steppingPlatform(vms, ran, {at, signals: world.signals}), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
          expect(outcome).toBeInstanceOf(SignalExit)
          expect(world.signals.raised).toEqual(['SIGINT'])
          expect(ran.at(-1)).toBe(at)
          expect([...vms.keys()]).toEqual([])
          expect([...world.files.keys()]).toEqual([])
          expect(existsSync(join(pullDir, 'pr-qa-12-mac'))).toBe(false)
        })
      )
    })
  }

  test('a SIGINT that also makes the step fail, as a terminal Ctrl-C kills the step child, ends by SIGINT and not by the step error', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const outcome = await outcomeOf(() => up(steppingPlatform(vms, [], {at: 'copyCheckout', signals: world.signals, fails: true}), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(outcome).toBeInstanceOf(SignalExit)
        expect(world.signals.raised).toEqual(['SIGINT'])
        expect(world.signals.exits).toEqual([130])
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
      })
    )
  })

  test('a signal during the release after a failed step ends by the signal and not by the step error', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const platform = quietPlatform(fakeHypervisor(vms))
        const interrupted: IPlatform = {
          ...platform,
          hypervisor: {
            ...platform.hypervisor,
            destroy: vm => {
              world.signals.pending.push('SIGTERM')
              platform.hypervisor.destroy(vm)
            }
          },
          guest: {
            ...platform.guest,
            copyCheckout: () => {
              throw new VmError('tart exec pr-qa-12-mac tar failed', EXIT.unavailable)
            }
          }
        }
        const outcome = await outcomeOf(() => up(interrupted, MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(outcome).toBeInstanceOf(SignalExit)
        expect(world.signals.exits).toEqual([143])
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
      })
    )
  })

  test('names the fonts in the teardown line once the fonts are installed', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const world = upShell([], pullDir)
        const lines = await captured('error', () => up(steppingPlatform(new Map(), [], {at: 'prepare', signals: world.signals}), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(lines).toEqual(['vm up stopped by SIGINT. Releasing the VM, the inbox, the fonts, the pull directory, and the lease of pr-qa-12-mac. If vm is killed before this ends, run vm down 12 mac'])
        expect(readdirSync(pullDir)).toEqual([])
      })
    )
  })

  test('prints one line naming vm down when a signal starts the teardown', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const world = upShell([], pullDir)
        const lines = await captured('error', () => up(steppingPlatform(new Map(), [], {at: 'waitForAgent', signals: world.signals}), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect(lines).toEqual(['vm up stopped by SIGINT. Releasing the VM, the inbox, the pull directory, and the lease of pr-qa-12-mac. If vm is killed before this ends, run vm down 12 mac'])
      })
    )
  })

  test('deletes the VM, its lease, its fonts, and its pull directory when prepare fails', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const vms: FakeVms = new Map()
        const world = upShell([], pullDir)
        const platform = quietPlatform(fakeHypervisor(vms))
        const failing: IPlatform = {
          ...platform,
          guest: {
            ...platform.guest,
            prepare: () => {
              throw new VmError('tart exec pr-qa-12-mac prepare failed', EXIT.unavailable)
            }
          }
        }
        await expect(up(failing, MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)).rejects.toThrow('tart exec pr-qa-12-mac prepare failed')
        expect([...vms.keys()]).toEqual([])
        expect([...world.files.keys()]).toEqual([])
        expect(readdirSync(pullDir)).toEqual([])
      })
    )
  })

  test('a refused up leaves the pull directory and the fonts of the VM that another session owns', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        mkdirSync(fontsDir('pr-qa-12-mac', pullDir), {recursive: true})
        writeFileSync(join(fontsDir('pr-qa-12-mac', pullDir), 'ui.woff2'), 'font')
        const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
        const world = upShell([stored(macLease(12, OTHER))], pullDir)
        expect((await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))).exitCode).toBe(EXIT.inUse)
        expect(existsSync(join(fontsDir('pr-qa-12-mac', pullDir), 'ui.woff2'))).toBe(true)
      })
    )
  })

  test('a signal before the admission ends releases nothing and still raises the signal', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map()
      const world = upShell([])
      const signals = world.signals
      const waiting = {...world.shell, admission: async <Result>(body: () => Promise<Result>): Promise<Result> => {
        await signals.host.checkpoint()
        return body()
      }}
      signals.pending.push('SIGTERM')
      const lines = await captured('error', () => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, waiting))
      expect(lines).toEqual([])
      expect(signals.raised).toEqual(['SIGTERM'])
      expect(signals.exits).toEqual([143])
      expect([...vms.keys()]).toEqual([])
      expect([...world.files.keys()]).toEqual([])
    })
  })

  test('stops listening for signals once the VM is up', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const world = upShell([], pullDir)
        await up(quietPlatform(fakeHypervisor(new Map())), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
        expect(world.signals.listening()).toEqual([])
      })
    )
  })

  test('exits 69 and takes no lease when it cannot delete the old clone', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map([['pr-qa-12-mac', 'stopped']])
      const world = upShell([])
      expect((await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms, {destroy: true})), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))).exitCode).toBe(EXIT.unavailable)
      expect([...vms.keys()]).toEqual(['pr-qa-12-mac'])
      expect([...world.files.keys()]).toEqual([])
    })
  })

  test('keeps a lease another session wrote after the failed boot took its own', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map()
      const world = upShell([])
      const hypervisor = fakeHypervisor(vms, {agent: true})
      const racing: IHypervisor = {
        ...hypervisor,
        waitForAgent: vm => {
          world.shell.store.write(macLease(12, OTHER))
          return hypervisor.waitForAgent(vm)
        }
      }
      await expect(up(quietPlatform(racing), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)).rejects.toThrow('guest agent in pr-qa-12-mac never answered')
      expect([...world.files.values()]).toEqual([stored(macLease(12, OTHER))])
    })
  })

  test('boots the clone it admitted and keeps its lease', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map()
      const world = upShell([])
      await up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
      expect([...vms]).toEqual([['pr-qa-12-mac', 'running']])
      expect([...world.files.values()]).toEqual([stored(macLease(12, SELF, NO_MIC))])
    })
  })

  for (const [order, leases] of [
    ['v2 file listed first', [stored(macLease(12, SELF)), v1Lease(12, OTHER)]],
    ['v1 file listed first', [v1Lease(12, OTHER), stored(macLease(12, SELF))]]
  ] as const) {
    test(`refuses its own VM id while the installed vm holds a live v1 lease for it, ${order}`, async () => {
      await withWorktree(async worktree => {
        const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
        const world = upShell([...leases])
        const refusal = await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
        expect({exitCode: refusal.exitCode, message: refusal.message}).toEqual({
          exitCode: EXIT.inUse,
          message: 'refusing pr-qa-12-mac: pr-qa-12 belongs to pid 200, which is still running'
        })
        expect([...vms]).toEqual([['pr-qa-12-mac', 'running']])
        expect(world.files.get('pr-qa-12.json')).toEqual(v1Lease(12, OTHER))
      })
    })
  }
})

// Records the guest setup each prepare receives, so a test can see what the guest was asked for.
const preparingPlatform = (hypervisor: IHypervisor): {platform: IPlatform; setups: GuestSetup[]} => {
  const setups: GuestSetup[] = []
  const platform = quietPlatform(hypervisor)
  return {setups, platform: {...platform, guest: {...platform.guest, prepare: (_vm, setup) => void setups.push(setup)}}}
}

describe('the microphone options', () => {
  test('vm up records no microphone in the lease and prepares a fresh clone without one by default', async () => {
    await withWorktree(async worktree => {
      const world = upShell([])
      const prepared = preparingPlatform(fakeHypervisor(new Map()))
      await up(prepared.platform, MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
      expect([...world.files.values()]).toEqual([stored(macLease(12, SELF, NO_MIC))])
      expect(prepared.setups.map(setup => [setup.freshClone, setup.audio])).toEqual([[true, NO_MIC]])
    })
  })

  test('vm up --mic loopback --mic-access granted records both and prepares the clone with both', async () => {
    await withWorktree(async worktree => {
      const world = upShell([])
      const prepared = preparingPlatform(fakeHypervisor(new Map()))
      await up(prepared.platform, MAC_12, worktree, {window: false, audio: BOOTED}, AS_SELF, MAC_DEFAULT, world.shell)
      expect([...world.files.values()]).toEqual([stored(macLease(12, SELF, BOOTED))])
      expect(prepared.setups.map(setup => [setup.freshClone, setup.audio])).toEqual([[true, BOOTED]])
    })
  })

  test('vm restart without --mic keeps the audio of the lease and prepares the VM with it', async () => {
    const world = upShell([stored(macLease(12, SELF, {mic: 'loopback', access: 'prompt'}))])
    const prepared = preparingPlatform(fakeHypervisor(new Map([['pr-qa-12-mac', 'running']])))
    await restart(prepared.platform, MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
    expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, SELF, {mic: 'loopback', access: 'prompt'})))
    expect(prepared.setups.map(setup => [setup.freshClone, setup.audio])).toEqual([[false, {mic: 'loopback', access: 'prompt'}]])
  })

  test('vm restart --mic none changes the device in the lease and keeps the access', async () => {
    const world = upShell([stored(macLease(12, SELF, BOOTED))])
    const prepared = preparingPlatform(fakeHypervisor(new Map([['pr-qa-12-mac', 'running']])))
    await restart(prepared.platform, MAC_12, {window: false, mic: 'none'}, AS_SELF, MAC_DEFAULT, world.shell)
    expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, SELF, {mic: 'none', access: 'granted'})))
    expect(prepared.setups.map(setup => setup.audio)).toEqual([{mic: 'none', access: 'granted'}])
  })

  test('vm restart of a VM with no lease records and prepares no microphone, because only a v1 lease means loopback', async () => {
    const world = upShell([])
    const prepared = preparingPlatform(fakeHypervisor(new Map([['pr-qa-12-mac', 'stopped']])))
    await restart(prepared.platform, MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
    expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, SELF, NO_MIC)))
    expect(prepared.setups.map(setup => setup.audio)).toEqual([NO_MIC])
  })

  test('execute passes the microphone options of vm up and vm restart through', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map()
      const prepared = preparingPlatform(fakeHypervisor(vms))
      const command: Command = {kind: 'up', id: MAC_12, worktree, window: false, audio: {mic: 'loopback', access: 'granted'}}
      const shell = upShell([]).shell
      await expect(execute(command, AS_SELF, () => DEFAULT_PROFILE, prepared.platform, {...HOST, guard: () => {}, upShell: shell})).resolves.toBe(0)
      await expect(execute({kind: 'restart', id: MAC_12, window: false, mic: 'none'}, AS_SELF, () => DEFAULT_PROFILE, prepared.platform, {...HOST, guard: () => {}, upShell: shell})).resolves.toBe(0)
      expect(prepared.setups.map(setup => setup.audio)).toEqual([BOOTED, {mic: 'none', access: 'granted'}])
    })
  })
})

describe('restart', () => {
  const hostAudio: Audio = {mic: 'host', access: 'prompt'}
  const exited: Owner = {pid: 300, started: STARTED}

  for (const [order, leases] of [
    ['v1 file listed first', [v1Lease(12, exited), stored(macLease(12, exited, hostAudio))]],
    ['v2 file listed first', [stored(macLease(12, exited, hostAudio)), v1Lease(12, exited)]]
  ] as const) {
    test(`takes the v2 lease with its audio and keeps the v1 file, ${order}`, async () => {
      const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
      const world = upShell([...leases])
      await restart(quietPlatform(fakeHypervisor(vms)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
      expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, SELF, hostAudio)))
      expect(world.files.get('pr-qa-12.json')).toEqual(v1Lease(12, exited))
      expect([...vms]).toEqual([['pr-qa-12-mac', 'running']])
      expect([...world.held]).toEqual([])
    })
  }

  test('launches the VM again and exits 69 when its guest agent never answers', async () => {
    const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
    const world = upShell([stored(macLease(12, SELF))])
    const error = await rejectionOf(() => restart(quietPlatform(fakeHypervisor(vms, {agent: true})), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('guest agent in pr-qa-12-mac never answered')
    expect([...vms]).toEqual([['pr-qa-12-mac', 'running']])
  })

  test('holds the admission lock through the launch and waits for the guest agent after releasing it', async () => {
    const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
    const world = upShell([stored(macLease(12, SELF))])
    const hypervisor = fakeHypervisor(vms)
    const heldDuring: Record<string, boolean> = {}
    const watched: IHypervisor = {
      ...hypervisor,
      launch: (vm, options) => {
        heldDuring.launch = world.admissionQueue.holding
        hypervisor.launch(vm, options)
      },
      waitForAgent: vm => {
        heldDuring.agentWait = world.admissionQueue.holding
        return hypervisor.waitForAgent(vm)
      }
    }
    await restart(quietPlatform(watched), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
    expect(heldDuring).toEqual({launch: true, agentWait: false})
  })

  test('refuses with exit 73 and writes nothing when another live session holds the lease', async () => {
    const vms: FakeVms = new Map([['pr-qa-12-mac', 'running']])
    const world = upShell([stored(macLease(12, OTHER))])
    expect((await rejectionOf(() => restart(quietPlatform(fakeHypervisor(vms)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell))).exitCode).toBe(EXIT.inUse)
    expect([...world.files.values()]).toEqual([stored(macLease(12, OTHER))])
  })
})

describe('restart of a VM that the installed vm started under the bare name', () => {
  test('stops and launches the bare VM, syncs it by that name, and takes a lease under the new name', async () => {
    const vms: FakeVms = new Map([['pr-qa-12', 'running']])
    const world = upShell([v1Lease(12, SELF)])
    const synced: string[] = []
    const platform = quietPlatform(fakeHypervisor(vms))
    await restart({...platform, guest: {...platform.guest, sync: vm => void synced.push(vm)}}, MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
    expect([...vms]).toEqual([['pr-qa-12', 'running']])
    expect(synced).toEqual(['pr-qa-12'])
    expect(world.files.get('pr-qa-12-mac.json')).toEqual(stored(macLease(12, SELF)))
    expect(world.files.get('pr-qa-12.json')).toEqual(v1Lease(12, SELF))
  })

  test('refuses with exit 73 while another live session holds the v1 lease', async () => {
    const vms: FakeVms = new Map([['pr-qa-12', 'running']])
    const world = upShell([v1Lease(12, OTHER)])
    expect((await rejectionOf(() => restart(quietPlatform(fakeHypervisor(vms)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell))).exitCode).toBe(EXIT.inUse)
    expect([...world.files.keys()]).toEqual(['pr-qa-12.json'])
  })

  test('is not refused by the guest limit, because the running bare VM already holds a guest', async () => {
    const vms: FakeVms = new Map([
      ['pr-qa-12', 'running'],
      ['pr-qa-3-mac', 'running']
    ])
    const world = upShell([v1Lease(12, SELF)])
    await restart(quietPlatform(fakeHypervisor(vms)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
    expect([...vms]).toEqual([
      ['pr-qa-12', 'running'],
      ['pr-qa-3-mac', 'running']
    ])
  })

  test('does not exist for restart when the bare VM is stopped', async () => {
    const vms: FakeVms = new Map([['pr-qa-12', 'stopped']])
    const error = await rejectionOf(() => restart(quietPlatform(fakeHypervisor(vms)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, upShell([]).shell))
    expect(error.exitCode).toBe(EXIT.noInput)
    expect(error.message).toBe('pr-qa-12-mac does not exist; run vm up 12 mac <worktree>. pr-qa-12 is not running, so vm does not reach it. To remove it, run tart delete pr-qa-12')
  })
})

describe('restart and up racing for the last macOS guest', () => {
  test('admits the restart and refuses the up with 75 from admission while tart keeps two guests', async () => {
    await withWorktree(async worktree => {
      const tart = createFakeTart({'pr-qa-12-mac': 'running', 'pr-qa-5-mac': 'running'})
      const world = upShell([stored(macLease(12, SELF)), stored(macLease(5, OTHER))])
      const hypervisor = createMacHypervisor(tart.runner, tart)
      const racing: {up?: Promise<void>} = {}
      const stopThenRace: IHypervisor = {
        ...hypervisor,
        stop: vm => {
          const result = hypervisor.stop(vm)
          if (racing.up === undefined) racing.up = up(quietPlatform(hypervisor), MAC_7, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
          return result
        }
      }
      await restart(quietPlatform(stopThenRace), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell)
      const raced = racing.up
      if (raced === undefined) throw new Error('the restart never stopped its VM')
      const refusal = await rejectionOf(() => raced)
      expect({exitCode: refusal.exitCode, fromAdmission: refusal.message.includes('macOS guests')}).toEqual({exitCode: EXIT.tempFail, fromAdmission: true})
      expect([...tart.table].sort()).toEqual([
        ['pr-qa-12-mac', 'running'],
        ['pr-qa-5-mac', 'running']
      ])
      expect([...world.files.keys()].sort()).toEqual(['pr-qa-12-mac.json', 'pr-qa-5-mac.json'])
    })
  })
})

describe('restart of a stopped VM when an up took the last macOS guest', () => {
  test('refuses with 75 from admission before it launches, and leaves the VM stopped', async () => {
    await withWorktree(async worktree => {
      const tart = createFakeTart({'pr-qa-12-mac': 'stopped', 'pr-qa-5-mac': 'running'})
      const world = upShell([stored(macLease(12, SELF)), stored(macLease(5, OTHER))])
      const hypervisor = createMacHypervisor(tart.runner, tart)
      await up(quietPlatform(hypervisor), MAC_7, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell)
      const refusal = await rejectionOf(() => restart(quietPlatform(hypervisor), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell))
      expect({exitCode: refusal.exitCode, fromAdmission: refusal.message.startsWith('refusing pr-qa-12-mac: the host already runs 2 macOS guests')}).toEqual({exitCode: EXIT.tempFail, fromAdmission: true})
      expect(tart.launched.map(launch => launch.vm)).toEqual(['pr-qa-7-mac'])
      expect(tart.table.get('pr-qa-12-mac')).toBe('stopped')
    })
  })
})

describe('restart of a stopped VM on a nearly full disk', () => {
  test('refuses with 74 from the same disk check as up, and leaves the VM stopped', async () => {
    const tart = createFakeTart({'pr-qa-12-mac': 'stopped'})
    const world = upShell([stored(macLease(12, SELF))])
    const refusal = await rejectionOf(() => restart(quietPlatform(createMacHypervisor(tart.runner, tart)), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, {...world.shell, freeBytes: () => 5 * 2 ** 30}))
    expect(refusal.exitCode).toBe(EXIT.ioErr)
    expect(tart.launched).toEqual([])
    expect(tart.table.get('pr-qa-12-mac')).toBe('stopped')
  })
})

describe('restart --mic when admission refuses', () => {
  test('leaves the lease with the microphone the VM booted with', async () => {
    const tart = createFakeTart({'pr-qa-12-mac': 'stopped'})
    const world = upShell([stored(macLease(12, SELF, NO_MIC))])
    const refusal = await rejectionOf(() =>
      restart(quietPlatform(createMacHypervisor(tart.runner, tart)), MAC_12, {window: false, mic: 'loopback'}, AS_SELF, MAC_DEFAULT, {...world.shell, freeBytes: () => 5 * 2 ** 30})
    )
    expect(refusal.exitCode).toBe(EXIT.ioErr)
    expect(world.shell.store.read().map(entry => (entry.kind === 'known' ? entry.lease.audio : undefined))).toEqual([NO_MIC])
  })
})

describe('orderedSegments', () => {
  test('orders segments by number, so segment-2 plays before segment-10', () => {
    const files = ['segment-10.mov', 'recording.json', 'segment-2.mov', 'segment-1.mov']
    expect(orderedSegments(files, createMacRecorder().segmentIndex)).toEqual(['segment-1.mov', 'segment-2.mov', 'segment-10.mov'])
  })
})


const GUARDED: VmCommand[] = [
  {kind: 'exec', id: MAC_7, commandLine: 'true', target: {platform: 'mac'}},
  {kind: 'pull', id: MAC_7, path: '/tmp/a', name: 'a'},
  {kind: 'push', id: MAC_7, name: 'a.png'},
  {kind: 'record-start', id: MAC_7, step: STEP_1, caption: 'open'},
  {kind: 'record-stop', id: MAC_7},
  {kind: 'record-mark', id: MAC_7, mark: 'key', text: 'Enter'},
  {kind: 'record-pause', id: MAC_7, reason: 'human sign-in'},
  {kind: 'record-resume', id: MAC_7},
  {kind: 'browser', id: MAC_7},
  {kind: 'session-inject-electron', id: MAC_7, port: 9222, url: undefined}
]

const UNGUARDED: VmCommand[] = [
  {kind: 'up', id: MAC_7, worktree: '/tmp/wt', window: false, audio: {mic: 'none', access: 'prompt'}},
  {kind: 'down', id: MAC_7, force: false},
  {kind: 'restart', id: MAC_7, window: false},
  {kind: 'render', id: MAC_7, step: STEP_1},
  {kind: 'image-build', platform: 'mac', checkout: undefined},
  {kind: 'image-provision', platform: 'mac'},
  {kind: 'image-warm', platform: 'mac', checkout: '/tmp/wt'},
  {kind: 'image-grant', platform: 'mac'},
  {kind: 'image-approve', platform: 'mac'},
  {kind: 'image-signin', platform: 'mac'},
  {kind: 'image-audio', platform: 'mac'}
]

describe('commandPlatform', () => {
  test('reads the platform of the VM or image a command names', () => {
    expect(commandPlatform({kind: 'down', id: WIN_7, force: false})).toBe('win')
    expect(commandPlatform({kind: 'image-grant', platform: 'win'})).toBe('win')
  })
})

describe('ownedVm', () => {
  for (const command of GUARDED) {
    test(`${command.kind} acts on the VM of its PR and platform, so it checks the owner`, () => {
      expect(ownedVm(command)).toEqual({pr: 7, platform: 'mac'})
      expect(ownedVm({...command, id: WIN_7} as typeof command)).toEqual({pr: 7, platform: 'win'})
    })
  }

  for (const command of UNGUARDED) {
    test(`${command.kind} does not go through the owner check`, () => {
      expect(ownedVm(command)).toBeUndefined()
    })
  }
})

const unused = (member: string) => (): never => {
  throw new Error(`the owner check must refuse before ${member} runs`)
}

const untouchedPlatform: IPlatform = {
  name: 'mac',
  capacity: {kind: 'guests', max: 2},
  hypervisor: {listVms: unused('listVms'), clone: unused('clone'), launch: unused('launch'), waitForAgent: unused('waitForAgent'), stop: unused('stop'), destroy: unused('destroy'), rename: unused('rename')},
  guest: {
    exec: unused('exec'),
    push: unused('push'),
    pushSecret: unused('pushSecret'),
    pull: unused('pull'),
    copyCheckout: unused('copyCheckout'),
    prepare: unused('prepare'),
    sync: unused('sync'),
    explainExecFailure: unused('explainExecFailure'),
    injectSession: unused('injectSession'),
    performOs: unused('performOs'),
    browser: unused('browser')
  },
  recorder: {start: unused('start'), stop: unused('stop'), discard: unused('discard'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), markInput: unused('markInput'), segmentIndex: unused('segmentIndex')},
  image: {steps: [], session: unused('session'), runStep: unused('runStep')},
  doctorFacts: unused('doctorFacts')
}

const noVmsPlatform: IPlatform = {...untouchedPlatform, hypervisor: {...untouchedPlatform.hypervisor, listVms: () => []}}

const MAC_DEFAULT = profileFor(DEFAULT_PROFILE, 'mac')

const noProfile = (): Profile => {
  throw new Error('the owner check must refuse before the profile loads')
}

describe('execute', () => {
  for (const command of GUARDED) {
    test(`${command.kind} exits 73 and touches nothing when another live session holds the VM`, async () => {
      const checked: VmId[] = []
      const refuse = (id: VmId): void => {
        checked.push(id)
        throw new VmError(`refusing ${vmName(id)}: held`, EXIT.inUse)
      }
      const error = await execute(command, {}, noProfile, untouchedPlatform, {...HOST, guard: refuse}).then(
        () => undefined,
        (failure: unknown) => failure
      )
      expect(error).toBeInstanceOf(VmError)
      expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.inUse)
      expect(checked).toEqual([{pr: 7, platform: 'mac'}])
    })
  }
})

describe('collectVms', () => {
  const failing: IHypervisor = {...fakeHypervisor(new Map()), listVms: () => { throw new VmError('tart list failed: no hypervisor', EXIT.unavailable) }}
  const NO_PARALLELS = {win: 'Parallels Desktop Pro is not installed'}
  const collect = (hypervisors: Hypervisors, enabled: readonly PlatformName[] = PLATFORM_NAMES.filter(name => hypervisors[name] !== undefined)) => {
    const warnings: string[] = []
    return {...collectVms(enabled, hypervisors, NO_PARALLELS, message => warnings.push(message)), warnings}
  }

  test('warns about an enabled platform that this host cannot run, with its reason, and fails when it is the only one', () => {
    const result = collect({}, ['win'])
    expect(result.warnings).toEqual(['win VMs are not listed: Parallels Desktop Pro is not installed'])
    expect(result.allFailed).toBe(true)
  })

  test('lists mac and warns about win when the profile enables both', () => {
    const result = collect({mac: fakeHypervisor(new Map([['pr-qa-1-mac', 'running']]))}, ['mac', 'win'])
    expect(result.vms.map(vm => vm.name)).toEqual(['pr-qa-1-mac'])
    expect(result.warnings).toEqual(['win VMs are not listed: Parallels Desktop Pro is not installed'])
    expect(result.allFailed).toBe(false)
  })

  test('joins the VMs of every enabled platform', () => {
    const result = collect({mac: fakeHypervisor(new Map([['pr-qa-1-mac', 'running']])), win: fakeHypervisor(new Map([['pr-qa-1-win', 'stopped']]))})
    expect(result.vms.map(vm => vm.name)).toEqual(['pr-qa-1-mac', 'pr-qa-1-win'])
    expect(result.warnings).toEqual([])
    expect(result.allFailed).toBe(false)
  })

  test('skips a platform whose list fails and warns with its name and the reason', () => {
    const result = collect({mac: fakeHypervisor(new Map([['pr-qa-1-mac', 'running']])), win: failing})
    expect(result.vms.map(vm => vm.name)).toEqual(['pr-qa-1-mac'])
    expect(result.warnings).toEqual(['win VMs are not listed: tart list failed: no hypervisor'])
    expect(result.allFailed).toBe(false)
  })

  test('reports that every platform failed, and keeps the warnings', () => {
    const result = collect({mac: failing, win: failing})
    expect(result.vms).toEqual([])
    expect(result.warnings.length).toBe(2)
    expect(result.allFailed).toBe(true)
  })

  test('does not call a list with no enabled platform a failure', () => {
    expect(collect({}, []).allFailed).toBe(false)
  })

  test('vm list with only win enabled exits 69 and never needs the mac platform', () => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(vmErrorFrom(() => listVms({enabled: ['win'], platforms: {}, unavailable: NO_PARALLELS}, false)).exitCode).toBe(EXIT.unavailable)
      expect(spy.mock.calls.map(call => String(call[0]))).toEqual(['WARNING: win VMs are not listed: Parallels Desktop Pro is not installed'])
    } finally {
      spy.mockRestore()
    }
  })
})

const winLease = (pr: number, owner: Owner, slot: number, audio: Audio = NO_MIC): Lease => ({version: 2, platform: 'win', pr, owner, slot, audio})
const WIN_DEFAULT = profileFor(DEFAULT_PROFILE, 'win')

const quietWinPlatform = (hypervisor: IHypervisor, extras: Partial<Pick<IWinPlatform, 'execWin' | 'activation' | 'imageVersions' | 'guest'>> = {}): IWinPlatform => ({
  ...quietPlatform(hypervisor),
  name: 'win',
  capacity: {kind: 'slots'},
  execWin: unused('execWin'),
  activation: () => true,
  imageVersions: () => undefined,
  ...extras
})

const HOST_MIC: Audio = {mic: 'host', access: 'prompt'}
const winCloneWithHostMic = (): FakeVm => {
  const template = fakeVm({name: 'pr-qa-7-win'})
  const devices = [...template.sharing.devices, {kind: 'sound0/input', connected: true}]
  return {...template, state: 'running', sharing: {...template.sharing, devices}}
}
const hostInputOf = (vm: FakeVm): boolean | undefined => vm.sharing.devices.find(device => device.kind === 'sound0/input')?.connected

const winUpShell = (leases: StoredLease[], slots: Slot[], pullDir: string) => {
  const world = upShell(leases, pullDir)
  const memorySlots = createMemorySlots(slots)
  return {...world, slots: memorySlots.files, shell: {...world.shell, slots: memorySlots.store}}
}

describe('the win platform in the VM commands', () => {
  test('vm up, vm restart, and vm down accept a win target', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const memory = createMemoryHypervisor({'pr-qa-base-win-1': 'stopped'})
        const platform = quietWinPlatform(memory.hypervisor)
        const world = winUpShell([], [], pullDir)
        await quiet(() => up(platform, WIN_7, worktree, HEADLESS, AS_SELF, WIN_DEFAULT, world.shell))
        expect(memory.table.get('pr-qa-7-win')).toBe('running')
        expect([...world.slots.values()].map(slot => [slot.slot, slot.vm])).toEqual([[1, 'pr-qa-7-win']])
        await quiet(() => restart(platform, WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell))
        expect(memory.table.get('pr-qa-7-win')).toBe('running')
        await quiet(async () => down(memory.hypervisor, WIN_7, AS_SELF, world.shell))
        expect([...memory.table.keys()]).toEqual(['pr-qa-base-win-1'])
        expect([...world.files.keys()]).toEqual([])
        expect([...world.slots.keys()]).toEqual([])
      })
    )
  })

  test('vm restart win against fakePrlctl leaves a running clone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-restart-win-'))
    try {
      const fake = fakeWinDeps({root, vms: [fakeVm({name: 'pr-qa-7-win', state: 'running'})]})
      const win = createWinPlatform(fake.deps)
      const world = winUpShell([stored(winLease(7, SELF, 1))], [{slot: 1, vm: 'pr-qa-7-win', owner: SELF}], NO_PULL_DIR)
      await quiet(() => restart(quietWinPlatform(win.hypervisor), WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell))
      expect(fake.prlctl.vms().map(vm => [vm.name, vm.state])).toEqual([['pr-qa-7-win', 'running']])
      expect(world.files.get('pr-qa-7-win.json')).toEqual(stored(winLease(7, SELF, 1, DEFAULT_AUDIO)))
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('vm restart --mic of a stopped win clone with the real win guest sync starts the clone and records the new mic', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-restart-win-'))
    try {
      const fake = fakeWinDeps({root, vms: [fakeVm({name: 'pr-qa-7-win', state: 'stopped'})]})
      const win = createWinPlatform(fake.deps)
      const quietGuest = quietWinPlatform(win.hypervisor).guest
      const world = winUpShell([stored(winLease(7, SELF, 1, DEFAULT_AUDIO))], [{slot: 1, vm: 'pr-qa-7-win', owner: SELF}], NO_PULL_DIR)
      await quiet(() => restart(quietWinPlatform(win.hypervisor, {guest: {...quietGuest, sync: win.guest.sync}}), WIN_7, {window: false, mic: 'none'}, AS_SELF, WIN_DEFAULT, world.shell))
      expect(fake.prlctl.vms().map(vm => [vm.name, vm.state])).toEqual([['pr-qa-7-win', 'running']])
      expect(world.files.get('pr-qa-7-win.json')).toEqual(stored(winLease(7, SELF, 1, {...DEFAULT_AUDIO, mic: 'none'})))
      expect(fake.lines.err.filter(line => line.startsWith('vm: could not flush the disk cache of pr-qa-7-win'))).toHaveLength(1)
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('vm restart win of a clone whose lease has --mic host keeps the host microphone and restarts it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-restart-win-'))
    try {
      const fake = fakeWinDeps({root, vms: [winCloneWithHostMic()]})
      const win = createWinPlatform(fake.deps)
      const world = winUpShell([stored(winLease(7, SELF, 1, HOST_MIC))], [{slot: 1, vm: 'pr-qa-7-win', owner: SELF}], NO_PULL_DIR)
      await quiet(() => restart(quietWinPlatform(win.hypervisor), WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell))
      expect(fake.prlctl.vms().map(vm => [vm.name, vm.state, hostInputOf(vm)])).toEqual([['pr-qa-7-win', 'running', true]])
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('vm restart --mic none of a win clone that runs with the host microphone disconnects it and restarts the clone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-restart-win-'))
    try {
      const fake = fakeWinDeps({root, vms: [winCloneWithHostMic()]})
      const win = createWinPlatform(fake.deps)
      const world = winUpShell([stored(winLease(7, SELF, 1, HOST_MIC))], [{slot: 1, vm: 'pr-qa-7-win', owner: SELF}], NO_PULL_DIR)
      await quiet(() => restart(quietWinPlatform(win.hypervisor), WIN_7, {window: false, mic: 'none'}, AS_SELF, WIN_DEFAULT, world.shell))
      expect(fake.prlctl.vms().map(vm => [vm.name, vm.state, hostInputOf(vm)])).toEqual([['pr-qa-7-win', 'running', false]])
      expect(world.files.get('pr-qa-7-win.json')).toEqual(stored(winLease(7, SELF, 1, {...HOST_MIC, mic: 'none'})))
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('vm restart --mic whose sync throws restores the microphone the VM booted with and boots nothing', async () => {
    const memory = createMemoryHypervisor({'pr-qa-7-win': 'stopped'})
    const world = winUpShell([stored(winLease(7, SELF, 1, NO_MIC))], [{slot: 1, vm: 'pr-qa-7-win', owner: SELF}], NO_PULL_DIR)
    const quietGuest = quietWinPlatform(memory.hypervisor).guest
    const failingSync = () => {
      throw new VmError('the guest did not answer', EXIT.unavailable)
    }
    const error = await rejectionOf(() => quiet(() => restart(quietWinPlatform(memory.hypervisor, {guest: {...quietGuest, sync: failingSync}}), WIN_7, {window: false, mic: 'loopback'}, AS_SELF, WIN_DEFAULT, world.shell)))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(world.shell.store.read().map(entry => (entry.kind === 'known' ? entry.lease.audio : undefined))).toEqual([NO_MIC])
    expect(memory.table.get('pr-qa-7-win')).toBe('stopped')
  })

  test('vm restart win of a VM with no lease takes its slot from the slot record', async () => {
    const memory = createMemoryHypervisor({'pr-qa-base-win-2': 'stopped', 'pr-qa-7-win': 'stopped'})
    const world = winUpShell([], [{slot: 2, vm: 'pr-qa-7-win'}], NO_PULL_DIR)
    await quiet(() => restart(quietWinPlatform(memory.hypervisor), WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell, {kind: 'licensed', count: 2}))
    expect(world.files.get('pr-qa-7-win.json')).toEqual(stored(winLease(7, SELF, 2, DEFAULT_AUDIO)))
    expect(memory.table.get('pr-qa-7-win')).toBe('running')
  })

  test('vm restart win of a VM with no lease and no slot record exits 66 and boots nothing', async () => {
    const memory = createMemoryHypervisor({'pr-qa-7-win': 'stopped'})
    const world = winUpShell([], [], NO_PULL_DIR)
    const error = await rejectionOf(() => restart(quietWinPlatform(memory.hypervisor), WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell))
    expect(error.exitCode).toBe(EXIT.noInput)
    expect(memory.table.get('pr-qa-7-win')).toBe('stopped')
  })

  test('vm restart win admits a stopped clone against the licensed capacity, not one slot', async () => {
    const memory = createMemoryHypervisor({'pr-qa-8-win': 'running', 'pr-qa-7-win': 'stopped'})
    const leases = [stored(winLease(8, OTHER, 1)), stored(winLease(7, SELF, 2))]
    const slots: Slot[] = [{slot: 1, vm: 'pr-qa-8-win', owner: OTHER}, {slot: 2, vm: 'pr-qa-7-win', owner: SELF}]
    const world = winUpShell(leases, slots, NO_PULL_DIR)
    await quiet(() => restart(quietWinPlatform(memory.hypervisor), WIN_7, {window: false}, AS_SELF, WIN_DEFAULT, world.shell, {kind: 'licensed', count: 2}))
    expect(memory.table.get('pr-qa-7-win')).toBe('running')
  })

  test('vm up win with no license prints the activation note and the image line of its base', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const memory = createMemoryHypervisor({'pr-qa-base-win-1': 'stopped'})
        const platform = quietWinPlatform(memory.hypervisor, {activation: () => false, imageVersions: base => (base === 'pr-qa-base-win-1' ? 'pwsh 7.5.1, git 2.49.0' : undefined)})
        const world = winUpShell([], [], pullDir)
        const errors = spyOn(console, 'error').mockImplementation(() => {})
        try {
          const lines = await captured('log', () => up(platform, WIN_7, worktree, HEADLESS, AS_SELF, WIN_DEFAULT, world.shell))
          expect(lines).toContain('image: pwsh 7.5.1, git 2.49.0')
          expect(errors.mock.calls.map(call => String(call[0]))).toContain('Windows is not activated')
        } finally {
          errors.mockRestore()
        }
      })
    )
  })

  test('vm up win says the activation is unknown when the guest cannot answer, and keeps the clone', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const memory = createMemoryHypervisor({'pr-qa-base-win-1': 'stopped'})
        const platform = quietWinPlatform(memory.hypervisor, {activation: () => undefined})
        const errors = spyOn(console, 'error').mockImplementation(() => {})
        try {
          await quiet(() => up(platform, WIN_7, worktree, HEADLESS, AS_SELF, WIN_DEFAULT, winUpShell([], [], pullDir).shell))
          const printed = errors.mock.calls.map(call => String(call[0]))
          expect(printed).toContain('Windows activation is unknown')
          expect(printed).not.toContain('Windows is not activated')
          expect(memory.table.get('pr-qa-7-win')).toBe('running')
        } finally {
          errors.mockRestore()
        }
      })
    )
  })

  test('vm up win prints no activation note when Windows is activated', async () => {
    await withWorktree(worktree =>
      withPullDirAsync(async pullDir => {
        const platform = quietWinPlatform(createMemoryHypervisor({'pr-qa-base-win-1': 'stopped'}).hypervisor)
        const errors = spyOn(console, 'error').mockImplementation(() => {})
        try {
          await quiet(() => up(platform, WIN_7, worktree, HEADLESS, AS_SELF, WIN_DEFAULT, winUpShell([], [], pullDir).shell))
          expect(errors.mock.calls.map(call => String(call[0]))).not.toContain('Windows is not activated')
        } finally {
          errors.mockRestore()
        }
      })
    )
  })

  test('vm list shows win VMs with their slot', () => {
    const memory = createMemoryHypervisor({'pr-qa-7-win': 'running'})
    const {vms} = collectVms(['win'], {win: memory.hypervisor}, {}, () => {})
    const [line] = renderList(vms, [stored(winLease(7, SELF, 2))], [{slot: 2, vm: 'pr-qa-7-win', owner: SELF}], TABLE, false)
    expect(line).toContain('pr-qa-7-win')
    expect(line).toContain('slot 2')
  })

  test('vm exec win runs a plain command line through the guest exec', async () => {
    const commands: string[] = []
    const platform = quietWinPlatform(fakeHypervisor(new Map([['pr-qa-7-win', 'running']])), {
      guest: {...untouchedPlatform.guest, exec: async (_vm, command) => (commands.push(command.commandLine), {code: 3, stdoutClosed: false}), explainExecFailure: () => undefined}
    })
    const code = await execute({kind: 'exec', id: WIN_7, commandLine: 'dir', target: {platform: 'win', token: 'standard'}}, {}, noProfile, platform, {...HOST, guard: () => {}})
    expect({code, commands}).toEqual({code: 3, commands: ['dir']})
  })

  test('vm exec win --detach sends a scheduled-task launcher through the guest exec, holding the command line', async () => {
    const commands: string[] = []
    const platform = quietWinPlatform(fakeHypervisor(new Map([['pr-qa-7-win', 'running']])), {
      guest: {...untouchedPlatform.guest, exec: async (_vm, command) => (commands.push(command.commandLine), {code: 0, stdoutClosed: false}), explainExecFailure: () => undefined}
    })
    const notes = await captured('error', async () => expect(await execute({kind: 'exec', id: WIN_7, commandLine: 'Start-Process notepad', target: {platform: 'win', token: 'standard', detach: true}}, {}, noProfile, platform, {...HOST, guard: () => {}})).toBe(0))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatch(/^detached log on this Mac: .*\/pr-qa-7-win\/detached\/[0-9a-f]{8}\.log\. vm down keeps it in .*\/Library\/Logs\/vm\/pr-qa-7-win-detached\/$/)
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain('Register-ScheduledTask')
    expect(commands[0]).toContain('Start-Process notepad')
  })

  for (const target of [{platform: 'win', token: 'elevated'}, {platform: 'win', token: 'standard', script: {name: 'setup.ps1', args: []}}] as const) {
    test(`vm exec win with ${'script' in target ? '--script' : '--elevated'} goes through execWin with the host stdio`, async () => {
      const requests: {vm: string; body: unknown; token: string; stdin: Uint8Array | undefined}[] = []
      const platform = quietWinPlatform(fakeHypervisor(new Map([['pr-qa-7-win', 'running']])), {
        execWin: async (vm, request) => {
          requests.push({vm, body: request.body, token: request.token, stdin: request.stdin})
          request.stdout(new TextEncoder().encode('out'))
          return 5
        }
      })
      const written: string[] = []
      const closed: boolean[] = []
      const openExecIo: ExecuteOptions['openExecIo'] = async () => ({
        stdin: new TextEncoder().encode('in'),
        stdout: bytes => void written.push(new TextDecoder().decode(bytes)),
        stderr: () => {},
        signal: new AbortController().signal,
        close: () => void closed.push(true)
      })
      const code = await execute({kind: 'exec', id: WIN_7, commandLine: 'script' in target ? '' : 'msiexec /i x.msi', target}, {}, noProfile, platform, {...HOST, guard: () => {}, openExecIo})
      expect(code).toBe(5)
      expect(requests).toEqual([
        {vm: 'pr-qa-7-win', body: 'script' in target ? {kind: 'script', name: 'setup.ps1', args: []} : {kind: 'text', text: 'msiexec /i x.msi'}, token: target.token, stdin: new TextEncoder().encode('in')}
      ])
      expect({written, closed}).toEqual({written: ['out'], closed: [true]})
    })
  }

  test('execute refuses a command whose platform differs from the platform it was given, and touches nothing', async () => {
    const vms: FakeVms = new Map([['pr-qa-7-mac', 'stopped']])
    const error = await rejectionOf(() => execute({kind: 'down', id: WIN_7, force: false}, {}, noProfile, quietPlatform(fakeHypervisor(vms)), HOST))
    expect(error.exitCode).toBe(EXIT.software)
    expect([...vms]).toEqual([['pr-qa-7-mac', 'stopped']])
  })

  test('up and restart refuse a win id on the mac platform before they name a VM', async () => {
    const platform = quietPlatform(fakeHypervisor(new Map()))
    expect((await rejectionOf(() => up(platform, WIN_7, '/tmp', HEADLESS, {}, MAC_DEFAULT, upShell([]).shell))).exitCode).toBe(EXIT.software)
    expect((await rejectionOf(() => restart(platform, WIN_7, {window: false}, {}, MAC_DEFAULT, upShell([]).shell))).exitCode).toBe(EXIT.software)
  })
})

describe('printed hints use the pr and platform form', () => {
  test('restart of a missing VM says how to run vm up', async () => {
    const world = upShell([])
    const error = await rejectionOf(() => restart(quietPlatform(fakeHypervisor(new Map())), MAC_12, {window: false}, AS_SELF, MAC_DEFAULT, world.shell))
    expect(error.message).toContain('vm up 12 mac <worktree>')
  })
})

const IMAGE_DONE: Markers = {
  provision: {at: '2026-10-14T10:00:00.000Z', inputs: {bun: '1'}},
  grant: {at: '2026-10-14T10:00:00.000Z', inputs: {}},
  audio: {at: '2026-10-14T10:00:00.000Z', inputs: {}},
  approve: {at: '2026-10-14T10:00:00.000Z', inputs: {chrome: '141'}},
  warm: {at: '2026-10-14T10:00:00.000Z', inputs: {}},
  signin: {at: '2026-10-14T10:00:00.000Z', inputs: {}}
}

type ImageWorld = {booted: string[]; ran: string[]; requests: ImageRequest[]; builder: IImageBuilder}

// A working image builder: a session reports the markers it was given and records every step it runs.
function fakeImageBuilder(facts: ImageFacts): ImageWorld {
  const world: ImageWorld = {booted: [], ran: [], requests: [], builder: {steps: MAC_STEPS, session: unused('session'), runStep: unused('runStep')}}
  const run = async (step: string): Promise<void> => {
    if (!MAC_STEPS.some(policy => policy.step === step)) throw new VmError(`no step ${step}`, EXIT.usage)
    world.ran.push(step)
  }
  world.builder = {
    steps: MAC_STEPS,
    session: async (base, request, use) => {
      world.booted.push(base)
      world.requests.push(request)
      await use({facts: () => facts, run})
    },
    runStep: async (base, step, request) => {
      world.booted.push(base)
      world.requests.push(request)
      await run(step)
    }
  }
  return world
}

const imagePlatform = (vms: Record<string, VmState>, facts: ImageFacts = {markers: IMAGE_DONE, inputs: {}, checkout: true}) => {
  const memory = createMemoryHypervisor(vms)
  const image = fakeImageBuilder(facts)
  return {table: memory.table, image, platform: {...untouchedPlatform, hypervisor: memory.hypervisor, image: image.builder}}
}

const quiet = async <Result>(action: () => Promise<Result>): Promise<Result> => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    return await action()
  } finally {
    log.mockRestore()
  }
}

describe('vm image build', () => {
  test('renames the old base once, then builds on pr-qa-base-mac', async () => {
    const world = imagePlatform({'pr-qa-base': 'stopped'})
    await quiet(() => execute({kind: 'image-build', platform: 'mac', checkout: undefined}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect([...world.table.keys()]).toEqual(['pr-qa-base-mac'])
    expect(world.image.booted).toEqual(['pr-qa-base-mac'])
  })

  test('leaves both bases alone when the new name already exists', async () => {
    const world = imagePlatform({'pr-qa-base': 'stopped', 'pr-qa-base-mac': 'stopped'})
    await quiet(() => execute({kind: 'image-build', platform: 'mac', checkout: undefined}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect([...world.table.keys()].sort()).toEqual(['pr-qa-base', 'pr-qa-base-mac'])
    expect(world.image.booted).toEqual(['pr-qa-base-mac'])
  })

  test('refuses with 73 and renames nothing while the old base runs', async () => {
    const world = imagePlatform({'pr-qa-base': 'running'})
    const error = await rejectionOf(() => execute({kind: 'image-build', platform: 'mac', checkout: undefined}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(error.exitCode).toBe(EXIT.inUse)
    expect([...world.table.keys()]).toEqual(['pr-qa-base'])
    expect(world.image.booted).toEqual([])
  })

  test('runs the steps the planner picks from the markers the session reports', async () => {
    const {approve, ...markers} = IMAGE_DONE
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'}, {markers, inputs: {}, checkout: true})
    await quiet(() => execute({kind: 'image-build', platform: 'mac', checkout: undefined}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(approve).toBeDefined()
    expect(world.image.ran).toEqual(['approve', 'signin'])
  })

  test('skips a due step that needs a checkout when the session has none', async () => {
    const {warm, ...markers} = IMAGE_DONE
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'}, {markers, inputs: {}, checkout: false})
    const lines = await captured('log', () => execute({kind: 'image-build', platform: 'mac', checkout: undefined}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(warm).toBeDefined()
    expect(world.image.ran).toEqual(['signin'])
    expect(lines).toContain('skipping warm: no --checkout given')
  })

  test('hands the platform only the image fields of the mac projection of the profile', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    const raw: Profile = {
      ...DEFAULT_PROFILE,
      platforms: {mac: {}, win: {licenses: 1}},
      provision: {files: [{host: '~/.npmrc', guest: '.npmrc'}, {host: '~/win.txt', guest: 'win.txt', platforms: ['win']}]}
    }
    await quiet(() => execute({kind: 'image-build', platform: 'mac', checkout: '/c'}, {}, () => raw, world.platform, HOST))
    expect(world.image.requests).toEqual([
      {
        checkout: '/c',
        profile: {
          mediaOrigins: DEFAULT_PROFILE.chrome.mediaOrigins,
          provisionFiles: [{host: '~/.npmrc', guest: '.npmrc'}],
          warm: undefined,
          worktreePaths: DEFAULT_PROFILE.worktree.paths,
          signin: DEFAULT_PROFILE.signin,
          keepCookies: DEFAULT_PROFILE.session.keepCookies
        }
      }
    ])
  })
})

describe('vm image build win', () => {
  const winImage = () => {
    const world = imagePlatform({'pr-qa-base-win-1': 'stopped', 'pr-qa-base-win-2': 'stopped'})
    return {...world, platform: {...world.platform, name: 'win' as const, capacity: {kind: 'slots' as const}}}
  }
  const licensed = (licenses: number): Profile => ({...DEFAULT_PROFILE, platforms: {win: {licenses}}})

  test('vm image build win with an unlicensed capacity steps slot 1 only', async () => {
    const world = winImage()
    await quiet(() => execute({kind: 'image-build', platform: 'win', checkout: undefined}, {}, () => licensed(0), world.platform, HOST))
    expect(world.image.booted).toEqual(['pr-qa-base-win-1'])
  })

  test('vm image build win with two licenses steps slots 1 and 2', async () => {
    const world = winImage()
    await quiet(() => execute({kind: 'image-build', platform: 'win', checkout: undefined}, {}, () => licensed(2), world.platform, HOST))
    expect(world.image.booted).toEqual(['pr-qa-base-win-1', 'pr-qa-base-win-2'])
  })

  test('vm image audio win with two licenses runs the step on both slot bases and names them', async () => {
    const world = winImage()
    const lines = await captured('log', () => execute({kind: 'image-provision', platform: 'win'}, {}, () => licensed(2), world.platform, HOST))
    expect(world.image.booted).toEqual(['pr-qa-base-win-1', 'pr-qa-base-win-2'])
    expect(lines.some(line => line.startsWith('provisioned pr-qa-base-win-1, pr-qa-base-win-2'))).toBe(true)
  })
})

describe('vm image steps on their own', () => {
  test('vm image audio mac runs the audio step on pr-qa-base-mac', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    await quiet(() => execute({kind: 'image-audio', platform: 'mac'}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(world.image.booted).toEqual(['pr-qa-base-mac'])
    expect(world.image.ran).toEqual(['audio'])
  })

  test('a step runs alone on pr-qa-base-mac', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    await quiet(() => execute({kind: 'image-grant', platform: 'mac'}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(world.image.booted).toEqual(['pr-qa-base-mac'])
    expect(world.image.ran).toEqual(['grant'])
  })

  test('the hint after provision names the next step of the platform table', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    const steps: StepPolicy[] = [{step: 'provision', rerun: 'when-due'}, {step: 'signin', rerun: 'always'}]
    const platform = {...world.platform, image: {...world.image.builder, steps}}
    const lines = await captured('log', () => execute({kind: 'image-provision', platform: 'mac'}, {}, () => DEFAULT_PROFILE, platform, HOST))
    expect(lines).toContain('provisioned pr-qa-base-mac. Next: vm image signin mac')
  })

  test('the hint after provision names the argument of a next step that needs one', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    const steps: StepPolicy[] = [{step: 'provision', rerun: 'when-due'}, {step: 'warm', rerun: 'when-due', needsCheckout: true}]
    const platform = {...world.platform, image: {...world.image.builder, steps}}
    const lines = await captured('log', () => execute({kind: 'image-provision', platform: 'mac'}, {}, () => DEFAULT_PROFILE, platform, HOST))
    expect(lines).toContain('provisioned pr-qa-base-mac. Next: vm image warm mac <checkout>')
  })

  test('the hint after provision names no command when the next step has no vm image verb', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    const steps: StepPolicy[] = [{step: 'provision', rerun: 'when-due'}, {step: 'isolate', rerun: 'when-due'}]
    const platform = {...world.platform, image: {...world.image.builder, steps}}
    const lines = await captured('log', () => execute({kind: 'image-provision', platform: 'mac'}, {}, () => DEFAULT_PROFILE, platform, HOST))
    expect(lines).toContain('provisioned pr-qa-base-mac')
    expect(lines.some(line => line.includes('Next:'))).toBe(false)
  })

  test('the rename command stands alone on the last line of the refusal', async () => {
    const world = imagePlatform({'pr-qa-base': 'stopped'})
    const error = await rejectionOf(() => execute({kind: 'image-grant', platform: 'mac'}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(error.message.split('\n').at(-1)).toBe('tart rename pr-qa-base pr-qa-base-mac')
  })

  test('a step refuses with 66 and names the rename command when only the old base exists', async () => {
    const world = imagePlatform({'pr-qa-base': 'stopped'})
    const error = await rejectionOf(() => execute({kind: 'image-grant', platform: 'mac'}, {}, () => DEFAULT_PROFILE, world.platform, HOST))
    expect(error.exitCode).toBe(EXIT.noInput)
    expect(error.message).toContain('tart rename pr-qa-base pr-qa-base-mac')
    expect(world.image.ran).toEqual([])
  })

  test('a step the platform does not list exits 64 and boots nothing', async () => {
    const world = imagePlatform({'pr-qa-base-mac': 'stopped'})
    const platform = {...world.platform, image: {...world.image.builder, steps: MAC_STEPS.filter(policy => policy.step !== 'grant')}}
    const error = await rejectionOf(() => execute({kind: 'image-grant', platform: 'mac'}, {}, () => DEFAULT_PROFILE, platform, HOST))
    expect(error.exitCode).toBe(EXIT.usage)
    expect(world.image.booted).toEqual([])
  })
})

describe('vm up and the base rename', () => {
  test('exits 66 and prints the rename command when only the old base exists', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map([['pr-qa-base', 'stopped']])
      const world = upShell([])
      const error = await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, world.shell))
      expect(error.exitCode).toBe(EXIT.noInput)
      expect(error.message).toContain('tart rename pr-qa-base pr-qa-base-mac')
      expect([...vms.keys()]).toEqual(['pr-qa-base'])
      expect([...world.files.keys()]).toEqual([])
    })
  })

  test('clones from pr-qa-base-mac', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map([['pr-qa-base-mac', 'stopped']])
      const sources: string[] = []
      const hypervisor = fakeHypervisor(vms)
      const recording: IHypervisor = {...hypervisor, clone: (base, vm) => (sources.push(base), hypervisor.clone(base, vm))}
      await quiet(() => up(quietPlatform(recording), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, upShell([]).shell))
      expect(sources).toEqual(['pr-qa-base-mac'])
    })
  })

  test('refuses with 73 while pr-qa-base-mac runs', async () => {
    await withWorktree(async worktree => {
      const vms: FakeVms = new Map([['pr-qa-base-mac', 'running']])
      const error = await rejectionOf(() => up(quietPlatform(fakeHypervisor(vms)), MAC_12, worktree, HEADLESS, AS_SELF, MAC_DEFAULT, upShell([]).shell))
      expect(error.exitCode).toBe(EXIT.inUse)
      expect(error.message).toContain('pr-qa-base-mac is running')
    })
  })
})

describe('image warm on a platform with no warm installs', () => {
  test('names the platform in the refusal', async () => {
    const raw: Profile = {...DEFAULT_PROFILE, warm: {installs: [{dir: 'w', command: 'x', lockfile: 'w/l', required: true, platforms: ['win']}], secretEnv: []}}
    const error = await execute({kind: 'image-warm', platform: 'mac', checkout: '/c'}, {}, () => raw, untouchedPlatform, HOST).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError ? error.message : undefined).toBe('the vm profile defines no warm step for mac, so there is nothing to warm')
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.config)
  })
})

const captured = async (stream: 'log' | 'error', action: () => Promise<unknown>): Promise<string[]> => {
  const spy = spyOn(console, stream).mockImplementation(() => {})
  try {
    await action().catch(() => undefined)
    return spy.mock.calls.map(call => String(call[0]))
  } finally {
    spy.mockRestore()
  }
}

type PullWorld = {pullDir: string; base: string; home: string; drop: string; cleanup: () => void}

function pullWorld(): PullWorld {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vm-commands-pull-')))
  const pullDir = join(base, 'pr-review-qa')
  const home = join(base, 'home')
  mkdirSync(pullDir)
  mkdirSync(join(home, 'Library', 'Caches'), {recursive: true})
  return {pullDir, base, home, drop: dropRootFor(home), cleanup: () => rmSync(base, {recursive: true, force: true})}
}

const guestPulling = (bytes: string, pulled: string[] = []): IPlatform => {
  const pull: IPlatform['guest']['pull'] = (vm, guestPath, hostFd) => {
    pulled.push(`${vm} ${guestPath}`)
    writeSync(hostFd, bytes)
    return COPY_COMPLETE
  }
  return {...noVmsPlatform, guest: {...noVmsPlatform.guest, pull}}
}

const pullCommand = (path = '/tmp/shot.png'): Extract<Command, {kind: 'pull'}> => ({kind: 'pull', id: MAC_7, path, name: path.split('/').at(-1) ?? ''})
const DAY_MS = 24 * 60 * 60 * 1000

describe('execute screenshot', () => {
  test('captures in the guest, pulls the PNG into the drop folder, and prints its host path', async () => {
    const world = pullWorld()
    try {
      const pulled: string[] = []
      const commands: string[] = []
      const base = guestPulling('png bytes', pulled)
      const platform: IPlatform = {...base, guest: {...base.guest, exec: async (_vm, command) => (commands.push(command.commandLine), {code: 0, stdoutClosed: false})}}
      const printed = await captured('log', () => execute({kind: 'screenshot', id: MAC_7, name: 'home'}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(commands).toEqual(["screencapture -x -t png '/tmp/vm-screenshot-home.png'"])
      expect(pulled).toEqual(['pr-qa-7-mac /tmp/vm-screenshot-home.png'])
      expect(printed).toEqual([join(world.drop, 'pr-qa-7-mac', 'home.png')])
    } finally {
      world.cleanup()
    }
  })

  test('a failed capture exits 69 and pulls nothing', async () => {
    const world = pullWorld()
    try {
      const pulled: string[] = []
      const base = guestPulling('png bytes', pulled)
      const platform: IPlatform = {...base, guest: {...base.guest, exec: async () => ({code: 1, stdoutClosed: false})}}
      const error = await rejectionOf(() => execute({kind: 'screenshot', id: MAC_7, name: 'home'}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(error.exitCode).toBe(EXIT.unavailable)
      expect(pulled).toEqual([])
    } finally {
      world.cleanup()
    }
  })
})

describe('execute input', () => {
  const drag = {kind: 'drag' as const, from: {x: 10, y: 20}, to: {x: 300, y: 20}, steps: 12}

  const acting = (recorder: Partial<IPlatform['recorder']>, sent: string[] = []): IPlatform => ({
    ...noVmsPlatform,
    guest: {...noVmsPlatform.guest, performOs: async (vm, action) => (sent.push(`${vm} ${JSON.stringify(action)}`), 1_800_000_000.25)},
    recorder: {...noVmsPlatform.recorder, ...recorder}
  })

  test('sends the action to the guest and prints the time the guest acted', async () => {
    const sent: string[] = []
    const platform = acting({markInput: () => 'not-recording'}, sent)
    const printed = await captured('log', () => execute({kind: 'input', id: MAC_7, action: drag}, {}, noProfile, platform, {...HOST, guard: () => {}}))
    expect(sent).toEqual([`pr-qa-7-mac ${JSON.stringify(drag)}`])
    expect(printed).toEqual(['acted at 2027-01-15T08:00:00.250Z'])
  })

  test('an action the guest cannot perform exits 69 with the guest reason', async () => {
    const platform: IPlatform = {...noVmsPlatform, guest: {...noVmsPlatform.guest, performOs: async () => { throw new Error('Windows input has no key "Hyper"') }}}
    const error = await rejectionOf(() => execute({kind: 'input', id: MAC_7, action: {kind: 'key', key: 'Hyper'}}, {}, noProfile, platform, {...HOST, guard: () => {}}))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('Windows input has no key "Hyper"')
  })

  test('during a recording, the action is logged as a timeline event at the time the guest acted', async () => {
    const marked: string[] = []
    const platform = acting({markInput: (vm, event) => (marked.push(`${vm} ${JSON.stringify(event)}`), 'marked')})
    await execute({kind: 'input', id: MAC_7, action: drag}, {}, noProfile, platform, {...HOST, guard: () => {}})
    expect(marked).toEqual([`pr-qa-7-mac ${JSON.stringify(inputMark(drag, 1_800_000_000.25))}`])
  })

  test('a move logs no timeline event', async () => {
    const platform = acting({})
    expect(await execute({kind: 'input', id: MAC_7, action: {kind: 'move', point: {x: 1, y: 2}}}, {}, noProfile, platform, {...HOST, guard: () => {}})).toBe(0)
  })

  test('a mark that fails warns and still exits 0, because the input already happened', async () => {
    const platform = acting({markInput: () => { throw new Error('the recorder pipe is gone') }})
    const warned = await captured('error', async () => expect(await execute({kind: 'input', id: MAC_7, action: drag}, {}, noProfile, platform, {...HOST, guard: () => {}})).toBe(0))
    expect(warned).toEqual(['vm: the drag happened, but the video will not show it: the recorder pipe is gone'])
  })
})

describe('execute pull', () => {
  test('writes into the folder of the run that the lease names, so an earlier VM of the same name never mixes in', async () => {
    const world = pullWorld()
    try {
      const leases = upShell([stored({...macLease(7, SELF, NO_MIC), run: 'run-20261028-134100'})])
      const options = {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: leases.shell}
      const printed = await captured('log', () => execute(pullCommand(), {}, noProfile, guestPulling('guest bytes'), options))
      const path = join(world.drop, 'pr-qa-7-mac', 'run-20261028-134100', 'shot.png')
      expect(printed).toEqual([path])
      expect(readFileSync(path, 'utf8')).toBe('guest bytes')
    } finally {
      world.cleanup()
    }
  })

  test('a run stamp that is not one path component is refused before any write', async () => {
    const world = pullWorld()
    try {
      const leases = upShell([stored({...macLease(7, SELF, NO_MIC), run: '../escape'})])
      const options = {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: leases.shell}
      const error = await rejectionOf(() => execute(pullCommand(), {}, noProfile, guestPulling('guest bytes'), options))
      expect(error.exitCode).toBe(EXIT.usage)
    } finally {
      world.cleanup()
    }
  })

  test('writes the guest file to <drop root>/<vm>/<name> and prints that path as its one stdout line', async () => {
    const world = pullWorld()
    try {
      const pulled: string[] = []
      const printed = await captured('log', () => execute(pullCommand(), {}, noProfile, guestPulling('guest bytes', pulled), {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      const target = join(world.drop, 'pr-qa-7-mac', 'shot.png')
      expect(pulled).toEqual(['pr-qa-7-mac /tmp/shot.png'])
      expect(printed).toEqual([target])
      expect(readFileSync(target, 'utf8')).toBe('guest bytes')
      expect(readdirSync(world.pullDir)).toEqual([])
    } finally {
      world.cleanup()
    }
  })

  test('writes nothing outside the drop root, whatever directory the guest path names', async () => {
    const world = pullWorld()
    try {
      for (const path of ['/Users/admin/.zshrc', '/tmp/x/.zshenv', '/etc/hosts']) {
        await captured('log', () => execute(pullCommand(path), {}, noProfile, guestPulling('guest bytes'), {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      }
      expect(readdirSync(join(world.drop, 'pr-qa-7-mac')).sort()).toEqual(['.zshenv', '.zshrc', 'hosts'])
      expect(readdirSync(world.home).sort()).toEqual(['Library'])
    } finally {
      world.cleanup()
    }
  })

  test('exits 74, names the path, and never reads the guest when a directory from home to the drop root is a symlink', async () => {
    const world = pullWorld()
    try {
      const elsewhere = join(world.base, 'elsewhere')
      mkdirSync(join(elsewhere, 'drop'), {recursive: true})
      symlinkSync(elsewhere, join(world.home, 'Library', 'Caches', 'vm'))
      const pulled: string[] = []
      const error = await rejectionOf(() => execute(pullCommand(), {}, noProfile, guestPulling('guest bytes', pulled), {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(error.exitCode).toBe(EXIT.ioErr)
      expect(error.message).toContain(join(world.home, 'Library', 'Caches', 'vm'))
      expect(pulled).toEqual([])
      expect(readdirSync(join(elsewhere, 'drop'))).toEqual([])
    } finally {
      world.cleanup()
    }
  })

  test('first removes drop root entries older than 7 days by the given clock', async () => {
    const world = pullWorld()
    try {
      const now = new Date(Date.now() + 30 * DAY_MS)
      for (const [name, days] of [['pr-qa-1-mac', 8], ['pr-qa-2-mac-video', 6]] as const) {
        mkdirSync(join(world.drop, name), {recursive: true})
        const time = new Date(now.getTime() - days * DAY_MS)
        utimesSync(join(world.drop, name), time, time)
      }
      await captured('log', () => execute(pullCommand(), {}, noProfile, guestPulling('guest bytes'), {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, now: () => now}))
      expect(readdirSync(world.drop).sort()).toEqual(['pr-qa-2-mac-video', 'pr-qa-7-mac'])
    } finally {
      world.cleanup()
    }
  })

  test('exits 64 and never reads the guest when the guest file is named .git', async () => {
    const world = pullWorld()
    try {
      const error = await rejectionOf(() => execute(pullCommand('/tmp/x/.GIT'), {}, noProfile, noVmsPlatform, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(existsSync(world.drop)).toBe(false)
    } finally {
      world.cleanup()
    }
  })
})

describe('execute push', () => {
  const inboxIn = (world: PullWorld) => {
    const inbox = inboxDir('pr-qa-7-mac', world.pullDir)
    mkdirSync(inbox, {recursive: true})
    return inbox
  }

  test('copies a file from the inbox into the VM and prints only the guest path', async () => {
    const world = pullWorld()
    try {
      writeFileSync(join(inboxIn(world), 'shot.png'), 'inbox bytes')
      const pushed: string[] = []
      const push: IPlatform['guest']['push'] = (vm, file, guestDir) => {
        pushed.push(`${vm} ${file.name} ${readFileSync(file.fd, 'utf8')} ${String(guestDir)}`)
        return '/Users/admin/xfer/shot.png'
      }
      const platform: IPlatform = {...noVmsPlatform, guest: {...noVmsPlatform.guest, push}}
      const printed = await captured('log', () => execute({kind: 'push', id: MAC_7, name: 'shot.png'}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(pushed).toEqual(['pr-qa-7-mac shot.png inbox bytes undefined'])
      expect(printed).toEqual(['/Users/admin/xfer/shot.png'])
    } finally {
      world.cleanup()
    }
  })

  test('push --secret sends the bytes through pushSecret and deletes the inbox copy', async () => {
    const world = pullWorld()
    try {
      const inboxed = join(inboxIn(world), 'token.txt')
      writeFileSync(inboxed, 'tok-123')
      const sent: string[] = []
      const pushSecret: IPlatform['guest']['pushSecret'] = (vm, file) => (sent.push(`${vm} ${file.name} ${readFileSync(file.fd, 'utf8')}`), '/Users/admin/xfer/token.txt')
      const platform: IPlatform = {...noVmsPlatform, guest: {...noVmsPlatform.guest, pushSecret}}
      const printed = await captured('log', () => execute({kind: 'push', id: MAC_7, name: 'token.txt', secret: true}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(sent).toEqual(['pr-qa-7-mac token.txt tok-123'])
      expect(printed).toEqual(['/Users/admin/xfer/token.txt'])
      expect(existsSync(inboxed)).toBe(false)
    } finally {
      world.cleanup()
    }
  })

  test('push --secret warns with the path when the inbox copy cannot be deleted, and still prints the guest path', async () => {
    const world = pullWorld()
    const inbox = inboxIn(world)
    try {
      writeFileSync(join(inbox, 'token.txt'), 'tok-123')
      const platform: IPlatform = {...noVmsPlatform, guest: {...noVmsPlatform.guest, pushSecret: () => (chmodSync(inbox, 0o500), '/Users/admin/xfer/token.txt')}}
      const errors = await captured('error', () =>
        captured('log', () => execute({kind: 'push', id: MAC_7, name: 'token.txt', secret: true}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      )
      expect(errors.join('\n')).toContain(join(inbox, 'token.txt'))
    } finally {
      chmodSync(inbox, 0o700)
      world.cleanup()
    }
  })

  test('pushes the checked bytes when the inbox name becomes a symlink before the guest copy', async () => {
    const world = pullWorld()
    try {
      const name = join(inboxIn(world), 'shot.png')
      writeFileSync(name, 'inbox bytes')
      writeFileSync(join(world.base, 'secret'), 'secret')
      const sent: string[] = []
      const push: IPlatform['guest']['push'] = (_vm, file) => {
        unlinkSync(name)
        symlinkSync(join(world.base, 'secret'), name)
        sent.push(readFileSync(file.fd, 'utf8'))
        return '/Users/admin/xfer/shot.png'
      }
      const platform: IPlatform = {...noVmsPlatform, guest: {...noVmsPlatform.guest, push}}
      await captured('log', () => execute({kind: 'push', id: MAC_7, name: 'shot.png'}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(sent).toEqual(['inbox bytes'])
    } finally {
      world.cleanup()
    }
  })

  test('exits 64 and copies nothing when the inbox entry is a symlink', async () => {
    const world = pullWorld()
    try {
      writeFileSync(join(world.base, 'secret'), 'x')
      symlinkSync(join(world.base, 'secret'), join(inboxIn(world), 'shot.png'))
      const error = await rejectionOf(() => execute({kind: 'push', id: MAC_7, name: 'shot.png'}, {}, noProfile, noVmsPlatform, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(error.exitCode).toBe(EXIT.usage)
    } finally {
      world.cleanup()
    }
  })
})

describe('vm up interrupted by a real signal', () => {
  const HARNESS = join(import.meta.dir, 'test-support', 'interrupted-up.ts')

  type Run = {pid: number; ready: Promise<void>; ended: Promise<{signal: NodeJS.Signals | null; code: number | null; stderr: string}>; running: () => boolean}

  // The harness runs in its own process group, so a test can signal the group the way a terminal Ctrl-C does.
  function startHarness(dir: string, worktree: string, mode: 'agent-wait' | 'copy-child'): Run {
    const child = spawn(process.execPath, [HARNESS, dir, worktree, mode], {detached: true, stdio: ['ignore', 'pipe', 'pipe']})
    const output = {stdout: '', stderr: ''}
    const ended = new Promise<{signal: NodeJS.Signals | null; code: number | null; stderr: string}>(resolve => child.on('exit', (code, signal) => resolve({signal, code, stderr: output.stderr})))
    child.stderr.on('data', (chunk: Buffer) => void (output.stderr += chunk.toString()))
    const ready = new Promise<void>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        output.stdout += chunk.toString()
        if (output.stdout.split('\n').includes('ready')) resolve()
      })
      child.on('exit', code => reject(new Error(`the harness exited ${code} before it was ready: ${output.stderr}`)))
    })
    const {pid} = child
    if (pid === undefined) throw new Error('the harness did not start')
    return {pid, ready, ended, running: () => child.exitCode === null && child.signalCode === null}
  }

  // A failed test can leave the harness waiting, so the group is killed before the directory goes.
  async function withHarness(mode: 'agent-wait' | 'copy-child', body: (run: Run, dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'vm-interrupted-up-'))
    const worktree = join(dir, 'worktree')
    mkdirSync(worktree)
    const run = startHarness(dir, worktree, mode)
    try {
      await body(run, dir)
    } finally {
      if (run.running()) process.kill(-run.pid, 'SIGKILL')
      rmSync(dir, {recursive: true, force: true})
    }
  }

  const teardownLine = (signal: string) => `vm up stopped by ${signal}. Releasing the VM, the inbox, the pull directory, and the lease of pr-qa-12-mac. If vm is killed before this ends, run vm down 12 mac\n`

  const leftovers = (dir: string) => ({
    vms: readdirSync(join(dir, 'vms')),
    leases: readdirSync(join(dir, 'leases')),
    pull: readdirSync(join(dir, 'pull')),
    steps: ['checkout-copied', 'prepared', 'up-returned'].filter(file => existsSync(join(dir, file)))
  })

  test('a SIGTERM to the vm pid during the agent wait tears down at once, and the process ends by SIGTERM', async () => {
    await withHarness('agent-wait', async (run, dir) => {
      await run.ready
      expect(readdirSync(join(dir, 'vms'))).toEqual(['pr-qa-12-mac'])
      expect(existsSync(inboxDir('pr-qa-12-mac', join(dir, 'pull')))).toBe(true)
      process.kill(run.pid, 'SIGTERM')
      const ended = await run.ended
      expect({signal: ended.signal, stderr: ended.stderr}).toEqual({signal: 'SIGTERM', stderr: teardownLine('SIGTERM')})
      expect(leftovers(dir)).toEqual({vms: [], leases: [], pull: [], steps: []})
    })
  })

  test('a SIGINT to the process group during the checkout copy kills the copy child too, and the process still ends by SIGINT', async () => {
    await withHarness('copy-child', async (run, dir) => {
      await run.ready
      process.kill(-run.pid, 'SIGINT')
      const ended = await run.ended
      expect({signal: ended.signal, stderr: ended.stderr}).toEqual({signal: 'SIGINT', stderr: teardownLine('SIGINT')})
      expect(leftovers(dir)).toEqual({vms: [], leases: [], pull: [], steps: []})
    })
  })
})

describe('execute on a VM that the installed vm started under the bare name', () => {
  const platformSeeing = (vms: FakeVms, guest: Partial<IPlatform['guest']>, recorder: Partial<IPlatform['recorder']> = {}): IPlatform => ({
    ...untouchedPlatform,
    hypervisor: fakeHypervisor(vms),
    guest: {...untouchedPlatform.guest, ...guest},
    recorder: {...untouchedPlatform.recorder, ...recorder}
  })
  const seen = (): {names: string[]; push: (vm: string) => void} => {
    const names: string[] = []
    return {names, push: vm => void names.push(vm)}
  }
  const BARE_ONLY: FakeVms = new Map([['pr-qa-7', 'running']])
  const BOTH: FakeVms = new Map([
    ['pr-qa-7', 'running'],
    ['pr-qa-7-mac', 'running']
  ])

  test('exec reaches the bare VM, and the new VM when both exist', async () => {
    for (const [vms, expected] of [[BARE_ONLY, 'pr-qa-7'], [BOTH, 'pr-qa-7-mac']] as const) {
      const log = seen()
      const guest = {
        exec: async (vm: string) => {
          log.push(vm)
          return {code: 0, stdoutClosed: false}
        }
      }
      await execute({kind: 'exec', id: MAC_7, commandLine: 'ls', target: {platform: 'mac'}}, {}, noProfile, platformSeeing(vms, guest), {...HOST, guard: () => {}})
      expect(log.names).toEqual([expected])
    }
  })

  test('pull reaches the bare VM and names the file after it', async () => {
    const world = pullWorld()
    try {
      const log = seen()
      const pull: IPlatform['guest']['pull'] = (vm, _path, hostFd) => {
        log.push(vm)
        writeSync(hostFd, 'bytes')
        return COPY_COMPLETE
      }
      const printed = await captured('log', () => execute(pullCommand(), {}, noProfile, platformSeeing(BARE_ONLY, {pull}), {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(log.names).toEqual(['pr-qa-7'])
      expect(printed).toEqual([join(world.drop, 'pr-qa-7', 'shot.png')])
    } finally {
      world.cleanup()
    }
  })

  test('push reads the inbox of the bare VM and reaches it', async () => {
    const world = pullWorld()
    try {
      mkdirSync(inboxDir('pr-qa-7', world.pullDir), {recursive: true})
      writeFileSync(join(inboxDir('pr-qa-7', world.pullDir), 'shot.png'), 'bytes')
      const log = seen()
      const push: IPlatform['guest']['push'] = vm => {
        log.push(vm)
        return '/guest/shot.png'
      }
      await captured('log', () => execute({kind: 'push', id: MAC_7, name: 'shot.png'}, {}, noProfile, platformSeeing(BARE_ONLY, {push}), {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(log.names).toEqual(['pr-qa-7'])
    } finally {
      world.cleanup()
    }
  })

  test('record-start, record-mark, and browser reach the bare VM', async () => {
    const world = pullWorld()
    const log = seen()
    const recorder = {
      start: (vm: string) => (log.push(vm), 0),
      mark: (vm: string) => (log.push(vm), 0)
    }
    const guest = {browser: async (vm: string) => (log.push(vm), 0)}
    const platform = platformSeeing(BARE_ONLY, guest, recorder)
    try {
      await execute({kind: 'record-start', id: MAC_7, step: STEP_1, caption: 'c'}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell})
      await execute({kind: 'record-mark', id: MAC_7, mark: 'note', text: 't'}, {}, noProfile, platform, {...HOST, guard: () => {}})
      await execute({kind: 'browser', id: MAC_7}, {}, noProfile, platform, {...HOST, guard: () => {}})
      expect(log.names).toEqual(['pr-qa-7', 'pr-qa-7', 'pr-qa-7'])
    } finally {
      world.cleanup()
    }
  })

  test('a win id never asks the hypervisor for the bare VM', async () => {
    const log = seen()
    const guest = {browser: async (vm: string) => (log.push(vm), 0)}
    await execute({kind: 'browser', id: WIN_7}, {}, noProfile, {...platformSeeing(BARE_ONLY, guest), hypervisor: untouchedPlatform.hypervisor, name: 'win'}, {...HOST, guard: () => {}})
    expect(log.names).toEqual(['pr-qa-7-win'])
  })
})

describe('commands that name a VM check usage before they list VMs', () => {
  const failingList: IPlatform = {...untouchedPlatform, hypervisor: {...untouchedPlatform.hypervisor, listVms: () => { throw new VmError('tart list failed', EXIT.unavailable) }}}

  test('pull of a file named .git exits 64, not 69', async () => {
    const world = pullWorld()
    try {
      const error = await rejectionOf(() => execute(pullCommand('/tmp/.git'), {}, noProfile, failingList, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, upShell: upShell([]).shell}))
      expect(error.exitCode).toBe(EXIT.usage)
    } finally {
      world.cleanup()
    }
  })

  test('push of a bad name exits 64, not 69', async () => {
    const world = pullWorld()
    try {
      const error = await rejectionOf(() => execute({kind: 'push', id: MAC_7, name: '../x'}, {}, noProfile, failingList, {...HOST, guard: () => {}, pullDir: world.pullDir}))
      expect(error.exitCode).toBe(EXIT.usage)
    } finally {
      world.cleanup()
    }
  })
})

describe('record and session commands on a bare-name VM', () => {
  const bareThenStopped = (): {platformFor: (extra: Partial<IPlatform['recorder']>, guest?: Partial<IPlatform['guest']>) => IPlatform; lists: () => number} => {
    let calls = 0
    const hypervisor: IHypervisor = {
      ...fakeHypervisor(new Map()),
      listVms: () => {
        calls += 1
        return [{name: 'pr-qa-7', state: calls === 1 ? 'running' : 'stopped'}]
      }
    }
    return {
      lists: () => calls,
      platformFor: (extra, guest = {}) => ({...untouchedPlatform, hypervisor, recorder: {...untouchedPlatform.recorder, ...extra}, guest: {...untouchedPlatform.guest, ...guest}})
    }
  }

  test('record-stop resolves once, so the recorder and the kept sources name one VM', async () => {
    const world = bareThenStopped()
    const files = pullWorld()
    try {
      const stopped: string[] = []
      const platform = world.platformFor({stop: vm => (stopped.push(vm), {guestFiles: [], logCount: 0})})
      const error = await rejectionOf(() => execute({kind: 'record-stop', id: MAC_7}, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: files.pullDir, home: files.home}))
      expect(stopped).toEqual(['pr-qa-7'])
      expect(world.lists()).toBe(1)
      expect(error.exitCode).toBe(EXIT.dataErr)
      expect(existsSync(join(files.drop, 'pr-qa-7-video'))).toBe(true)
    } finally {
      files.cleanup()
    }
  })

  test('render looks in the video directory of the bare VM', async () => {
    const world = bareThenStopped()
    const files = pullWorld()
    try {
      mkdirSync(files.drop, {recursive: true})
      const error = await rejectionOf(() => execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, world.platformFor({}), {...HOST, guard: () => {}, pullDir: files.pullDir, home: files.home}))
      expect(error.message).toContain(join(files.drop, 'pr-qa-7-video'))
      expect(world.lists()).toBe(1)
    } finally {
      files.cleanup()
    }
  })

  for (const [label, command, recorder] of [
    ['record-pause', {kind: 'record-pause', id: MAC_7, reason: 'r'}, 'pause'],
    ['record-resume', {kind: 'record-resume', id: MAC_7}, 'resume']
  ] as const) {
    test(`${label} reaches the bare VM`, async () => {
      const world = bareThenStopped()
      const seenNames: string[] = []
      const platform = world.platformFor({[recorder]: async (vm: string) => (seenNames.push(vm), 0)})
      await execute(command, {}, noProfile, platform, {...HOST, guard: () => {}})
      expect(seenNames).toEqual(['pr-qa-7'])
    })
  }

  test('session-inject-electron reaches the bare VM', async () => {
    const world = bareThenStopped()
    const injected: string[] = []
    const loaded = spyOn(sessionStore, 'loadSession').mockReturnValue({kind: 'ok', record: {cookies: []}} as unknown as ReturnType<typeof sessionStore.loadSession>)
    const printed = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await execute({kind: 'session-inject-electron', id: MAC_7, port: 9222, url: undefined}, {}, noProfile, world.platformFor({}, {injectSession: vm => void injected.push(vm)}), {...HOST, guard: () => {}})
    } finally {
      loaded.mockRestore()
      printed.mockRestore()
    }
    expect(injected).toEqual(['pr-qa-7'])
  })
})

describe('record stop keeps the step that the guest recording names, only when it is a step name', () => {
  const recordingOf = (step: unknown) => JSON.stringify({step, caption: 'open', startedAt: 0})
  type StopWorld = {pullDir: string; base: string; home: string; drop: string; video: string; victim: string; discarded: string[][]; platform: (guestStep: unknown) => IPlatform; cleanup: () => void}

  function stopWorld(): StopWorld {
    const files = pullWorld()
    const victim = join(files.base, 'victim')
    mkdirSync(victim)
    writeFileSync(join(victim, 'keep.txt'), 'keep')
    const discarded: string[][] = []
    const platform = (guestStep: unknown): IPlatform => ({
      ...noVmsPlatform,
      recorder: {
        ...untouchedPlatform.recorder,
        start: () => 0,
        stop: (_vm, save) => {
          if (guestStep !== undefined) save('recording.json', fd => (writeSync(fd, recordingOf(guestStep)), COPY_COMPLETE))
          return {guestFiles: ['/Users/admin/Movies/step.mov'], logCount: 0}
        },
        discard: (_vm, guestFiles) => void discarded.push([...guestFiles])
      }
    })
    return {...files, video: join(files.drop, 'pr-qa-7-mac-video'), victim, discarded, platform}
  }

  const optionsOf = (world: StopWorld, now?: Date) => ({...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, ...(now === undefined ? {} : {now: () => now})})
  const start = (world: StopWorld, platform: IPlatform, now?: Date) => execute({kind: 'record-start', id: MAC_7, step: STEP_1, caption: 'open'}, {}, noProfile, platform, optionsOf(world, now))
  const stop = (world: StopWorld, platform: IPlatform) => rejectionOf(() => execute({kind: 'record-stop', id: MAC_7}, {}, noProfile, platform, optionsOf(world)))

  const GUEST_STEPS: [string, (world: StopWorld) => unknown][] = [
    ['a ../ step', () => '../../victim'],
    ['an absolute step', world => world.victim],
    ['a step of dots', () => '..'],
    ['a step that is too long', () => 'a'.repeat(33)],
    ['no step in recording.json', () => undefined]
  ]

  test('a guest step that is not a step name exits 65, keeps nothing, and deletes nothing', async () => {
    for (const [label, guestStep] of GUEST_STEPS) {
      const world = stopWorld()
      try {
        const platform = world.platform(guestStep(world))
        await start(world, platform)
        mkdirSync(join(world.video, 'step-1'))
        writeFileSync(join(world.video, 'step-1', 'earlier.txt'), 'earlier')
        const error = await quietly(() => stop(world, platform))
        expect({label, code: error.exitCode}).toEqual({label, code: EXIT.dataErr})
        expect(error.message).toContain('vm kept nothing')
        expect(readFileSync(join(world.victim, 'keep.txt'), 'utf8')).toBe('keep')
        expect(readdirSync(world.video).sort()).toEqual(['incoming', 'step-1'])
        expect(readFileSync(join(world.video, 'step-1', 'earlier.txt'), 'utf8')).toBe('earlier')
        expect(world.discarded).toEqual([])
      } finally {
        world.cleanup()
      }
    }
  })

  test('record stop keeps a valid guest step under its own name, even when record start passed another step', async () => {
    const world = stopWorld()
    try {
      const platform = world.platform('2')
      await start(world, platform)
      await quietly(() => captured('log', () => execute({kind: 'record-stop', id: MAC_7}, {}, noProfile, platform, optionsOf(world))))
      expect(readdirSync(world.video)).toEqual(['step-2'])
      expect(world.discarded).toEqual([['/Users/admin/Movies/step.mov']])
    } finally {
      world.cleanup()
    }
  })

  test('record start and record stop write only under <drop root>/<vm>-video, and record stop prints the kept drop path', async () => {
    const world = stopWorld()
    try {
      const platform = world.platform('1')
      await start(world, platform)
      const printed = await quietly(() => captured('log', () => execute({kind: 'record-stop', id: MAC_7}, {}, noProfile, platform, optionsOf(world))))
      expect(readdirSync(world.base).sort()).toEqual(['home', 'pr-review-qa', 'victim'])
      expect(readdirSync(world.pullDir)).toEqual([])
      expect(readdirSync(world.drop)).toEqual(['pr-qa-7-mac-video'])
      expect(readdirSync(world.video)).toEqual(['step-1'])
      expect(printed).toEqual([join(world.video, 'step-1')])
    } finally {
      world.cleanup()
    }
  })

  test('record start first removes drop root entries older than 7 days by the given clock', async () => {
    const world = stopWorld()
    try {
      const now = new Date(Date.now() + 30 * DAY_MS)
      for (const [name, days] of [['pr-qa-1-mac', 8], ['pr-qa-2-mac', 6]] as const) {
        mkdirSync(join(world.drop, name), {recursive: true})
        const time = new Date(now.getTime() - days * DAY_MS)
        utimesSync(join(world.drop, name), time, time)
      }
      await start(world, world.platform('1'), now)
      expect(readdirSync(world.drop).sort()).toEqual(['pr-qa-2-mac', 'pr-qa-7-mac-video'])
    } finally {
      world.cleanup()
    }
  })

  test('record start refuses with 74 a symlinked video directory before the guest starts', async () => {
    const world = stopWorld()
    try {
      mkdirSync(world.drop, {recursive: true})
      symlinkSync(world.victim, world.video)
      const starts: string[] = []
      const platform: IPlatform = {...world.platform('1'), recorder: {...world.platform('1').recorder, start: vm => (starts.push(vm), 0)}}
      const error = await rejectionOf(() => start(world, platform))
      expect(error.exitCode).toBe(EXIT.ioErr)
      expect(starts).toEqual([])
      expect(readdirSync(world.victim)).toEqual(['keep.txt'])
    } finally {
      world.cleanup()
    }
  })
})

const quietly = async <Result>(action: () => Promise<Result>): Promise<Result> => {
  const spy = spyOn(console, 'error').mockImplementation(() => {})
  try {
    return await action()
  } finally {
    spy.mockRestore()
  }
}

describe('the free disk seam', () => {
  test('execute requires the free disk seam, so no test reads the real statfs', () => {
    const options: ExecuteOptions = {...HOST}
    // @ts-expect-error ExecuteOptions without freeBytes must not compile
    const missing: ExecuteOptions = {}
    expect([options, missing]).toHaveLength(2)
  })
})

describe('the hard floor', () => {
  const FLOOR_COMMANDS: VmCommand[] = [
    {kind: 'exec', id: MAC_7, commandLine: 'ls', target: {platform: 'mac'}},
    {kind: 'push', id: MAC_7, name: 'shot.png'},
    {kind: 'record-start', id: MAC_7, step: STEP_1, caption: 'open'}
  ]

  for (const command of FLOOR_COMMANDS) {
    test(`${command.kind} exits 74 below the hard floor, names the free space, and does not act`, async () => {
      const world = pullWorld()
      try {
        const acted: string[] = []
        const platform: IPlatform = {
          ...noVmsPlatform,
          guest: {...untouchedPlatform.guest, exec: async vm => (acted.push(vm), {code: 0, stdoutClosed: false}), push: vm => (acted.push(vm), '/guest/shot.png')},
          recorder: {...untouchedPlatform.recorder, start: vm => (acted.push(vm), 0)}
        }
        const error = await rejectionOf(() => execute(command, {}, noProfile, platform, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, freeBytes: () => 2 ** 30}))
        expect(error.exitCode).toBe(EXIT.ioErr)
        expect(error.message).toContain('the host has 1.0 GB free')
        expect(acted).toEqual([])
        expect(readdirSync(world.pullDir)).toEqual([])
        expect(existsSync(world.drop)).toBe(false)
      } finally {
        world.cleanup()
      }
    })
  }

  test('exec runs at the floor', async () => {
    const acted: string[] = []
    const platform: IPlatform = {...noVmsPlatform, guest: {...untouchedPlatform.guest, exec: async vm => (acted.push(vm), {code: 0, stdoutClosed: false})}}
    await execute({kind: 'exec', id: MAC_7, commandLine: 'ls', target: {platform: 'mac'}}, {}, noProfile, platform, {...HOST, guard: () => {}, freeBytes: () => 3 * 2 ** 30})
    expect(acted).toEqual(['pr-qa-7-mac'])
  })
})

describe('vm render and record stop render with a runner', () => {
  const RENDERED: RunResult = {code: 0, stdout: '', stderr: ''}
  const rendering: IPlatform = {...noVmsPlatform, recorder: {...untouchedPlatform.recorder, segmentIndex: createMacRecorder().segmentIndex}}

  function keptStep(drop: string): string {
    const step = join(drop, 'pr-qa-7-mac-video', 'step-1')
    mkdirSync(step, {recursive: true})
    writeFileSync(join(step, 'recording.json'), JSON.stringify({step: '1'}))
    return step
  }

  test('render warns on its own WARNING: line when the fonts of the VM are gone, then renders with system fonts', async () => {
    const world = pullWorld()
    try {
      keptStep(world.drop)
      const renders: string[][] = []
      const errors = await captured('error', () =>
        execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: command => (renders.push(command), writesOutput('mp4')(command))})
      )
      expect(errors).toContain(`WARNING: the fonts of pr-qa-7-mac are gone (${fontsDir('pr-qa-7-mac', world.pullDir)}), so the render uses system fonts`)
      expect(renders).toHaveLength(1)
    } finally {
      world.cleanup()
    }
  })

  test('record stop keeps the sources, discards the guest files, renders nothing, and prints the step directory', async () => {
    const world = pullWorld()
    try {
      const discarded: string[][] = []
      const platform: IPlatform = {
        ...rendering,
        recorder: {
          ...rendering.recorder,
          start: () => 0,
          stop: (_vm, save) => {
            save('recording.json', fd => (writeSync(fd, JSON.stringify({step: '1'})), COPY_COMPLETE))
            save('segment-1.mov', fd => (writeSync(fd, 'movie'), COPY_COMPLETE))
            return {guestFiles: ['/guest/step-1.mov'], logCount: 0}
          },
          discard: (_vm, guestFiles) => void discarded.push([...guestFiles])
        }
      }
      const renders: string[][] = []
      const options = {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: (command: string[]) => (renders.push(command), writesOutput('mp4')(command))}
      await execute({kind: 'record-start', id: MAC_7, step: STEP_1, caption: 'open'}, {}, noProfile, platform, options)
      const errors: string[] = []
      const printed = await captured('log', async () => errors.push(...(await captured('error', () => execute({kind: 'record-stop', id: MAC_7}, {}, noProfile, platform, options)))))
      const video = join(world.drop, 'pr-qa-7-mac-video')
      expect(readdirSync(video)).toEqual(['step-1'])
      expect(readdirSync(join(video, 'step-1')).sort()).toEqual(['recording.json', 'segment-1.mov'])
      expect(discarded).toEqual([['/guest/step-1.mov']])
      expect(renders).toEqual([])
      expect(existsSync(join(world.pullDir, 'pr-qa-7-mac-step-1.mp4'))).toBe(false)
      expect(printed).toEqual([join(video, 'step-1')])
      expect(errors).toContain('next: vm render 7 mac 1')
    } finally {
      world.cleanup()
    }
  })

  const writesOutput = (bytes: string) => (command: string[]): RunResult => {
    writeFileSync(command[5] ?? '', bytes)
    return RENDERED
  }

  test('render replaces a symlink at the MP4 name and leaves the file it pointed to unchanged', async () => {
    const world = pullWorld()
    try {
      keptStep(world.drop)
      const victim = join(world.base, 'victim.txt')
      writeFileSync(victim, 'keep')
      const output = join(world.pullDir, 'pr-qa-7-mac-step-1.mp4')
      symlinkSync(victim, output)
      const printed = await captured('log', () =>
        quietly(() => execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: writesOutput('mp4')}))
      )
      expect(readFileSync(victim, 'utf8')).toBe('keep')
      expect(lstatSync(output).isFile()).toBe(true)
      expect(readFileSync(output, 'utf8')).toBe('mp4')
      expect(printed).toEqual([output])
    } finally {
      world.cleanup()
    }
  })

  test('render works in a directory under the pull directory, deletes it after the render, and writes nothing in the video directory', async () => {
    const world = pullWorld()
    try {
      keptStep(world.drop)
      const outputs: string[] = []
      await quietly(() =>
        execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {
          ...HOST,
          guard: () => {},
          pullDir: world.pullDir,
          home: world.home,
          runner: command => (outputs.push(command[5] ?? ''), writesOutput('mp4')(command))
        })
      )
      const video = join(world.drop, 'pr-qa-7-mac-video')
      expect(outputs).toHaveLength(1)
      expect(outputs.every(path => path.startsWith(`${world.pullDir}/pr-qa-7-mac-render-`))).toBe(true)
      expect(readdirSync(video)).toEqual(['step-1'])
      expect(readdirSync(join(video, 'step-1'))).toEqual(['recording.json'])
      expect(readdirSync(world.pullDir)).toEqual(['pr-qa-7-mac-step-1.mp4'])
      expect(readdirSync(world.base).sort()).toEqual(['home', 'pr-review-qa'])
    } finally {
      world.cleanup()
    }
  })

  test('a failed render deletes its work directory', async () => {
    const world = pullWorld()
    try {
      keptStep(world.drop)
      await quietly(() => rejectionOf(() => execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: () => ({code: 1, stdout: '', stderr: ''})})))
      expect(readdirSync(join(world.drop, 'pr-qa-7-mac-video'))).toEqual(['step-1'])
      expect(readdirSync(world.pullDir)).toEqual([])
    } finally {
      world.cleanup()
    }
  })

  test('a failed render exits 70, prints no MP4 path, and leaves the kept sources', async () => {
    const world = pullWorld()
    try {
      const step = keptStep(world.drop)
      const failing = (): RunResult => ({code: 1, stdout: '', stderr: ''})
      const stdout = spyOn(console, 'log').mockImplementation(() => {})
      try {
        const error = await quietly(() => rejectionOf(() => execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: failing})))
        expect(error.exitCode).toBe(EXIT.software)
        expect(error.message).toContain('vm render 7 mac 1')
        expect(stdout).not.toHaveBeenCalled()
      } finally {
        stdout.mockRestore()
      }
      expect(existsSync(join(step, 'recording.json'))).toBe(true)
      expect(existsSync(join(world.pullDir, 'pr-qa-7-mac-step-1.mp4'))).toBe(false)
    } finally {
      world.cleanup()
    }
  })

  test('render refuses a symlinked video directory and renders nothing', async () => {
    const world = pullWorld()
    try {
      const outside = join(world.base, 'outside-video')
      mkdirSync(join(outside, 'step-1'), {recursive: true})
      writeFileSync(join(outside, 'step-1', 'recording.json'), JSON.stringify({step: '1'}))
      mkdirSync(world.drop, {recursive: true})
      symlinkSync(outside, join(world.drop, 'pr-qa-7-mac-video'))
      const renders: string[][] = []
      const error = await rejectionOf(() =>
        execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: command => (renders.push(command), RENDERED)})
      )
      expect(error.exitCode).toBe(EXIT.usage)
      expect(renders).toEqual([])
    } finally {
      world.cleanup()
    }
  })

  test('render prints no font warning while the fonts exist', async () => {
    const world = pullWorld()
    try {
      keptStep(world.drop)
      mkdirSync(fontsDir('pr-qa-7-mac', world.pullDir), {recursive: true})
      const errors = await captured('error', () =>
        execute({kind: 'render', id: MAC_7, step: STEP_1}, {}, noProfile, rendering, {...HOST, guard: () => {}, pullDir: world.pullDir, home: world.home, runner: writesOutput('mp4')})
      )
      expect(errors.filter(line => line.includes('fonts'))).toEqual([])
    } finally {
      world.cleanup()
    }
  })
})
