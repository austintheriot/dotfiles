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

// The prlctl exec flake, in a GetRetCode and a GetResult form, measured in 20b and on clones (2026-10-27). It can come
// before or after the guest command ran, so only an idempotent command may be asked again.
export const EXEC_FLAKE = /PrlJob_Get(RetCode|Result): Invalid argument/
export type PrlExecResult = {hostCode: number; stdout: Uint8Array; stderr: string}
export interface IByteSink {
  // A promise resolves once the bytes have left vm's own buffer, so a caller can wait before it reads more input.
  write(bytes: Uint8Array): void | Promise<void>
  end(): void
}
// stderr resolves to the last STDERR_TAIL_BYTES of the guest's stderr once it closes.
export type PrlExecStream = {stdin: IByteSink; stdout: ReadableStream<Uint8Array>; stderr: Promise<string>; exited: Promise<number>}
export type PrlChange =
  | {kind: 'name'; name: string}
  | {kind: 'description'; text: string}
  | {kind: 'mac-address'; mac: string}
  | {kind: 'share-add'; name: string; path: string}
  | {kind: 'share-remove'; name: string}
  | {kind: 'switch'; switch: string; on: boolean}
  | {kind: 'device'; device: string; connected: boolean}
  | {kind: 'setting'; setting: BaseSetting; on: boolean}
// VM settings the image steps set that grant the guest nothing from the host, so the isolation read-back does not need them.
export type BaseSetting = 'tools-autoupdate' | 'pause-idle' | 'high-resolution'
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
const DeviceFields = z.record(z.unknown())
const PRL_STATES = new Map<string, PrlState>([
  ['stopped', 'stopped'],
  ['running', 'running'],
  ['suspended', 'suspended'],
  ['paused', 'paused']
])

// Deny by default: the parser walks every field of the read-back, Hardware included, so a switch that a later Parallels adds
// in any section, at any depth, or with any value is reported. A leaf is off only when its value is an explicit off value.
// Only these fields stay out: scalar identity fields, the fields the share and device checks read, and the excluded paths.
const IDENTITY_FIELDS = new Set(['ID', 'Name', 'Description', 'Type', 'State', 'OS', 'Template', 'Uptime', 'Home path', 'Home'])
const OFF_VALUES = new Set(['off', 'false', '0', 'disabled', 'none', 'no', ''])
// Each path names a setting measured in Task 11 that shares nothing with the host. In a path, # stands for any index.
export const NOT_SHARING: Readonly<Record<string, string>> = {
  'BIOS type': 'the guest firmware type, read only',
  'Boot order': 'the guest boot device order',
  'Coherence/Auto-switch to full screen': 'a window mode on the host screen, no data crosses',
  'EFI Secure boot': 'guest firmware signature checks',
  'Fullscreen/Activate spaces on click': 'a host window behavior, no data crosses',
  'Fullscreen/Gamma control': 'lets the guest set the display gamma of its own window, no data crosses',
  'Fullscreen/Scale view mode': 'how the guest window scales on the host screen',
  'GuestTools/state': 'reports whether the guest tools are installed, read only',
  'GuestTools/version': 'reports the guest tools version, read only',
  'Modality/Capture mouse clicks': 'a host window behavior, no data crosses',
  'Modality/Opacity (percentage)': 'the guest window opacity on the host screen',
  'Modality/Show on all spaces ': 'a host window behavior, no data crosses (the trailing space is in the Parallels key)',
  'Modality/Stay on top': 'a host window behavior, no data crosses',
  'Mouse and Keyboard/Keyboard optimization mode': 'how host key presses reach the guest window, which they do anyway',
  'Mouse and Keyboard/Smart mouse optimized for games': 'how host pointer moves reach the guest window, which they do anyway',
  'Mouse and Keyboard/Smooth scrolling': 'how host scroll events reach the guest window, which they do anyway',
  'Network/ipAddresses/#/ip': 'reports a guest IP address, read only',
  'Network/ipAddresses/#/type': 'reports a guest IP address family, read only',
  'Optimization/Adaptive hypervisor': 'host CPU scheduling for the VM',
  'Optimization/Disabled Windows logo': 'hides the Windows logo at guest boot',
  'Optimization/Faster virtual machine': 'host resource priority for the VM',
  'Optimization/Hypervisor type': 'reports the hypervisor in use, read only',
  'Optimization/Show battery status': 'shows the host battery level in the guest, which tells the guest nothing about the user',
  'Security/TPM enabled': 'a virtual TPM inside the VM bundle, no host TPM access',
  'Security/TPM type': 'the virtual TPM interface type',
  'Startup and Shutdown/Autostop': 'what the VM does when the host shuts down',
  'Startup and Shutdown/On shutdown': 'what the window does when the guest shuts down',
  'Startup and Shutdown/On window close': 'what the VM does when its window closes',
  'Startup and Shutdown/Startup view': 'the window mode at start, vm sets it on every start',
  'Time Synchronization/enabled': 'the guest clock needs it, and Task 8 steps the clock through it',
  'Time Synchronization/Interval (in seconds)': 'how often the guest clock syncs',
  'Time Synchronization/Timezone synchronization disabled':
    'inverted polarity: off means the host timezone IS synced to the guest, which tells the guest the host timezone only',
  'Hardware/cdrom#/image': 'the VM disk image the virtual drive reads, the cdrom device check covers the drive',
  'Hardware/cdrom#/port': 'the virtual bus port of the drive',
  'Hardware/cpu/VT-x': 'nested virtualization inside the VM',
  'Hardware/cpu/accl': 'the CPU acceleration level for the VM',
  'Hardware/cpu/auto': 'automatic CPU count for the VM',
  'Hardware/cpu/cpus': 'the virtual CPU count',
  'Hardware/cpu/mode': 'the virtual CPU architecture',
  'Hardware/cpu/type': 'the virtual CPU type',
  'Hardware/hdd#/image': 'the VM disk image inside the bundle',
  'Hardware/hdd#/online-compact': 'host-side compaction of the VM disk image',
  'Hardware/hdd#/port': 'the virtual bus port of the disk',
  'Hardware/hdd#/size': 'the virtual disk size',
  'Hardware/hdd#/type': 'the virtual disk allocation type',
  'Hardware/memory/auto': 'automatic memory size for the VM',
  'Hardware/memory/size': 'the guest memory size',
  'Hardware/memory_quota/auto': 'automatic host memory quota for the VM',
  'Hardware/net#/card': 'the virtual network card model',
  'Hardware/net#/mac': 'the guest MAC address, vm sets it',
  'Hardware/net#/type': 'read by the device check, which refuses every type but shared',
  'Hardware/sound#/mixer': 'read by the device check as the host microphone entry <kind>/input',
  'Hardware/sound#/output': 'guest audio plays on the host speakers, output only, no host data enters the guest',
  'Hardware/video/3d-acceleration': 'guest GPU acceleration',
  'Hardware/video/adapter-type': 'the virtual display adapter model',
  'Hardware/video/automatic-video-memory': 'automatic video memory size',
  'Hardware/video/high-resolution': 'Retina resolution for the guest window',
  'Hardware/video/high-resolution-in-guest': 'Retina resolution inside the guest',
  'Hardware/video/native-scaling-in-guest': 'display scaling inside the guest',
  'Hardware/video/size': 'the video memory size',
  'Hardware/video/vertical-sync': 'display vertical sync'
}
// The device check reads enabled and state for every device kind, so they are not switches.
const DEVICE_STATE_FIELDS = new Set(['enabled', 'state'])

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
// Parallels lets two VMs share a name, so a lookup by name refuses a duplicate and never picks one of them.
export function vmNamed(vms: readonly PrlVm[], name: string): PrlVm | undefined {
  const matches = vms.filter(vm => vm.name === name)
  if (matches.length > 1) throw unavailable(`Parallels lists ${matches.length} VMs named ${name}, so vm cannot tell which one to use`)
  return matches[0]
}

export const parsePrlList = (json: string): PrlVm[] => parseEntries(json).map(toVm)

function switchValue(value: unknown): boolean {
  if (value === null) return false
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return !OFF_VALUES.has(value.trim().toLowerCase())
  return true
}

function exclusionKey(path: string): string {
  const segments = path.split('/')
  const device = (segment: string, index: number) => (segments[0] === 'Hardware' && index === 1 ? segment.replace(/\d+$/, '#') : segment)
  return segments.map((segment, index) => (/^\d+$/.test(segment) ? '#' : device(segment, index))).join('/')
}

function isExcluded(path: string): boolean {
  const segments = path.split('/')
  const deviceState = segments[0] === 'Hardware' && segments.length === 3 && DEVICE_STATE_FIELDS.has(segments[2] ?? '')
  return deviceState || Object.hasOwn(NOT_SHARING, exclusionKey(path))
}

const isShare = (path: string, value: unknown) => path.startsWith('Host Shared Folders/') && HostShare.safeParse(value).success

function fieldSwitches(path: string, value: unknown): [string, boolean][] {
  if (isShare(path, value)) return []
  if (Array.isArray(value)) return value.flatMap((item, index) => fieldSwitches(`${path}/${index}`, item))
  if (typeof value === 'object' && value !== null) return Object.entries(value).flatMap(([key, item]) => fieldSwitches(`${path}/${key}`, item))
  return isExcluded(path) ? [] : [[path, switchValue(value)]]
}

const parseSwitches = (entry: PrlEntry): Record<string, boolean> =>
  Object.fromEntries(
    Object.entries(entry)
      .filter(([key, value]) => !(IDENTITY_FIELDS.has(key) && (typeof value !== 'object' || value === null)))
      .flatMap(([key, value]) => fieldSwitches(key, value))
  )

const parseHostShares = (entry: PrlEntry): PrlSharing['hostShares'] =>
  Object.entries(entry['Host Shared Folders'] ?? {}).flatMap(([name, value]) => {
    const share = HostShare.safeParse(value)
    return share.success ? [{name, path: share.data.path, writable: share.data.mode === 'rw'}] : []
  })

const hardwareDevices = (entry: PrlEntry) =>
  Object.entries(entry.Hardware ?? {}).map(([kind, value]) => {
    const parsed = DeviceFields.safeParse(value)
    return {kind, fields: parsed.success ? parsed.data : undefined}
  })

type DeviceFields = z.infer<typeof DeviceFields>

// A device field that cannot be read counts as connected, so a shape a later Parallels changes is checked, not dropped.
function deviceConnected(fields: DeviceFields | undefined): boolean {
  if (fields === undefined) return true
  const {enabled, state} = fields
  const unreadable = (enabled !== undefined && typeof enabled !== 'boolean') || (state !== undefined && typeof state !== 'string')
  return unreadable || (enabled !== false && state !== 'disconnected')
}

// A sound device's mixer is the host input it records from, so it shows as its own entry: <kind>/input is the host microphone.
function hostInput(kind: string, mixer: unknown, connected: boolean): PrlSharing['devices'] {
  if (mixer === undefined || mixer === '') return []
  return [{kind: `${kind}/input`, connected: typeof mixer === 'string' ? connected : true}]
}

const parseDevices = (entry: PrlEntry): PrlSharing['devices'] =>
  hardwareDevices(entry).flatMap(({kind, fields}) => {
    const connected = deviceConnected(fields)
    const type = /^net\d+$/.test(kind) && typeof fields?.type === 'string' ? {type: fields.type} : {}
    return [{kind, connected, ...type}, ...hostInput(kind, fields?.mixer, connected)]
  })

function parseMacAddress(entry: PrlEntry): string {
  const macs = hardwareDevices(entry).flatMap(({kind, fields}) => (/^net\d+$/.test(kind) && typeof fields?.mac === 'string' ? [fields.mac] : []))
  return macs[0] ?? ''
}

// prlctl list does not show the guest SMBIOS UUID. Task 2 Step 7 measured that it equals <SourceVmUuid> in config.pvs.
function parseSmbiosUuid(configPvs: string): string {
  const match = /<SourceVmUuid>\{?([0-9a-fA-F-]{36})\}?<\/SourceVmUuid>/.exec(configPvs)
  if (match?.[1] === undefined) throw new VmError('config.pvs has no <SourceVmUuid>, so the SMBIOS UUID is unknown', EXIT.unavailable)
  return match[1].toLowerCase()
}

const HOST_DEFINED = 'Host defined sharing'

const pvsHostSharingField = (configPvs: string, field: string): string | undefined =>
  /<HostSharing[\s>][\s\S]*?<\/HostSharing>/.exec(configPvs)?.[0].match(new RegExp(`<${field}>([^<]*)</${field}>`))?.[1]

// Parallels shows Unknown when it registers a copy of a suspended VM that has a host share, and prlctl set refuses a
// suspended VM, so the display cannot be turned Off before resume (20b, 2026-10-27). config.pvs then still shares no Mac
// disk and no home folder, and the guest reached only \\Mac\vm-xfer. Only that config makes Unknown read as off.
function hostDefinedOn(entry: PrlEntry, configPvs: string): boolean {
  const display = entry[HOST_DEFINED]
  const sharesNoHostFolder = ['ShareAllMacDisks', 'ShareUserHomeDir'].every(field => pvsHostSharingField(configPvs, field) === '0')
  return display === 'Unknown' && sharesNoHostFolder ? false : switchValue(display)
}

// Expects the output of `prlctl list -i --json <uuid>` and the text of that VM's config.pvs.
export function parsePrlSharing(json: string, configPvs: string): PrlSharing {
  const entries = parseEntries(json)
  const [entry] = entries
  if (entry === undefined || entries.length !== 1) throw new VmError(`prlctl list -i returned ${entries.length} VMs, expected 1`, EXIT.unavailable)
  return {
    hostShares: parseHostShares(entry),
    switches: {...parseSwitches(entry), [HOST_DEFINED]: hostDefinedOn(entry, configPvs)},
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
    // --device-disconnect refuses a stopped VM. --device-set took both states and a repeat in 20b (2026-10-27).
    case 'device':
      return ['--device-set', change.device, change.connected ? '--connect' : '--disconnect']
    case 'setting': {
      const values = SETTING_VALUES[change.setting]
      return [`--${change.setting}`, change.on ? values.on : values.off]
    }
  }
}

const SETTING_VALUES: Readonly<Record<BaseSetting, {on: string; off: string}>> = {
  'tools-autoupdate': {on: 'yes', off: 'no'},
  'pause-idle': {on: 'on', off: 'off'},
  'high-resolution': {on: 'on', off: 'off'}
}

// Parallels turns gamepad sharing back on at any other config write, on a stopped or a running VM, and the flag in the
// same call keeps it off (20b, 2026-10-27). vm never turns it on, so every write carries the off flag.
const GAMEPAD_FLAG = `--${switchFlag('USB and Bluetooth/Automatic sharing gamepads', false).flag}`
const withGamepadOff = (args: readonly string[]): string[] => (args.includes(GAMEPAD_FLAG) ? [...args] : [...args, GAMEPAD_FLAG, 'off'])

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

function openBundle(runner: Runner, home: string): void {
  const result = runner(['/usr/bin/open', home], {timeoutMs: PRLCTL_TIMEOUT_MS})
  if (result.code !== 0) throw unavailable(`open ${home} failed, so the VM runs without a window: ${result.stderr.trim() || `exit ${result.code}`}`)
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

function spawnPrlctl<Stdin extends 'pipe' | 'ignore' | Uint8Array, Stderr extends 'pipe' | 'ignore'>(args: readonly string[], stdin: Stdin, stderr: Stderr, signal?: AbortSignal) {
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

export const STDERR_TAIL_BYTES = 4096

const tailDecoder = new TextDecoder()
const lastBytes = (bytes: Uint8Array): Uint8Array => (bytes.length > STDERR_TAIL_BYTES ? bytes.slice(bytes.length - STDERR_TAIL_BYTES) : bytes)

export const stderrTail = (text: string): string => tailDecoder.decode(lastBytes(encoder.encode(text)))

// The stream is read to its end, because an unread stderr pipe would stall prlctl once it fills. Only the tail is kept.
async function collectStderrTail(stream: ReadableStream<Uint8Array>): Promise<string> {
  const kept: {bytes: Uint8Array<ArrayBufferLike>} = {bytes: new Uint8Array()}
  for await (const chunk of stream) {
    const joined = new Uint8Array(kept.bytes.length + chunk.length)
    joined.set(kept.bytes, 0)
    joined.set(chunk, kept.bytes.length)
    kept.bytes = lastBytes(joined)
  }
  return tailDecoder.decode(kept.bytes)
}

// The relay is long-lived, so it has no time bound. The caller ends it with stdin.end() or the abort signal.
function execDuplex(uuid: string, argv: readonly string[], signal?: AbortSignal): PrlExecStream {
  const child = spawnPrlctl(execArgs(uuid, 'system', argv), 'pipe', 'pipe', signal)
  const stdin: IByteSink = {
    write: async bytes => {
      child.stdin.write(bytes)
      await child.stdin.flush()
    },
    end: () => void child.stdin.end()
  }
  return {stdin, stdout: child.stdout, stderr: collectStderrTail(child.stderr), exited: child.exited}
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

  const homeOf = (uuid: string): string => {
    const vm = listAll().find(entry => entry.uuid === uuid)
    if (vm === undefined) throw unavailable(`prlctl list returned no VM for ${uuid}, so vm cannot open its window`)
    return vm.home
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
    set: (uuid, change) => void prlctl('set', uuid, ...withGamepadOff(setArgs(change))),
    // The clone copy starts headless, and resume takes no view. After a headless resume, opening the bundle alone showed
    // no window, and the window view set on the running VM and then the open did (20b, 2026-10-27).
    resume: (uuid, window) => {
      prlctl('resume', uuid)
      if (!window) return
      prlctl('set', uuid, ...withGamepadOff(['--startup-view', 'window']))
      openBundle(runner, homeOf(uuid))
    },
    start: (uuid, window) => {
      prlctl('set', uuid, ...withGamepadOff(['--startup-view', window ? 'window' : 'headless']))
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
