import {describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {AdmissionLock} from '../../admission-lock'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {readBaseImageState} from '../../image/host-state'
import {createMemorySlots} from '../../test-support/memory-leases'
import {createFakeSignals, SignalExit} from '../../test-support/signal-host'
import type {ImageProfile, ImageRequest} from '../types'
import {memoryBundleStore, type MemoryBundleStore} from './bundles'
import type {Pin, ProvisionPins} from './constants'
import type {RunOutput} from './exec'
import {fakePrlctl, fakeVm, memoryGuest, type FakeBundle, type GuestProgram, type IFakeDisk} from './fake-prlctl'
import {DESKTOP_USER_DEADLINE_MS, DESKTOP_USER_QUERY} from './desktop-user'
import {DISPLAY_INPUTS} from './display'
import {winImage, SNAPSHOT_SCRIPT, type WinImageDeps} from './image'
import {PROMPTS_INPUTS} from './prompts'
import {LOGON_READ_SCRIPT} from './logon'
import {PWSH_EXIT_FILE, provisionInputs} from './provision'
import type {PrlSharing} from './prlctl'
import {pvsElement} from './pvs'
import {XFER_SHARE_NAME, type Share} from './share'
import type {IStepGuest, StepRun} from './step-guest'

const BASE = 'pr-qa-base-win-1'
const CLONE_DIR = '/vms'
const BASE_HOME = join(CLONE_DIR, `${BASE}.pvm`)
const FIXTURE = readFileSync(join(import.meta.dir, 'fixtures', 'config-suspended.pvs'), 'utf8').replace(/<VmName>[^<]*<\/VmName>/, `<VmName>${BASE}</VmName>`)
const DESKTOP_USER = 'austin'
const IDLE_SNAPSHOT = JSON.stringify({tasks: [], processes: ['C:\\Windows\\explorer.exe'], shares: [`\\\\Mac\\${XFER_SHARE_NAME}\\${BASE}`]})

const encoder = new TextEncoder()
const output = (code: number, stdout = '', stderr = ''): RunOutput => ({code, stdout: encoder.encode(stdout), stderr: encoder.encode(stderr)})
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const pin = (name: string, bytes: string): Pin => ({version: `${name}-1`, url: `https://example.com/${name}`, file: `${name}.bin`, sha256: sha256(bytes)})
const TOOLS_STAMP = 'tools-stamp-1'
const PINS: ProvisionPins = {pwsh: pin('pwsh', 'pwsh'), git: pin('git', 'git'), node: pin('node', 'node'), chrome: pin('chrome', 'chrome'), ffmpeg: pin('ffmpeg', 'ffmpeg')}

const CLIPBOARD = 'Miscellaneous Sharing/Shared clipboard mode'
const PROFILE: ImageProfile = {mediaOrigins: [], provisionFiles: [], warm: undefined, worktreePaths: [], signin: {tabs: [], steps: []}, keepCookies: []}
const REQUEST: ImageRequest = {checkout: undefined, profile: PROFILE}

// Parallels reads the name and the suspended state from the bundle at register, as in hypervisor.test.ts.
function diskOver(store: MemoryBundleStore, sharing: PrlSharing): IFakeDisk {
  return {
    read: (home): FakeBundle | undefined => {
      const files = store.files(home)
      const config = files?.['config.pvs']
      if (files === undefined || config === undefined) return undefined
      const suspended = Object.keys(files).some(name => name.endsWith('.sav'))
      return {name: pvsElement(config, 'VmName'), description: '', state: suspended ? 'suspended' : 'stopped', home, os: 'windows', sharing}
    },
    remove: home => store.remove(home)
  }
}

type GuestState = {registry: Map<string, string>; accounts: Map<string, string>; scripts: StepRun[]; snapshot: string}
type ScriptHandler = (run: StepRun, state: GuestState) => RunOutput | undefined

type WorldOptions = {
  handlers?: readonly ScriptHandler[]
  terminal?: boolean
  withShare?: boolean
  downloads?: Readonly<Record<string, string>>
  loopbackDriver?: Pin
  slotHeld?: boolean
  programs?: Readonly<Record<string, GuestProgram>>
  switches?: Readonly<Record<string, boolean>>
  stickySwitches?: readonly string[]
  failRestore?: boolean
  signalDuringCopy?: boolean
  desktopUser?: string
  duplicateBase?: boolean
  signInAfterMs?: number
  userQueryFails?: boolean
  extraShare?: string
  shareRemoveIgnored?: boolean
  agentSilent?: boolean
  cpuNote?: string
  // Runs while the person step waits for Enter, so a test can read the base as the person sees it.
  onEnter?: () => void
}

function setup(options: WorldOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'vm-win-image-'))
  const xferRoot = join(root, 'xfer')
  const stateFile = join(root, 'image-state.json')
  const store = memoryBundleStore()
  store.seed(BASE_HOME, {'config.pvs': FIXTURE, [`${BASE}.sav`]: '', 'disk.hdd': 'original'})
  const template = fakeVm({name: BASE})
  const transferShare = options.withShare === false ? [] : [{name: XFER_SHARE_NAME, path: xferRoot, writable: true}]
  const hostShares = options.extraShare === undefined ? transferShare : [...transferShare, {name: options.extraShare, path: '/Users/qa', writable: true}]
  const sharing: PrlSharing = {...template.sharing, hostShares, switches: options.switches ?? {}}
  const base = fakeVm({name: BASE, state: 'suspended', home: BASE_HOME, sharing})
  const share: Share = {hostDir: join(xferRoot, BASE), guestUnc: `\\\\Mac\\${XFER_SHARE_NAME}\\${BASE}`}
  mkdirSync(share.hostDir, {recursive: true})
  const time = {nowMs: 0}
  // Windows PowerShell answers the signed-in user query, and any other powershell.exe call goes to the test's own program.
  const signedIn = () => (time.nowMs >= (options.signInAfterMs ?? 0) ? (options.desktopUser ?? `PC\\${DESKTOP_USER}`) : '')
  const desktopUser = (): ReturnType<GuestProgram> =>
    options.userQueryFails === true ? {code: 255, stderr: 'Failed to execute the command: PrlJob_GetRetCode: Invalid argument'} : {code: 0, stdout: encoder.encode(`${signedIn()}\r\n`)}
  const powershell: GuestProgram = call =>
    call.argv.includes(DESKTOP_USER_QUERY) ? desktopUser() : (options.programs?.['powershell.exe']?.(call) ?? {code: 1, stderr: 'no powershell.exe program in this test'})
  const prlctl = fakePrlctl([base], {
    disk: diskOver(store, sharing),
    guest: memoryGuest({programs: {...options.programs, 'powershell.exe': powershell}}),
    ignoreFirstSwitchSet: options.stickySwitches ?? [],
    refuseMissingSharePath: true
  })
  const firstScriptAtMs: {value: number | undefined} = {value: undefined}
  const guestState: GuestState = {
    registry: new Map([
      ['AutoAdminLogon', '1'],
      ['DefaultUserName', DESKTOP_USER],
      ['DefaultPassword', 'kept-secret']
    ]),
    accounts: new Map([[DESKTOP_USER, 'account-password']]),
    scripts: [],
    snapshot: IDLE_SNAPSHOT
  }
  const defaults: ScriptHandler[] = [
    (run, state) => (run.body === SNAPSHOT_SCRIPT ? output(0, state.snapshot) : undefined),
    (run, state) =>
      run.body === LOGON_READ_SCRIPT
        ? output(0, JSON.stringify({autoAdminLogon: state.registry.get('AutoAdminLogon') ?? null, defaultUserName: state.registry.get('DefaultUserName') ?? null, desktopUser: DESKTOP_USER}))
        : undefined
  ]
  const stepGuest: IStepGuest = {
    run: run => {
      firstScriptAtMs.value = firstScriptAtMs.value ?? time.nowMs
      guestState.scripts.push(run)
      store.seed(BASE_HOME, {...store.files(BASE_HOME), 'disk.hdd': 'changed by a step'})
      const handled = [...(options.handlers ?? []), ...defaults].map(handler => handler(run, guestState)).find(result => result !== undefined)
      return handled ?? output(0)
    }
  }
  const slots = createMemorySlots(options.slotHeld === true ? [{slot: 1, vm: 'pr-qa-7-win'}] : [])
  const locks: string[] = []
  const lockBase =
    (name: string): AdmissionLock =>
    async body => {
      locks.push(name)
      return body()
    }
  const signals = createFakeSignals()
  const logs: string[] = []
  const downloads = options.downloads ?? {pwsh: 'pwsh', git: 'git', node: 'node', chrome: 'chrome', ffmpeg: 'ffmpeg'}
  const listed = options.duplicateBase === true ? {...prlctl, list: () => [...prlctl.list(), ...prlctl.list().map(vm => ({...vm, uuid: `${vm.uuid}-copy`, home: `${vm.home}-copy`}))]} : prlctl
  // The host shares each cold start found, so a test can tell what the guest could reach while a step ran.
  const startedWith: string[][] = []
  const watched: typeof prlctl = {
    ...listed,
    set: (uuid, change) => (options.shareRemoveIgnored === true && change.kind === 'share-remove' ? undefined : listed.set(uuid, change)),
    start: (uuid, window) => {
      startedWith.push(listed.sharing(uuid).hostShares.map(share => share.name))
      listed.start(uuid, window)
    }
  }
  const builds = {count: 0}
  const deps: WinImageDeps = {
    prlctl: watched,
    bundles: {
      ...store,
      renameNew: (from, to) => {
        if (options.failRestore === true) throw new VmError('the rename was refused', EXIT.ioErr)
        store.renameNew(from, to)
      },
      copyOnWrite: (from, to) => {
        if (options.signalDuringCopy === true) signals.deliver('SIGINT')
        store.copyOnWrite(from, to)
      }
    },
    slots: slots.store,
    lockBase,
    owner: {pid: 4242, started: 'Sat Oct 24 08:00:00 2026'},
    signals: signals.host,
    stateFile,
    probe: () => ({agentReady: () => options.agentSilent !== true}),
    cpuNote: () => options.cpuNote,
    guest: () => stepGuest,
    checkout: {copyCheckout: () => undefined},
    provisionHost: {
      toolsStamp: () => TOOLS_STAMP,
      buildTools: async outDir => {
        builds.count += 1
        mkdirSync(outDir, {recursive: true})
        const tool = (name: string) => {
          writeFileSync(join(outDir, `${name}.exe`), name)
          return {path: join(outDir, `${name}.exe`), sha256: sha256(name)}
        }
        return {'vm-launcher': tool('vm-launcher'), 'vm-relay': tool('vm-relay'), 'vm-session': tool('vm-session'), 'vm-recorder': tool('vm-recorder')}
      },
      download: async (url, path) => {
        const name = url.slice(url.lastIndexOf('/') + 1)
        const bytes = downloads[name] ?? ''
        writeFileSync(path, bytes)
        return sha256(bytes)
      }
    },
    share: () => share,
    xferRoot,
    makeFolder: path => void mkdirSync(path, {recursive: true}),
    clock: () => time.nowMs,
    sleep: async ms => void (time.nowMs += ms),
    isTerminal: () => options.terminal ?? false,
    waitForEnter: async () => options.onEnter?.(),
    log: line => void logs.push(line),
    now: () => new Date('2026-10-24T08:00:00.000Z'),
    pins: PINS,
    loopbackDriver: options.loopbackDriver,
    readSecrets: names => names.map(name => `${name}-value`)
  }
  const image = winImage(deps)
  const baseVm = () => prlctl.vms().find(vm => vm.name === BASE)
  return {
    image,
    prlctl,
    store,
    share,
    xferRoot,
    guestState,
    slots,
    signals,
    locks,
    logs,
    runStep: (step: string, request: ImageRequest = REQUEST) => image.runStep(BASE, step, request),
    baseState: () => baseVm()?.state,
    baseDisk: () => store.files(BASE_HOME)?.['disk.hdd'],
    backups: () => store.directories().filter(path => path !== BASE_HOME),
    markers: () => readBaseImageState(BASE, stateFile).steps,
    scriptsRun: () => guestState.scripts.map(run => run.body),
    clockMs: () => time.nowMs,
    firstScriptAtMs: () => firstScriptAtMs.value,
    startedWith,
    builds: () => builds.count,
    baseShares: () => baseVm()?.sharing.hostShares.map(share => share.name)
  }
}

async function failure(action: () => Promise<unknown>): Promise<VmError> {
  try {
    await action()
  } catch (error) {
    if (error instanceof VmError) return error
    throw error
  }
  throw new Error('expected a VmError, but the action returned')
}

const failingDisplay: ScriptHandler = run => (run.body.includes('ChangeDisplaySettingsEx') ? output(1, '', 'the display mode was refused') : undefined)

describe('winImage', () => {
  test('lists the Windows steps', () => {
    expect(setup().image.steps.map(policy => policy.step)).toEqual(['provision', 'isolate', 'display', 'logon', 'prompts', 'audio', 'signin', 'warm'])
  })

  test('a failed step restores the base copy and leaves the base suspended', async () => {
    const world = setup({handlers: [failingDisplay]})
    const error = await failure(() => world.runStep('display'))
    expect(error.message).toContain('the display mode was refused')
    expect(world.baseState()).toBe('suspended')
    expect(world.baseDisk()).toBe('original')
    expect(world.backups()).toEqual([])
    expect(world.markers().display).toBeUndefined()
  })

  test('an agent timeout on a saturated host names the CPU saturation and restores the base', async () => {
    const world = setup({agentSilent: true, cpuNote: 'The Mac CPU is saturated.'})
    const error = await failure(() => world.runStep('display'))
    expect([error.exitCode, error.message]).toEqual([EXIT.unavailable, 'the Parallels guest agent in the base did not answer within 5 minutes. The Mac CPU is saturated.'])
    expect(world.baseDisk()).toBe('original')
  })

  test('an agent timeout on a host with CPU to spare keeps the plain message', async () => {
    const world = setup({agentSilent: true})
    const error = await failure(() => world.runStep('display'))
    expect(error.message).toBe('the Parallels guest agent in the base did not answer within 5 minutes')
  })

  test('a step that passes suspends the base after the quiescence check and records its marker', async () => {
    const world = setup()
    await world.runStep('logon')
    expect(world.baseState()).toBe('suspended')
    expect(world.scriptsRun().at(-1)).toBe(SNAPSHOT_SCRIPT)
    expect(world.backups()).toEqual([])
    expect(world.markers().logon).toEqual({at: '2026-10-24T08:00:00.000Z', inputs: {}})
  })

  test('a failed quiescence check refuses to suspend, names the reason, and restores the base', async () => {
    const world = setup()
    world.guestState.snapshot = JSON.stringify({tasks: [], processes: ['C:\\ProgramData\\vm\\ffmpeg.exe -i x'], shares: []})
    const error = await failure(() => world.runStep('logon'))
    expect(error.message).toContain('ffmpeg is running')
    expect(world.baseState()).toBe('suspended')
    expect(world.baseDisk()).toBe('original')
    expect(world.markers().logon).toBeUndefined()
  })

  test('logon on a base with automatic sign-in off fails and leaves the fake guest account and password values unchanged', async () => {
    const world = setup()
    world.guestState.registry.set('AutoAdminLogon', '0')
    const error = await failure(() => world.runStep('logon'))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('turn on automatic sign-in for austin in the base')
    expect(world.scriptsRun()).toEqual([LOGON_READ_SCRIPT])
    expect(world.guestState.registry.get('DefaultPassword')).toBe('kept-secret')
    expect(world.guestState.accounts.get(DESKTOP_USER)).toBe('account-password')
  })

  test('takes the base lock and slot 1 for the step, and releases the slot after', async () => {
    const world = setup()
    await world.runStep('logon')
    expect(world.locks).toEqual([BASE])
    expect(world.slots.files.size).toBe(0)
  })

  test('refuses a step while a clone holds the base slot, without touching the base', async () => {
    const world = setup({slotHeld: true})
    const error = await failure(() => world.runStep('logon'))
    expect(error.exitCode).toBe(EXIT.inUse)
    expect(world.scriptsRun()).toEqual([])
    expect(world.baseState()).toBe('suspended')
  })

  test('refuses a step when Parallels lists two VMs with the base name, before it copies or boots either', async () => {
    const world = setup({duplicateBase: true})
    const error = await failure(() => world.runStep('logon'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain(`Parallels lists 2 VMs named ${BASE}`)
    expect(world.backups()).toEqual([])
    expect(world.scriptsRun()).toEqual([])
    expect(world.baseState()).toBe('suspended')
  })

  test('refuses a step name that is not in the Windows table', async () => {
    const error = await failure(() => setup().runStep('approve'))
    expect(error.exitCode).toBe(EXIT.usage)
  })

  test('signin without a terminal exits 69 before it resumes the base', async () => {
    const world = setup({terminal: false})
    const error = await failure(() => world.runStep('signin'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(world.scriptsRun()).toEqual([])
    expect(world.backups()).toEqual([])
  })

  test('audio without a pinned loopback driver allows the microphone, skips by name, and writes no marker', async () => {
    const world = setup()
    await world.runStep('audio')
    expect(world.scriptsRun().some(body => body.includes('ConsentStore\\microphone') && body.includes("'Allow'"))).toBe(true)
    expect(world.logs).toContain('skipping audio: no loopback driver pinned')
    expect(world.markers().audio).toBeUndefined()
    expect(world.baseState()).toBe('suspended')
  })

  test('audio with a pinned loopback driver installs it, disables its endpoint, and records the driver version', async () => {
    const driver = pin('cable', 'cable')
    const world = setup({loopbackDriver: driver, downloads: {cable: 'cable'}})
    await world.runStep('audio')
    expect(world.scriptsRun().some(body => body.includes('pnputil'))).toBe(true)
    expect(world.scriptsRun().some(body => body.includes('Disable-PnpDevice'))).toBe(true)
    expect(world.markers().audio?.inputs).toEqual({driver: 'cable-1'})
  })

  test('isolate turns off every switch it can set and records its marker', async () => {
    const world = setup({switches: {'Shared Profile/enabled': true, 'USB and Bluetooth/Automatic sharing gamepads': true}})
    await world.runStep('isolate')
    const uuid = world.prlctl.list()[0]?.uuid ?? ''
    expect(world.prlctl.sharing(uuid).switches).toMatchObject({'Shared Profile/enabled': false, 'USB and Bluetooth/Automatic sharing gamepads': false})
    expect(world.baseState()).toBe('suspended')
    expect(world.markers().isolate).toBeDefined()
  })

  test('isolate sets a switch again when the first change left it on, as measured for gamepads', async () => {
    const gamepads = 'USB and Bluetooth/Automatic sharing gamepads'
    const world = setup({switches: {[gamepads]: true}, stickySwitches: [gamepads]})
    await world.runStep('isolate')
    const uuid = world.prlctl.list()[0]?.uuid ?? ''
    expect(world.prlctl.sharing(uuid).switches[gamepads]).toBe(false)
    expect(world.markers().isolate).toBeDefined()
  })

  test('isolate passes and records its marker while Shared Applications/enabled stays on', async () => {
    const world = setup({switches: {'Shared Applications/enabled': true, 'Shared Profile/enabled': true}})
    await world.runStep('isolate')
    const uuid = world.prlctl.list()[0]?.uuid ?? ''
    expect(world.prlctl.sharing(uuid).switches['Shared Profile/enabled']).toBe(false)
    expect(world.markers().isolate).toBeDefined()
  })

  test('provision refuses a download whose SHA-256 differs from the pin and restores the base', async () => {
    const world = setup({downloads: {pwsh: 'pwsh', git: 'tampered', node: 'node', chrome: 'chrome', ffmpeg: 'ffmpeg'}})
    const error = await failure(() => world.runStep('provision'))
    expect(error.message).toContain(PINS.git.url)
    expect(world.baseDisk()).toBe('original')
    expect(world.markers().provision).toBeUndefined()
  })

  const writesPwshExit = (world: {share: Share}): GuestProgram => () => {
    writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
    return {code: 0}
  }

  test('provision removes a host share other than vm-xfer before the base first runs', async () => {
    const world = setup({extraShare: 'Home', programs: {'powershell.exe': call => writesPwshExit(world)(call)}})
    await world.runStep('provision')
    expect(world.startedWith).toEqual([[XFER_SHARE_NAME]])
    expect(world.markers().provision).toBeDefined()
  })

  test('provision on a base that keeps an extra host share exits 78 before the base starts cold, and leaves the base unchanged', async () => {
    const world = setup({extraShare: 'Home', shareRemoveIgnored: true, programs: {'powershell.exe': call => writesPwshExit(world)(call)}})
    const error = await failure(() => world.runStep('provision'))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('host share Home')
    expect(world.startedWith).toEqual([])
    expect(world.builds()).toBe(0)
    expect(world.scriptsRun()).toEqual([])
    expect(world.baseDisk()).toBe('original')
    expect(world.baseState()).toBe('suspended')
    expect(world.backups()).toEqual([])
    expect(world.markers().provision).toBeUndefined()
  })

  test('display applies the isolation changes and checks them before its cold start', async () => {
    const world = setup({switches: {'Miscellaneous Sharing/Shared clipboard mode': true}})
    await world.runStep('display')
    const uuid = world.prlctl.list()[0]?.uuid ?? ''
    expect(world.prlctl.sharing(uuid).switches['Miscellaneous Sharing/Shared clipboard mode']).toBe(false)
  })

  test('warm on a base with a host share it cannot remove exits 78 before the base starts and sends no secret', async () => {
    const execs: string[] = []
    const pwsh: GuestProgram = ({argv}) => (execs.push(argv.join(' ')), {code: 0})
    const world = setup({extraShare: 'Home', shareRemoveIgnored: true, programs: {'C:\\Program Files\\PowerShell\\7\\pwsh.exe': pwsh}})
    const checkout = mkdtempSync(join(tmpdir(), 'vm-win-checkout-'))
    writeFileSync(join(checkout, 'package-lock.json'), '{}')
    const warm = {installs: [{dir: '.', command: 'npm ci', lockfile: 'package-lock.json', required: true}], secretEnv: ['NPM_TOKEN']}
    const error = await failure(() => world.runStep('warm', {checkout, profile: {...PROFILE, warm}}))
    expect(error.exitCode).toBe(EXIT.config)
    expect(error.message).toContain('host share Home')
    expect(execs).toEqual([])
    expect(world.scriptsRun()).toEqual([])
    expect(world.baseDisk()).toBe('original')
  })

  test('provision makes the missing host folder of the vm-xfer share before it adds the share', async () => {
    const world = setup({
      withShare: false,
      programs: {
        'powershell.exe': () => {
          writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
          return {code: 0}
        }
      }
    })
    rmSync(world.xferRoot, {recursive: true, force: true})
    await world.runStep('provision')
    expect(world.baseShares()).toContain(XFER_SHARE_NAME)
  })

  test('provision bootstraps pwsh and the guest tools, installs the pins, and records their versions', async () => {
    const world = setup({
      programs: {
        'powershell.exe': () => {
          writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
          return {code: 0}
        }
      }
    })
    await world.runStep('provision')
    expect(world.markers().provision?.inputs).toEqual(provisionInputs(PINS, TOOLS_STAMP))
    expect(world.scriptsRun().some(body => body.includes('git-1') || body.includes('git.bin'))).toBe(true)
    expect(world.scriptsRun().some(body => body.includes("Join-Path $env:USERPROFILE 'wt'"))).toBe(true)
    expect(existsSync(join(world.share.hostDir, 'provision'))).toBe(false)
  })

  test('warm sends the secrets over system exec stdin only, and deletes the secrets file even when an install fails', async () => {
    const execs: {argv: readonly string[]; stdin: string}[] = []
    const secretsFile = {present: false}
    const pwsh: GuestProgram = ({argv, stdin}) => {
      execs.push({argv, stdin: new TextDecoder().decode(stdin ?? new Uint8Array())})
      const command = argv.join(' ')
      if (command.includes('WriteAllText')) secretsFile.present = true
      if (command.includes('Remove-Item')) secretsFile.present = false
      return {code: 0}
    }
    const world = setup({programs: {'C:\\Program Files\\PowerShell\\7\\pwsh.exe': pwsh}, handlers: [run => (run.body.includes('npm ci') ? output(1, '', 'install failed') : undefined)]})
    const checkout = mkdtempSync(join(tmpdir(), 'vm-win-checkout-'))
    writeFileSync(join(checkout, 'package-lock.json'), '{}')
    const warm = {installs: [{dir: '.', command: 'npm ci', lockfile: 'package-lock.json', required: true}], secretEnv: ['NPM_TOKEN']}
    const error = await failure(() => world.runStep('warm', {checkout, profile: {...PROFILE, warm}}))
    expect(error.message).toContain('install failed')
    expect(secretsFile.present).toBe(false)
    expect(execs.some(exec => exec.stdin.includes('NPM_TOKEN-value'))).toBe(true)
    expect(world.scriptsRun().some(body => body.includes('NPM_TOKEN-value'))).toBe(false)
    expect(execs.every(exec => !exec.argv.join(' ').includes('NPM_TOKEN-value'))).toBe(true)
    expect(execs.every(exec => !exec.argv.join(' ').includes('"'))).toBe(true)
  })

  test('display and prompts record a hash of their scripts and settings, so an edit runs them again', async () => {
    const world = setup()
    await world.runStep('display')
    await world.runStep('prompts')
    expect(world.markers().display?.inputs).toEqual(DISPLAY_INPUTS)
    expect(world.markers().prompts?.inputs).toEqual(PROMPTS_INPUTS)
    expect(Object.keys(DISPLAY_INPUTS).length).toBeGreaterThan(0)
    expect(Object.keys(PROMPTS_INPUTS).length).toBeGreaterThan(0)
  })

  test('a signal during a step restores the base, releases the slot, and exits 130', async () => {
    const world = setup({handlers: [run => void (run.body.includes('ChangeDisplaySettingsEx') && world.signals.pending.push('SIGINT'))]})
    const thrown = await world.runStep('display').then(
      () => undefined,
      (error: unknown) => error
    )
    expect(thrown).toBeInstanceOf(SignalExit)
    expect(world.signals.exits).toEqual([130])
    expect(world.baseState()).toBe('suspended')
    expect(world.baseDisk()).toBe('original')
    expect(world.backups()).toEqual([])
    expect(world.slots.files.size).toBe(0)
    expect(world.markers().display).toBeUndefined()
  })

  test('refuses a step while a copy from an earlier run exists, and names its path', async () => {
    const world = setup()
    world.store.seed(`${BASE_HOME}.backup-77`, {'config.pvs': FIXTURE})
    const error = await failure(() => world.runStep('logon'))
    expect(error.exitCode).toBe(EXIT.inUse)
    expect(error.message).toContain(`${BASE_HOME}.backup-77`)
    expect(world.scriptsRun()).toEqual([])
  })

  test('provision copies each provision file into the desktop user home over exec stdin, never through the share', async () => {
    const hostDir = mkdtempSync(join(tmpdir(), 'vm-win-provision-files-'))
    writeFileSync(join(hostDir, 'login.json'), '{"tier":"secret-value"}')
    const writes: {user: string; argv: string; stdin: string}[] = []
    const sharedBytes: string[] = []
    const world = setup({
      programs: {
        'powershell.exe': () => {
          writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
          return {code: 0}
        },
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe': ({user, argv, stdin, share}) => {
          writes.push({user, argv: argv.join(' '), stdin: new TextDecoder().decode(stdin ?? new Uint8Array())})
          sharedBytes.push(...[...share.values()].map(bytes => new TextDecoder().decode(bytes)))
          return {code: 0}
        }
      }
    })
    const files = [{host: join(hostDir, 'login.json'), guest: '.config/example/login.json'}]
    await world.runStep('provision', {checkout: undefined, profile: {...PROFILE, provisionFiles: files}})
    expect(writes).toHaveLength(1)
    expect(writes[0]?.user).toBe('system')
    expect(writes[0]?.argv.length).toBeLessThan(1024)
    expect(writes[0]?.stdin).toBe('{"tier":"secret-value"}')
    expect(writes[0]?.argv).toContain("'.config\\example\\login.json'")
    expect(writes[0]?.argv).not.toContain('secret-value')
    expect(writes[0]?.argv).not.toContain('"')
    expect(world.scriptsRun().some(body => body.includes('secret-value'))).toBe(false)
    expect(sharedBytes.some(text => text.includes('secret-value'))).toBe(false)
    expect(world.markers().provision).toBeDefined()
  })

  test('provision asks again when the copy hits the prlctl exec flake, and fails after three flakes', async () => {
    const hostDir = mkdtempSync(join(tmpdir(), 'vm-win-provision-files-'))
    writeFileSync(join(hostDir, 'login.json'), '{}')
    const files = [{host: join(hostDir, 'login.json'), guest: '.config/example/login.json'}]
    const flaky = (flakes: number) => {
      const calls = {count: 0}
      const world = setup({
        programs: {
          'powershell.exe': () => {
            writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
            return {code: 0}
          },
          'C:\\Program Files\\PowerShell\\7\\pwsh.exe': () => {
            calls.count += 1
            return calls.count <= flakes ? {code: 255, stderr: 'PrlJob_GetRetCode: Invalid argument. An invalid argument was passed.'} : {code: 0}
          }
        }
      })
      return {world, calls}
    }
    const recovered = flaky(2)
    await recovered.world.runStep('provision', {checkout: undefined, profile: {...PROFILE, provisionFiles: files}})
    expect(recovered.calls.count).toBe(3)
    expect(recovered.world.markers().provision).toBeDefined()
    const failed = flaky(3)
    const error = await failure(() => failed.world.runStep('provision', {checkout: undefined, profile: {...PROFILE, provisionFiles: files}}))
    expect(failed.calls.count).toBe(3)
    expect(error.message).toContain('PrlJob_GetRetCode')
    expect(failed.world.markers().provision).toBeUndefined()
  })

  test('provision refuses a provision file that is missing on the host, before it touches the base', async () => {
    const world = setup()
    const error = await failure(() => world.runStep('provision', {checkout: undefined, profile: {...PROFILE, provisionFiles: [{host: '/nonexistent/vm-test/login.json', guest: 'login.json'}]}}))
    expect(error.exitCode).toBe(EXIT.noInput)
    expect(error.message).toContain('/nonexistent/vm-test/login.json')
    expect(world.scriptsRun()).toEqual([])
    expect(world.backups()).toEqual([])
  })

  test('provision fails the step and names the guest path when the copy into the base fails', async () => {
    const hostDir = mkdtempSync(join(tmpdir(), 'vm-win-provision-files-'))
    writeFileSync(join(hostDir, 'login.json'), '{}')
    const world = setup({
      programs: {
        'powershell.exe': () => {
          writeFileSync(join(world.share.hostDir, 'provision', PWSH_EXIT_FILE), '0')
          return {code: 0}
        },
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe': () => ({code: 1, stderr: 'icacls failed'})
      }
    })
    const files = [{host: join(hostDir, 'login.json'), guest: '.config/example/login.json'}]
    const error = await failure(() => world.runStep('provision', {checkout: undefined, profile: {...PROFILE, provisionFiles: files}}))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('.config/example/login.json')
    expect(error.message).toContain('icacls failed')
    expect(world.markers().provision).toBeUndefined()
  })

  test('signin turns the shared clipboard on while the person signs in, and off before the base suspends', async () => {
    const clipboard = () => world.prlctl.sharing(world.prlctl.vms().find(vm => vm.name === BASE)?.uuid ?? '').switches[CLIPBOARD]
    const seen: (boolean | undefined)[] = []
    const world = setup({terminal: true, onEnter: () => void seen.push(clipboard())})
    await world.runStep('signin')
    expect(seen).toEqual([true])
    expect(clipboard()).toBe(false)
    expect(world.baseState()).toBe('suspended')
    expect(world.markers().signin).toBeDefined()
  })

  test('no step but signin turns the shared clipboard on', async () => {
    const world = setup({onEnter: () => undefined})
    await world.runStep('logon')
    const uuid = world.prlctl.vms().find(vm => vm.name === BASE)?.uuid ?? ''
    expect(world.prlctl.sharing(uuid).switches[CLIPBOARD]).toBe(false)
  })

  test('signin refuses a tab that holds a double quote, before it touches the base', async () => {
    const world = setup({terminal: true})
    const error = await failure(() => world.runStep('signin', {checkout: undefined, profile: {...PROFILE, signin: {tabs: ['https://example.com/"x'], steps: []}}}))
    expect(error.exitCode).toBe(EXIT.config)
    expect(world.scriptsRun()).toEqual([])
    expect(world.backups()).toEqual([])
  })

  test('a signal whose restore fails prints the path of the copy, releases the slot, and still exits 130', async () => {
    const world = setup({failRestore: true, handlers: [run => void (run.body.includes('ChangeDisplaySettingsEx') && world.signals.pending.push('SIGINT'))]})
    const thrown = await world.runStep('display').then(
      () => undefined,
      (error: unknown) => error
    )
    expect(thrown).toBeInstanceOf(SignalExit)
    expect(world.signals.exits).toEqual([130])
    expect(world.logs.some(line => line.includes('the rename was refused') && line.includes(`${BASE_HOME}.backup-${process.pid}`))).toBe(true)
    expect(world.slots.files.size).toBe(0)
  })

  test('a signal during the copy of the base releases the slot and exits 130, with no copy left', async () => {
    const world = setup({signalDuringCopy: true})
    const thrown = await world.runStep('logon').then(
      () => undefined,
      (error: unknown) => error
    )
    expect(thrown).toBeInstanceOf(SignalExit)
    expect(world.signals.exits).toEqual([130])
    expect(world.slots.files.size).toBe(0)
    expect(world.backups()).toEqual([])
    expect(world.baseState()).toBe('suspended')
    expect(world.scriptsRun()).toEqual([])
  })

  test('provision waits a bounded time for the signed-in desktop user, then fails with exit 69 and restores the base', async () => {
    const world = setup({desktopUser: ''})
    const error = await failure(() => world.runStep('provision'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('no desktop user signed in')
    expect(world.clockMs()).toBeGreaterThanOrEqual(DESKTOP_USER_DEADLINE_MS)
    expect(world.baseDisk()).toBe('original')
    expect(world.markers().provision).toBeUndefined()
  })

  test('display waits after its cold start for the automatic sign-in before it runs the desktop-user script', async () => {
    const world = setup({signInAfterMs: 30_000})
    await world.runStep('display')
    expect(world.firstScriptAtMs()).toBeGreaterThanOrEqual(30_000)
    expect(world.markers().display?.inputs).toEqual(DISPLAY_INPUTS)
  })

  test('a failed prlctl exec during the sign-in wait ends the step at once with its own error and restores the base', async () => {
    const world = setup({userQueryFails: true})
    const error = await failure(() => world.runStep('display'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('PrlJob_GetRetCode: Invalid argument')
    expect(world.clockMs()).toBeLessThan(DESKTOP_USER_DEADLINE_MS)
    expect(world.scriptsRun()).toEqual([])
    expect(world.baseDisk()).toBe('original')
    expect(world.markers().display).toBeUndefined()
  })

  test('warm waits for the signed-in desktop user before it writes the secrets, and gives up with exit 69', async () => {
    const execs: string[] = []
    const pwsh: GuestProgram = ({argv}) => (execs.push(argv.join(' ')), {code: 0})
    const world = setup({desktopUser: '', programs: {'C:\\Program Files\\PowerShell\\7\\pwsh.exe': pwsh}})
    const checkout = mkdtempSync(join(tmpdir(), 'vm-win-checkout-'))
    writeFileSync(join(checkout, 'package-lock.json'), '{}')
    const warm = {installs: [{dir: '.', command: 'npm ci', lockfile: 'package-lock.json', required: true}], secretEnv: ['NPM_TOKEN']}
    const error = await failure(() => world.runStep('warm', {checkout, profile: {...PROFILE, warm}}))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('no desktop user signed in')
    expect(execs.some(command => command.includes('WriteAllText'))).toBe(false)
  })
})
