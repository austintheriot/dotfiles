import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../config'
import {VmError, errorText} from '../../errors'
import {run, type RunOptions, type RunResult, type Runner} from '../../proc'
import {parseGuestOs, type GuestOs} from '../../host-guests-core'
import {PRLCTL_TIMEOUT_MS} from '../time-bounds'
import {PRLCTL_EXEC_TIMEOUT_MS} from './exec-core'

export type PrlState = 'stopped' | 'running' | 'suspended' | 'paused' | 'transitioning'
export type PrlVm = {uuid: string; name: string; state: PrlState; description: string; home: string; os: GuestOs}
export type PrlSharing = {
  hostShares: readonly {name: string; path: string; writable: boolean}[]
  switches: Readonly<Record<string, boolean>>
  devices: readonly {kind: string; connected: boolean; type?: string}[]
  macAddress: string
  smbiosUuid: string
  smbiosSerial: string
}
export type PrlUser = 'desktop' | 'system'
export type PrlExecResult = {hostCode: number; stdout: Uint8Array; stderr: string}
export interface IByteSink {
  write(bytes: Uint8Array): void
  end(): void
}
export type PrlExecStream = {stdin: IByteSink; stdout: ReadableStream<Uint8Array>; exited: Promise<number>}
export type PrlChange =
  | {kind: 'name'; name: string}
  | {kind: 'description'; text: string}
  | {kind: 'mac-address'; mac: string}
  | {kind: 'share-add'; name: string; path: string}
  | {kind: 'share-remove'; name: string}
  | {kind: 'switch'; switch: string; on: boolean}
  | {kind: 'device'; device: string; connected: boolean}
export type PrlStopMode = 'kill' | 'drop-state' | 'graceful'

export interface IPrlctl {
  list(): PrlVm[]
  sharing(uuid: string): PrlSharing
  register(bundlePath: string): string
  set(uuid: string, change: PrlChange): void
  resume(uuid: string, window: boolean): void
  start(uuid: string, window: boolean): void
  suspend(uuid: string): void
  stop(uuid: string, mode: PrlStopMode): void
  unregisterAndDelete(uuid: string): void
  exec(uuid: string, user: PrlUser, argv: readonly string[], stdin?: Uint8Array): Promise<PrlExecResult>
  execSync(uuid: string, user: PrlUser, argv: readonly string[], stdin?: Uint8Array): PrlExecResult
  execStream(uuid: string, user: 'system', argv: readonly string[], signal?: AbortSignal): PrlExecStream
  capture(uuid: string, pngPath: string): void
  wakeDisplay(uuid: string): void
}

const Section = z.record(z.unknown())

const PrlEntry = z
  .object({
    ID: z.string(),
    Name: z.string(),
    Description: z.string(),
    State: z.string(),
    Home: z.string(),
    OS: z.string().optional(),
    Hardware: Section.optional(),
    'Host Shared Folders': Section.optional(),
    'SMBIOS settings': z.object({'System serial number': z.string().optional()}).passthrough().optional()
  })
  .passthrough()
type PrlEntry = z.infer<typeof PrlEntry>

const HostShare = z.object({path: z.string(), mode: z.string()}).passthrough()
const HardwareDevice = z
  .object({enabled: z.boolean().optional(), state: z.string().optional(), mac: z.string().optional(), mixer: z.string().optional(), type: z.string().optional()})
  .passthrough()

const PRL_STATES = new Map<string, PrlState>([
  ['stopped', 'stopped'],
  ['running', 'running'],
  ['suspended', 'suspended'],
  ['paused', 'paused']
])

// Deny by default: the parser walks every field of the read-back, so a switch that a later Parallels adds in any section, at
// any depth, or as a number, is reported. Only these fields stay out: identity fields, the sections parsed on their own, and
// the settings measured in Task 11 that are on in the base and share nothing with the host.
const IDENTITY_FIELDS = new Set(['ID', 'Name', 'Description', 'Type', 'State', 'OS', 'Template', 'Uptime', 'Home path', 'Home', 'Hardware'])
const NOT_SHARING = new Set([
  'Coherence/Auto-switch to full screen',
  'EFI Secure boot',
  'Fullscreen/Activate spaces on click',
  'Fullscreen/Gamma control',
  'Fullscreen/Scale view mode',
  'GuestTools/state',
  'Modality/Capture mouse clicks',
  'Modality/Show on all spaces ',
  'Modality/Stay on top',
  'Mouse and Keyboard/Smooth scrolling',
  'Optimization/Adaptive hypervisor',
  'Optimization/Disabled Windows logo',
  'Optimization/Faster virtual machine',
  'Optimization/Show battery status',
  'Security/TPM enabled',
  'Time Synchronization/enabled'
])
const OFF_WORDS = new Set(['off', 'no', 'false', '0', 'disabled', 'disconnected', 'none'])
const ON_WORDS = new Set(['on', 'yes', 'true', '1', 'enabled', 'connected', 'unknown'])
const STATE_FIELD = /enabled|connected|state|shar|sync/i

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function parseEntries(json: string): PrlEntry[] {
  const parsed = z.array(PrlEntry).safeParse(parseJson(json))
  if (!parsed.success) throw new VmError(`prlctl list returned an unexpected shape: ${parsed.error.issues[0]?.message ?? 'not JSON'}`, EXIT.unavailable)
  return parsed.data
}

const withoutTrailingSlash = (path: string) => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path)

const toVm = (entry: PrlEntry): PrlVm => ({
  uuid: entry.ID,
  name: entry.Name,
  state: PRL_STATES.get(entry.State) ?? 'transitioning',
  description: entry.Description,
  home: withoutTrailingSlash(entry.Home),
  os: parseGuestOs(entry.OS)
})

// Expects the output of `prlctl list -a --info --json`.
export const parsePrlList = (json: string): PrlVm[] => parseEntries(json).map(toVm)

function switchValue(field: string, value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined
  if (typeof value !== 'string') return undefined
  const word = value.trim().toLowerCase()
  if (OFF_WORDS.has(word) || word === '') return false
  return ON_WORDS.has(word) || STATE_FIELD.test(field) ? true : undefined
}

const isShare = (path: string, value: unknown) => path.startsWith('Host Shared Folders/') && HostShare.safeParse(value).success

function fieldSwitches(path: string, value: unknown): [string, boolean][] {
  if (isShare(path, value)) return []
  if (Array.isArray(value)) return value.flatMap((item, index) => fieldSwitches(`${path}/${index}`, item))
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([key, item]) => fieldSwitches(`${path}/${key}`, item))
  if (NOT_SHARING.has(path)) return []
  const on = switchValue(path.split('/').at(-1) ?? path, value)
  return on === undefined ? [] : [[path, on]]
}

const parseSwitches = (entry: PrlEntry): Record<string, boolean> =>
  Object.fromEntries(
    Object.entries(entry)
      .filter(([key]) => !IDENTITY_FIELDS.has(key))
      .flatMap(([key, value]) => fieldSwitches(key, value))
  )

const parseHostShares = (entry: PrlEntry): PrlSharing['hostShares'] =>
  Object.entries(entry['Host Shared Folders'] ?? {}).flatMap(([name, value]) => {
    const share = HostShare.safeParse(value)
    return share.success ? [{name, path: share.data.path, writable: share.data.mode === 'rw'}] : []
  })

const hardwareDevices = (entry: PrlEntry) =>
  Object.entries(entry.Hardware ?? {}).map(([kind, value]) => {
    const parsed = HardwareDevice.safeParse(value)
    return {kind, device: parsed.success ? parsed.data : {}}
  })

// An entry with no enabled field counts as connected, so a device kind a later Parallels adds is checked, not dropped.
// A sound device's mixer is the host input it records from, so it shows as its own entry: <kind>/input is the host microphone.
const parseDevices = (entry: PrlEntry): PrlSharing['devices'] =>
  hardwareDevices(entry).flatMap(({kind, device}) => {
    const connected = device.enabled !== false && device.state !== 'disconnected'
    const type = /^net\d+$/.test(kind) && device.type !== undefined ? {type: device.type} : {}
    const input = device.mixer === undefined || device.mixer === '' ? [] : [{kind: `${kind}/input`, connected}]
    return [{kind, connected, ...type}, ...input]
  })

const parseMacAddress = (entry: PrlEntry): string =>
  hardwareDevices(entry).find(({kind, device}) => /^net\d+$/.test(kind) && device.mac !== undefined)?.device.mac ?? ''

// prlctl list does not show the guest SMBIOS UUID. Task 2 Step 7 measured that it equals <SourceVmUuid> in config.pvs.
function parseSmbiosUuid(configPvs: string): string {
  const match = /<SourceVmUuid>\{?([0-9a-fA-F-]{36})\}?<\/SourceVmUuid>/.exec(configPvs)
  if (match?.[1] === undefined) throw new VmError('config.pvs has no <SourceVmUuid>, so the SMBIOS UUID is unknown', EXIT.unavailable)
  return match[1].toLowerCase()
}

// Expects the output of `prlctl list -i --json <uuid>` and the text of that VM's config.pvs.
export function parsePrlSharing(json: string, configPvs: string): PrlSharing {
  const entries = parseEntries(json)
  const [entry] = entries
  if (entry === undefined || entries.length !== 1) throw new VmError(`prlctl list -i returned ${entries.length} VMs, expected 1`, EXIT.unavailable)
  return {
    hostShares: parseHostShares(entry),
    switches: parseSwitches(entry),
    devices: parseDevices(entry),
    macAddress: parseMacAddress(entry),
    smbiosUuid: parseSmbiosUuid(configPvs),
    smbiosSerial: entry['SMBIOS settings']?.['System serial number'] ?? ''
  }
}

const SWITCH_FLAGS: Readonly<Record<string, string>> = {
  'Print Management/Synchronize with host printers': 'sync-host-printers',
  'Print Management/Synchronize default printer': 'sync-default-printer',
  'Print Management/Show host printer UI': 'show-host-printer-ui',
  'USB and Bluetooth/Automatic sharing cameras': 'auto-share-camera',
  'USB and Bluetooth/Automatic sharing smart cards': 'auto-share-smart-card',
  'USB and Bluetooth/Automatic sharing gamepads': 'auto-share-gamepad',
  'USB and Bluetooth/Support USB 3.0': 'support-usb30',
  'Guest Shared Folders/enabled': 'shf-guest',
  'Shared Profile/enabled': 'shared-profile',
  'Shared Applications/Host-to-guest apps sharing': 'sh-app-host-to-guest',
  'Shared Applications/Guest-to-host apps sharing': 'sh-app-guest-to-host',
  'Shared Applications/Show guest apps folder in Dock': 'show-guest-app-folder-in-dock',
  'Shared Applications/Bounce dock icon when app flashes': 'bounce-dock-icon-when-app-flashes',
  'SmartMount/enabled': 'smart-mount',
  'Miscellaneous Sharing/Shared clipboard mode': 'shared-clipboard',
  'Miscellaneous Sharing/Shared cloud': 'shared-cloud',
  'Advanced/VM hostname synchronization': 'sync-vm-hostname',
  'Advanced/Public SSH keys synchronization': 'sync-ssh-ids',
  'Advanced/Show developer tools': 'show-dev-tools',
  'Advanced/Swipe from edges': 'swipe-from-edges',
  'Advanced/Share host location': 'share-host-location',
  'Advanced/Rosetta Linux': 'rosetta-linux'
}

// The fake calls this too, so a switch the real prlctl cannot set is refused the same way in tests.
export function switchFlag(name: string, on: boolean): {flag: string; value: string} {
  if (name === 'Host defined sharing' && !on) return {flag: 'shf-host-defined', value: 'off'}
  const flag = Object.hasOwn(SWITCH_FLAGS, name) ? SWITCH_FLAGS[name] : undefined
  if (flag === undefined) throw new VmError(`no prlctl set flag turns the switch "${name}" ${on ? 'on' : 'off'}`, EXIT.software)
  return {flag, value: on ? 'on' : 'off'}
}

const EXEC_ARGV_LIMIT_BYTES = 1024

export function boundedExecArgv(argv: readonly string[]): readonly string[] {
  const bytes = new TextEncoder().encode(argv.join(' ')).length
  if (bytes > EXEC_ARGV_LIMIT_BYTES) throw new VmError(`prlctl exec argv is ${bytes} bytes, over the ${EXEC_ARGV_LIMIT_BYTES}-byte limit`, EXIT.software)
  return argv
}

function setArgs(change: PrlChange): string[] {
  switch (change.kind) {
    case 'name':
      return ['--name', change.name]
    case 'description':
      return ['--description', change.text]
    case 'mac-address':
      return ['--device-set', 'net0', '--mac', change.mac]
    case 'share-add':
      return ['--shf-host-add', change.name, '--path', change.path, '--mode', 'rw']
    case 'share-remove':
      return ['--shf-host-del', change.name]
    case 'switch': {
      const {flag, value} = switchFlag(change.switch, change.on)
      return [`--${flag}`, value]
    }
    case 'device':
      return [change.connected ? '--device-connect' : '--device-disconnect', change.device]
  }
}

const STOP_FLAGS: Readonly<Record<PrlStopMode, readonly string[]>> = {kill: ['--kill'], 'drop-state': ['--drop-state'], graceful: []}
const userArgs = (user: PrlUser): string[] => (user === 'desktop' ? ['--current-user'] : [])
// Parallels key codes follow X11 key codes: 42 typed "g" in Task 2. 50 is the left Shift key, which types nothing.
const WAKE_KEY = '50'

const encoder = new TextEncoder()
// Bun reports a process that a signal ended as 128 plus the signal number. 143 is SIGTERM.
export const ABORTED_EXIT_CODE = 143

const unavailable = (message: string, cause?: unknown) => new VmError(message, EXIT.unavailable, cause === undefined ? undefined : {cause})
const overBound = (verb: string, timeoutMs: number) => unavailable(`prlctl ${verb} ran longer than its ${timeoutMs / 1000} s bound, so vm killed it`)

function boundedRun(runner: Runner, args: readonly string[], timeoutMs: number, stdin?: Uint8Array): RunResult {
  const options: RunOptions = {timeoutMs, ...(stdin === undefined ? {} : {stdin})}
  const result = (() => {
    try {
      return runner(['prlctl', ...args], options)
    } catch (error) {
      throw unavailable(`prlctl could not start: ${errorText(error)}`, error)
    }
  })()
  if (result.timedOut === true) throw overBound(args[0] ?? '', timeoutMs)
  return result
}

function checkedRun(runner: Runner, args: readonly string[]): string {
  const result = boundedRun(runner, args, PRLCTL_TIMEOUT_MS)
  if (result.code !== 0) throw unavailable(`prlctl ${args[0] ?? ''} failed: ${result.stderr.trim() || `exit ${result.code}`}`)
  return result.stdout
}

function readConfigPvs(home: string): string {
  const path = join(home, 'config.pvs')
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    throw unavailable(`could not read ${path}: ${errorText(error)}`, error)
  }
}

const execArgs = (uuid: string, user: PrlUser, argv: readonly string[]) => ['exec', uuid, ...userArgs(user), ...boundedExecArgv(argv)]

function spawnPrlctl<Stdin extends 'pipe' | 'ignore' | Uint8Array>(args: readonly string[], stdin: Stdin, stderr: 'pipe' | 'ignore', signal?: AbortSignal) {
  try {
    return Bun.spawn(['prlctl', ...args], {stdin, stdout: 'pipe', stderr, ...(signal === undefined ? {} : {signal})})
  } catch (error) {
    throw unavailable(`prlctl could not start: ${errorText(error)}`, error)
  }
}

// The async exec cannot use the synchronous Runner without blocking the event loop, so it keeps its own bound.
async function execAsync(uuid: string, user: PrlUser, argv: readonly string[], stdin?: Uint8Array): Promise<PrlExecResult> {
  const child = spawnPrlctl(execArgs(uuid, user, argv), stdin ?? 'ignore', 'pipe')
  const expiry = {passed: false}
  const timer = setTimeout(() => {
    expiry.passed = true
    child.kill('SIGKILL')
  }, PRLCTL_EXEC_TIMEOUT_MS)
  try {
    const [stdout, stderr, hostCode] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited])
    if (expiry.passed) throw overBound('exec', PRLCTL_EXEC_TIMEOUT_MS)
    return {hostCode, stdout: new Uint8Array(stdout), stderr}
  } finally {
    clearTimeout(timer)
  }
}

// The relay is long-lived, so it has no time bound. The caller ends it with stdin.end() or the abort signal.
// stderr is ignored: an unread stderr pipe would stall prlctl once it fills.
function execDuplex(uuid: string, argv: readonly string[], signal?: AbortSignal): PrlExecStream {
  const child = spawnPrlctl(execArgs(uuid, 'system', argv), 'pipe', 'ignore', signal)
  const stdin: IByteSink = {
    write: bytes => {
      child.stdin.write(bytes)
      void child.stdin.flush()
    },
    end: () => void child.stdin.end()
  }
  return {stdin, stdout: child.stdout, exited: child.exited}
}

export function createRealPrlctl(runner: Runner = run): IPrlctl {
  const prlctl = (...args: string[]) => checkedRun(runner, args)
  const listAll = () => parsePrlList(prlctl('list', '-a', '--info', '--json'))

  const readSharing = (uuid: string): PrlSharing => {
    const json = prlctl('list', '-i', '--json', uuid)
    const [vm] = parsePrlList(json)
    if (vm === undefined) throw unavailable(`prlctl list -i returned no VM for ${uuid}`)
    return parsePrlSharing(json, readConfigPvs(vm.home))
  }

  const registerBundle = (bundlePath: string): string => {
    prlctl('register', bundlePath)
    const home = withoutTrailingSlash(bundlePath)
    const registered = listAll().find(vm => vm.home === home)
    if (registered === undefined) throw unavailable(`prlctl register ${bundlePath} succeeded, but no listed VM has that home, so the bundle stays registered`)
    return registered.uuid
  }

  const execBlocking = (uuid: string, user: PrlUser, argv: readonly string[], stdin?: Uint8Array): PrlExecResult => {
    const result = boundedRun(runner, execArgs(uuid, user, argv), PRLCTL_EXEC_TIMEOUT_MS, stdin)
    return {hostCode: result.code, stdout: result.stdoutBytes ?? encoder.encode(result.stdout), stderr: result.stderr}
  }

  return {
    list: listAll,
    sharing: readSharing,
    register: registerBundle,
    set: (uuid, change) => void prlctl('set', uuid, ...setArgs(change)),
    resume: uuid => void prlctl('resume', uuid),
    start: (uuid, window) => {
      prlctl('set', uuid, '--startup-view', window ? 'window' : 'headless')
      prlctl('start', uuid)
    },
    suspend: uuid => void prlctl('suspend', uuid),
    // stop returns what prlctl returns: `stop --kill` on a suspended VM exits 0 and leaves it suspended (Task 2). Callers read the state back.
    stop: (uuid, mode) => void prlctl('stop', uuid, ...STOP_FLAGS[mode]),
    unregisterAndDelete: uuid => void prlctl('delete', uuid),
    exec: execAsync,
    execSync: execBlocking,
    execStream: (uuid, _user, argv, signal) => execDuplex(uuid, argv, signal),
    capture: (uuid, pngPath) => void prlctl('capture', uuid, '--file', pngPath),
    wakeDisplay: uuid => void prlctl('send-key-event', uuid, '--key', WAKE_KEY)
  }
}

export const realPrlctl: IPrlctl = createRealPrlctl()
