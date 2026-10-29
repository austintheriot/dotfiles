import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {vmErrorFrom} from '../../test-support/vm-error'
import {memoryBundleStore, type IBundleStore, type MemoryBundleStore} from './bundles'
import {DESKTOP_USER_QUERY} from './desktop-user'
import {fakePrlctl, fakeVm, memoryGuest, type FakeBundle, type FakeVm, type GuestProgram, type IFakeDisk} from './fake-prlctl'
import {AGENT_WAIT_MS, winHypervisor, type IGuestProbe} from './hypervisor'
import {pvsElement} from './pvs'

const BASE = 'pr-qa-base-win-1'
const CLONE = 'pr-qa-7-win'
const CLONE_DIR = '/vms'
const BASE_HOME = join(CLONE_DIR, `${BASE}.pvm`)
const CLONE_HOME = join(CLONE_DIR, `${CLONE}.pvm`)
const shareDir = (vm: string) => join('/xfer', vm)
const FIXTURE = readFileSync(join(import.meta.dir, 'fixtures', 'config-suspended.pvs'), 'utf8')
const BASE_MAC = pvsElement(FIXTURE, 'MAC')
const BASE_SMBIOS = pvsElement(FIXTURE, 'SourceVmUuid').replace(/[{}]/g, '').toLowerCase()

// Parallels reads the name, description, MAC, and SMBIOS UUID from config.pvs at register, and a .sav file marks a suspended bundle.
function diskOver(store: MemoryBundleStore, regenerateMac: boolean, switches: Readonly<Record<string, boolean>>): IFakeDisk {
  const template = {...fakeVm({name: 'template'}).sharing, switches}
  return {
    read: (home): FakeBundle | undefined => {
      const files = store.files(home)
      const config = files?.['config.pvs']
      if (files === undefined || config === undefined) return undefined
      const suspended = Object.keys(files).some(name => name.endsWith('.sav'))
      const mac = regenerateMac ? '001C42FFFFFF' : pvsElement(config, 'MAC')
      const smbiosUuid = pvsElement(config, 'SourceVmUuid').replace(/[{}]/g, '').toLowerCase()
      return {name: pvsElement(config, 'VmName'), description: pvsElement(config, 'VmDescription'), state: suspended ? 'suspended' : 'stopped', home, os: 'windows', sharing: {...template, macAddress: mac, smbiosUuid}}
    },
    remove: home => store.remove(home)
  }
}

type ProbeScript = {readyAfterMs: number; offsetMs: number; offsetAfterStepMs: number; throwsBeforeMs?: number}
const SETTLING_CLOCK: ProbeScript = {readyAfterMs: 7_000, offsetMs: 5_000, offsetAfterStepMs: 300}

type WorldOptions = {
  probe?: ProbeScript
  regenerateMac?: boolean
  registerFault?: 'after-registering'
  wrapStore?: (store: IBundleStore, world: {resumeBase(): void}) => IBundleStore
  bundleSwitches?: Readonly<Record<string, boolean>>
  registered?: readonly FakeVm[]
  signInAfterMs?: number
  userQueryFails?: boolean
  cpuNote?: string
}

const FOREIGN = 'Windows 11'

function setup(options: WorldOptions = {}) {
  const store = memoryBundleStore()
  store.seed(BASE_HOME, {'config.pvs': FIXTURE, [`${BASE}.sav`]: ''})
  store.seed(shareDir(CLONE), {'in.txt': 'x'})
  const template = fakeVm({name: BASE})
  const base = fakeVm({name: BASE, state: 'suspended', home: BASE_HOME, sharing: {...template.sharing, macAddress: BASE_MAC, smbiosUuid: BASE_SMBIOS}})
  const foreign = fakeVm({name: FOREIGN, state: 'running', home: '/owner/Windows 11.pvm'})
  const time = {nowMs: 0}
  const powershell: GuestProgram = call => {
    if (!call.argv.includes(DESKTOP_USER_QUERY)) return {code: 1, stderr: 'not the desktop user query'}
    if (options.userQueryFails === true) return {code: 255, stderr: 'Failed to execute the command: PrlJob_GetRetCode: Invalid argument'}
    return {code: 0, stdout: new TextEncoder().encode(time.nowMs >= (options.signInAfterMs ?? 0) ? 'PC\\qa\r\n' : '\r\n')}
  }
  const prlctl = fakePrlctl([base, foreign, ...(options.registered ?? [])], {
    disk: diskOver(store, options.regenerateMac ?? false, options.bundleSwitches ?? {}),
    guest: memoryGuest({programs: {'powershell.exe': powershell}}),
    ...(options.registerFault === undefined ? {} : {registerFault: options.registerFault})
  })
  const script = options.probe ?? SETTLING_CLOCK
  const guestClock = {offsetMs: script.offsetMs}
  const execFlake = () => {
    if (time.nowMs < (script.throwsBeforeMs ?? 0)) throw new VmError('prlctl exec failed: PrlJob_GetRetCode: Invalid argument', EXIT.unavailable)
  }
  const probe: IGuestProbe = {
    agentReady: () => {
      execFlake()
      return time.nowMs >= script.readyAfterMs
    },
    clockOffsetMs: () => {
      execFlake()
      return guestClock.offsetMs
    },
    stepClock: () => void (guestClock.offsetMs = script.offsetAfterStepMs)
  }
  const bundles = options.wrapStore?.(store, {resumeBase: () => prlctl.resume(base.uuid, false)}) ?? store
  const keptWithShare: string[] = []
  const hypervisor = winHypervisor({
    prlctl,
    bundles,
    cloneDir: CLONE_DIR,
    shareDir,
    keepLogs: vm => void keptWithShare.push(`${vm} share=${store.directories().includes(shareDir(vm))}`),
    probe: () => probe,
    clock: () => time.nowMs,
    sleep: async ms => void (time.nowMs += ms),
    cpuNote: () => options.cpuNote
  })
  const clones = () => prlctl.vms().filter(vm => vm.name === CLONE)
  const cloneState = () => hypervisor.listVms().find(vm => vm.name === CLONE)?.state
  const foreignState = () => prlctl.vms().find(vm => vm.name === FOREIGN)?.state
  return {store, prlctl, hypervisor, guestClock, clones, cloneState, foreignState, time, keptWithShare}
}

describe('clone', () => {
  test('clone leaves one registered clone with the base MAC and source description and no partial', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    const [clone, ...others] = world.clones()
    expect(others).toEqual([])
    expect(clone?.home).toBe(CLONE_HOME)
    expect(clone?.description).toBe(`vm-source=${BASE}`)
    expect(clone?.sharing.macAddress).toBe(BASE_MAC)
    expect(clone?.sharing.smbiosUuid).toBe(BASE_SMBIOS)
    expect(world.store.partials(CLONE_DIR)).toEqual([])
    expect(world.prlctl.vms().find(vm => vm.name === BASE)?.state).toBe('suspended')
  })

  test('the clone config carries the clone name and source, and the base config is unchanged', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    const config = world.store.readConfig(CLONE_HOME)
    expect([pvsElement(config, 'VmName'), pvsElement(config, 'VmDescription')]).toEqual([CLONE, `vm-source=${BASE}`])
    expect(world.store.readConfig(BASE_HOME)).toBe(FIXTURE)
  })

  test('the clone config starts headless (WindowMode 5, measured in 20b) whatever view the base was saved with', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    expect(pvsElement(world.store.readConfig(CLONE_HOME), 'WindowMode')).toBe('5')
  })

  test('a base that changes state during the copy leaves no clone and no partial', () => {
    const world = setup({
      wrapStore: (store, control) => ({
        ...store,
        copyOnWrite: (from, to) => {
          store.copyOnWrite(from, to)
          control.resumeBase()
        }
      })
    })
    const error = vmErrorFrom(() => world.hypervisor.clone(BASE, CLONE))
    expect(error.exitCode).toBe(EXIT.tempFail)
    expect(world.clones()).toEqual([])
    expect(world.store.partials(CLONE_DIR)).toEqual([])
    expect(world.store.directories()).not.toContain(CLONE_HOME)
  })

  test('an unregistered bundle that a killed vm up left at the clone path is replaced by the new clone', () => {
    const world = setup()
    world.store.seed(CLONE_HOME, {'config.pvs': '<left-by-a-killed-vm-up/>'})
    world.hypervisor.clone(BASE, CLONE)
    expect(world.clones().map(vm => vm.home)).toEqual([CLONE_HOME])
    expect(pvsElement(world.store.readConfig(CLONE_HOME), 'VmName')).toBe(CLONE)
    expect(world.store.partials(CLONE_DIR)).toEqual([])
  })

  test('a bundle at the clone path that Parallels lists under another name fails with EXIT.inUse and stays', () => {
    const world = setup({registered: [fakeVm({name: 'renamed by hand', home: CLONE_HOME})]})
    world.store.seed(CLONE_HOME, {'config.pvs': '<existing/>'})
    expect(vmErrorFrom(() => world.hypervisor.clone(BASE, CLONE)).exitCode).toBe(EXIT.inUse)
    expect(world.store.readConfig(CLONE_HOME)).toBe('<existing/>')
    expect(world.store.partials(CLONE_DIR)).toEqual([])
    expect(world.clones()).toEqual([])
  })

  test('a clone whose MAC differs from the base leaves no clone, no bundle, and no partial', () => {
    const world = setup({regenerateMac: true})
    expect(vmErrorFrom(() => world.hypervisor.clone(BASE, CLONE)).exitCode).toBe(EXIT.unavailable)
    expect(world.clones()).toEqual([])
    expect(world.store.directories()).not.toContain(CLONE_HOME)
    expect(world.store.partials(CLONE_DIR)).toEqual([])
  })

  test('a register that fails after registering leaves no registered clone and no bundle', () => {
    const world = setup({registerFault: 'after-registering'})
    const error = vmErrorFrom(() => world.hypervisor.clone(BASE, CLONE))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.cause).toBeInstanceOf(VmError)
    expect(world.clones()).toEqual([])
    expect(world.store.directories()).not.toContain(CLONE_HOME)
    expect(world.store.partials(CLONE_DIR)).toEqual([])
  })

  test('a missing base fails with EXIT.unavailable and copies nothing', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.clone('pr-qa-base-win-2', CLONE)).exitCode).toBe(EXIT.unavailable)
    expect(world.store.directories().sort()).toEqual([BASE_HOME, shareDir(CLONE)].sort())
  })

  test('a running base fails with EXIT.unavailable and copies nothing', () => {
    const world = setup()
    const base = world.prlctl.list().find(vm => vm.name === BASE)
    expect(base).toBeDefined()
    world.prlctl.resume(base?.uuid ?? '', false)
    expect(vmErrorFrom(() => world.hypervisor.clone(BASE, CLONE)).exitCode).toBe(EXIT.unavailable)
    expect(world.store.partials(CLONE_DIR)).toEqual([])
    expect(world.clones()).toEqual([])
  })
})

describe('listVms', () => {
  test('listVms reports a suspended clone', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    expect(world.hypervisor.listVms()).toContainEqual({name: CLONE, state: 'suspended'})
  })
})

describe('launch and stop', () => {
  test('launch resumes a suspended clone', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(world.cloneState()).toBe('running')
  })

  test('launch resumes a suspended clone in a window when the option asks for one, and headless otherwise', () => {
    const windowed = setup()
    windowed.hypervisor.clone(BASE, CLONE)
    windowed.hypervisor.launch(CLONE, {window: true, network: 'isolated', mic: 'none'})
    expect(windowed.clones().map(vm => [vm.state, vm.window])).toEqual([['running', true]])
    const headless = setup()
    headless.hypervisor.clone(BASE, CLONE)
    headless.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(headless.clones().map(vm => [vm.state, vm.window])).toEqual([['running', false]])
  })

  test('launch starts a stopped clone in the window the option names', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.stop(CLONE)
    world.hypervisor.launch(CLONE, {window: true, network: 'isolated', mic: 'none'})
    expect(world.clones().map(vm => [vm.state, vm.window])).toEqual([['running', true]])
  })

  test('stop leaves the clone registered and stopped', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(world.hypervisor.stop(CLONE)).toEqual({ok: true})
    expect(world.cloneState()).toBe('stopped')
  })

  test('stop of a suspended clone leaves it registered and stopped', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    expect(world.hypervisor.stop(CLONE)).toEqual({ok: true})
    expect(world.cloneState()).toBe('stopped')
  })

  test('stop then launch gives a running clone', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    world.hypervisor.stop(CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(world.cloneState()).toBe('running')
  })

  test('stop of a missing VM reports the VM as missing', () => {
    const world = setup()
    expect(world.hypervisor.stop(CLONE)).toEqual({ok: false, detail: `${CLONE} is not registered with Parallels`})
  })

  test('launch of a missing VM fails with EXIT.unavailable', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})).exitCode).toBe(EXIT.unavailable)
  })
})

describe('the pre-resume check', () => {
  test('an isolation refusal exits 78 and leaves the copy not running', () => {
    const world = setup({bundleSwitches: {'Miscellaneous Sharing/Shared clipboard mode': true}})
    world.hypervisor.clone(BASE, CLONE)
    const error = vmErrorFrom(() => world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'}))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('Miscellaneous Sharing/Shared clipboard mode')
    expect(world.cloneState()).toBe('suspended')
  })

  test('an isolation refusal on a stopped copy exits 78 and leaves it stopped', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.stop(CLONE)
    const [clone] = world.clones()
    world.prlctl.set(clone?.uuid ?? '', {kind: 'share-add', name: 'Home', path: '/Users/qauser'})
    const error = vmErrorFrom(() => world.hypervisor.launch(CLONE, {window: true, network: 'isolated', mic: 'none'}))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('host share Home')
    expect(world.cloneState()).toBe('stopped')
  })

  test('the transfer share alone passes the check and the copy runs', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.stop(CLONE)
    const [clone] = world.clones()
    world.prlctl.set(clone?.uuid ?? '', {kind: 'share-add', name: 'vm-xfer', path: shareDir(CLONE)})
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(world.cloneState()).toBe('running')
  })
})

describe('the microphone at launch', () => {
  const HOST_MIC_ON = [
    {kind: 'net0', connected: true, type: 'shared'},
    {kind: 'sound0', connected: true},
    {kind: 'sound0/input', connected: true}
  ]
  const stoppedCloneWithHostMic = () => fakeVm({name: CLONE, state: 'stopped', home: CLONE_HOME, sharing: {...fakeVm({name: CLONE}).sharing, devices: HOST_MIC_ON}})
  const hostInput = (world: ReturnType<typeof setup>) => world.clones()[0]?.sharing.devices.find(device => device.kind === 'sound0/input')?.connected

  test('a stopped clone with the host microphone on starts when the lease keeps --mic host', () => {
    const world = setup({registered: [stoppedCloneWithHostMic()]})
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'host'})
    expect(world.cloneState()).toBe('running')
    expect(hostInput(world)).toBe(true)
  })

  test('a stopped clone with the host microphone on starts with --mic none after vm disconnects the microphone', () => {
    const world = setup({registered: [stoppedCloneWithHostMic()]})
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    expect(world.cloneState()).toBe('running')
    expect(hostInput(world)).toBe(false)
  })
})

describe('a VM that vm does not manage', () => {
  test('launch refuses a foreign VM with EXIT.usage and leaves its state', () => {
    const world = setup()
    world.prlctl.suspend(world.prlctl.list().find(vm => vm.name === FOREIGN)?.uuid ?? '')
    expect(vmErrorFrom(() => world.hypervisor.launch(FOREIGN, {window: false, network: 'isolated', mic: 'none'})).exitCode).toBe(EXIT.usage)
    expect(world.foreignState()).toBe('suspended')
  })

  test('stop refuses a foreign VM with EXIT.usage and leaves its state', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.stop(FOREIGN)).exitCode).toBe(EXIT.usage)
    expect(world.foreignState()).toBe('running')
  })

  test('waitForAgent refuses a foreign VM with EXIT.usage and leaves its state', async () => {
    const world = setup()
    const error = await world.hypervisor.waitForAgent(FOREIGN).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError && error.exitCode).toBe(EXIT.usage)
    expect(world.foreignState()).toBe('running')
  })

  test('destroy refuses a foreign VM with EXIT.usage and leaves its state', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.destroy(FOREIGN)).exitCode).toBe(EXIT.usage)
    expect(world.foreignState()).toBe('running')
  })

  test('clone refuses a foreign base with EXIT.usage and leaves its state', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.clone(FOREIGN, CLONE)).exitCode).toBe(EXIT.usage)
    expect(world.foreignState()).toBe('running')
  })
})

describe('destroy', () => {
  test('destroy of a running clone leaves no registered VM, no bundle, and no share folder', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    world.hypervisor.destroy(CLONE)
    expect(world.clones()).toEqual([])
    expect(world.store.directories()).toEqual([BASE_HOME])
  })

  test('destroy keeps the logs while the share folder still exists, then removes the folder', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.destroy(CLONE)
    expect(world.keptWithShare).toEqual([`${CLONE} share=true`])
    expect(world.store.directories()).toEqual([BASE_HOME])
  })

  test('destroy of a suspended clone leaves no registered VM and no bundle', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.destroy(CLONE)
    expect(world.clones()).toEqual([])
    expect(world.store.directories()).toEqual([BASE_HOME])
  })

  test('destroy of an unregistered clone removes its leftover bundle and share folder', () => {
    const world = setup()
    world.store.seed(CLONE_HOME, {'config.pvs': '<left over/>'})
    world.hypervisor.destroy(CLONE)
    expect(world.store.directories()).toEqual([BASE_HOME])
  })

  test('destroy refuses a base and leaves it registered with its bundle', () => {
    const world = setup()
    expect(vmErrorFrom(() => world.hypervisor.destroy(BASE)).exitCode).toBe(EXIT.usage)
    expect(world.prlctl.vms().map(vm => [vm.name, vm.state])).toEqual([
      [BASE, 'suspended'],
      [FOREIGN, 'running']
    ])
    expect(world.store.directories()).toContain(BASE_HOME)
  })
})

describe('waitForAgent', () => {
  test('waitForAgent returns once the clock offset is within 1000 ms', async () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    await world.hypervisor.waitForAgent(CLONE)
    expect(world.guestClock.offsetMs).toBeLessThanOrEqual(1_000)
    expect(world.time.nowMs).toBeGreaterThanOrEqual(SETTLING_CLOCK.readyAfterMs)
  })

  test('waitForAgent retries a probe that throws for the first 7 s after resume, then returns', async () => {
    const world = setup({probe: {readyAfterMs: 0, offsetMs: 5_000, offsetAfterStepMs: 300, throwsBeforeMs: 7_000}})
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    await world.hypervisor.waitForAgent(CLONE)
    expect(world.guestClock.offsetMs).toBeLessThanOrEqual(1_000)
    expect(world.time.nowMs).toBeGreaterThanOrEqual(7_000)
  })

  test('waitForAgent fails with EXIT.unavailable and keeps the last probe error when the probe throws past the agent bound', async () => {
    const world = setup({probe: {readyAfterMs: 0, offsetMs: 0, offsetAfterStepMs: 0, throwsBeforeMs: Number.POSITIVE_INFINITY}})
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    const error = await world.hypervisor.waitForAgent(CLONE).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError && error.exitCode).toBe(EXIT.unavailable)
    expect(error instanceof VmError && error.cause instanceof VmError && error.cause.message).toBe('prlctl exec failed: PrlJob_GetRetCode: Invalid argument')
    expect(world.time.nowMs).toBeGreaterThanOrEqual(AGENT_WAIT_MS)
  })

  test('waitForAgent fails with EXIT.unavailable when the offset stays over 1000 ms', async () => {
    const world = setup({probe: {readyAfterMs: 0, offsetMs: -5_000, offsetAfterStepMs: -5_000}})
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    const error = await world.hypervisor.waitForAgent(CLONE).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error).toBeInstanceOf(VmError)
    expect(error instanceof VmError && [error.exitCode, error.message]).toEqual([EXIT.unavailable, `${CLONE}: guest clock is 5000 ms off the host after resume`])
    expect(world.time.nowMs).toBeGreaterThanOrEqual(60_000)
  })

  test('waitForAgent fails with EXIT.unavailable when the agent never answers', async () => {
    const world = setup({probe: {readyAfterMs: Number.POSITIVE_INFINITY, offsetMs: 0, offsetAfterStepMs: 0}})
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    const error = await world.hypervisor.waitForAgent(CLONE).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError && error.exitCode).toBe(EXIT.unavailable)
  })

  test('an agent timeout on a saturated host names the CPU saturation', async () => {
    const world = setup({probe: {readyAfterMs: Number.POSITIVE_INFINITY, offsetMs: 0, offsetAfterStepMs: 0}, cpuNote: 'The Mac CPU is saturated.'})
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    const error = await world.hypervisor.waitForAgent(CLONE).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError && error.message).toBe(`${CLONE}: the guest agent did not answer within ${AGENT_WAIT_MS / 1000} s after the launch. The Mac CPU is saturated.`)
  })
})

describe('waitForAgent after a cold start', () => {
  const coldClone = (options: Parameters<typeof setup>[0] = {}) => {
    const world = setup(options)
    world.hypervisor.clone(BASE, CLONE)
    world.hypervisor.stop(CLONE)
    world.hypervisor.launch(CLONE, {window: false, network: 'isolated', mic: 'none'})
    return world
  }

  test('waits for an agent that answers only after 60 s, as a cold boot can', async () => {
    const world = coldClone({probe: {readyAfterMs: 120_000, offsetMs: 0, offsetAfterStepMs: 0}})
    await world.hypervisor.waitForAgent(CLONE)
    expect(world.time.nowMs).toBeGreaterThanOrEqual(120_000)
  })

  test('waits for the automatic sign-in before it returns, so prepare runs as the desktop user', async () => {
    const world = coldClone({signInAfterMs: 30_000})
    await world.hypervisor.waitForAgent(CLONE)
    expect(world.time.nowMs).toBeGreaterThanOrEqual(30_000)
  })

  test('a failed prlctl exec during the sign-in wait ends the wait at once with exit 69 and its own error', async () => {
    const world = coldClone({userQueryFails: true})
    const error = await world.hypervisor.waitForAgent(CLONE).then(
      () => undefined,
      (failure: unknown) => failure
    )
    expect(error instanceof VmError && error.exitCode).toBe(EXIT.unavailable)
    expect(error instanceof VmError && error.message).toContain('PrlJob_GetRetCode: Invalid argument')
    expect(world.time.nowMs).toBeLessThan(60_000)
  })
})

describe('rename', () => {
  test('rename fails with EXIT.usage and leaves the clone', () => {
    const world = setup()
    world.hypervisor.clone(BASE, CLONE)
    expect(vmErrorFrom(() => world.hypervisor.rename(CLONE, 'pr-qa-8-win')).exitCode).toBe(EXIT.usage)
    expect(world.cloneState()).toBe('suspended')
  })
})
