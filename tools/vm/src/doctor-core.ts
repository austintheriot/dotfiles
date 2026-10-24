import {DISK, type WinCapacity} from './admission'
import {EXIT} from './config'
import {isCurrentAge, markerAgeDays} from './image/plan'
import {MAC_STEPS, type BaseImageState, type StepPolicy} from './image/steps'
import {MAC_BASE, notEnabledReason, type PlatformName} from './naming'
import type {ProfileStatus} from './profile-core'
import type {VmState} from './vm-types'

export const MIN_BUN = '1.2.0'
export const MIN_PARALLELS = '27.0.3'

export type MacHostFacts = {
  arch: string
  bunVersion: string
  tartVersion: string | undefined
  softnet: {owner: string; setuid: boolean} | undefined
  ffmpeg: boolean
  ffprobe: boolean
  ffmpegVersionOutput: string | undefined
  ffprobeVersionOutput: string | undefined
  chrome: boolean
  baseImage: boolean
  onPath: boolean
  image: BaseImageState
  sessionStored: boolean
}

// Doctor queries only a running base. not-running and busy mean it did not query: the base was not running, or an image step
// held the base lock. unknown means it queried a running base and got no answer.
export type WinActivation = 'activated' | 'not-activated' | 'unknown' | 'busy' | 'not-running'

// not-pinned means the build pins no loopback driver, so no base can hold one.
export type WinBaseFacts = {
  slot: number
  exists: boolean
  state: VmState
  suspendedDays: number | undefined
  activation: WinActivation
  isolation: {ok: true} | {ok: false; enabled: string[]}
  loopbackDriver: 'present' | 'missing' | 'not-pinned'
}

// Why vm cannot confirm the pf rules. no-root: this process cannot read pf. not-loaded: pf answered, and the rules are
// not there or not current.
export type NetworkStatus = {ready: true} | {ready: false; cause: 'no-root' | 'not-loaded'; reason: string}

// A source that failed to read carries its error, so one failed row names the cause and no row guesses a value.
export type Readable<Value> = Value | {error: string}

export type WinHostFacts = {
  parallels: Readable<{version: string; edition: 'pro' | 'business' | 'standard' | 'missing'}>
  bases: Readable<readonly WinBaseFacts[]>
  capacity: WinCapacity
  network: Readable<NetworkStatus>
  tools: Readable<{built: boolean; stale: boolean}>
}

const failedRead = <Value extends object | boolean>(value: Readable<Value>): value is {error: string} => typeof value === 'object' && 'error' in value

export type PlatformFacts = {platform: 'mac'; facts: MacHostFacts} | {platform: 'win'; facts: WinHostFacts}

export type DoctorFacts = {
  enabled: readonly PlatformName[]
  requested?: PlatformName
  perPlatform: Partial<Record<PlatformName, PlatformFacts>>
  // Why this host cannot run an enabled platform, such as a missing hypervisor.
  unavailable: Partial<Record<PlatformName, string>>
  profile: ProfileStatus
  disk: {freeBytes: number} | {error: string}
  legacy: {bareVms: readonly string[]; bareLeases: readonly string[]}
  snapshots: {names: readonly string[]} | {error: string}
}

// A failed row carries the exit code vm doctor returns for it, so a failed row without a code does not type-check.
export type Check = {name: string; detail: string; fix: string} & ({ok: true} | {ok: false; exit: number})

export type FfmpegVersion = {ok: true; version: string; major: number} | {ok: false; firstLine: string}
const FFMPEG_VERSION = /^\S+ version (n?(\d+)\.\d+\S*)/
// video/render.ts passes the filter graph with -/filter_complex, which ffmpeg added in 7.0.
const MIN_FFMPEG_MAJOR = 7

// A release prints "ffmpeg version 7.1.1", a git describe build "n7.0-2-gabc". A master build "N-112345-g..." has no release number.
export function ffmpegVersionDecision(output: string): FfmpegVersion {
  const firstLine = output.split('\n')[0] ?? ''
  const match = FFMPEG_VERSION.exec(firstLine)
  const version = match?.[1]
  const major = Number.parseInt(match?.[2] ?? '', 10)
  return version === undefined || !Number.isFinite(major) ? {ok: false, firstLine} : {ok: true, version, major}
}

type ToolVersion = {ok: true; text: string} | {ok: false; detail: string}

function toolVersion(tool: 'ffmpeg' | 'ffprobe', output: string | undefined): ToolVersion {
  if (output === undefined) return {ok: false, detail: `${tool} -version printed nothing, or ${tool} is not installed`}
  const decision = ffmpegVersionDecision(output)
  if (!decision.ok) return {ok: false, detail: `could not read the ${tool} version from: ${decision.firstLine}`}
  if (decision.major < MIN_FFMPEG_MAJOR) return {ok: false, detail: `found ${tool} ${decision.version}, and the video editor needs ${MIN_FFMPEG_MAJOR}.0 or later for -/filter_complex`}
  return {ok: true, text: `${tool} ${decision.version}`}
}

function ffmpegVersionCheck(facts: MacHostFacts): Check {
  const versions = [toolVersion('ffmpeg', facts.ffmpegVersionOutput), toolVersion('ffprobe', facts.ffprobeVersionOutput)]
  const failed = versions.find(version => !version.ok)
  const detail = failed !== undefined && !failed.ok ? failed.detail : versions.map(version => (version.ok ? version.text : '')).join(', ')
  return check(`ffmpeg ${MIN_FFMPEG_MAJOR}.0 or later`, failed === undefined, detail, 'brew upgrade ffmpeg', EXIT.unavailable)
}

export function bunTooOld(version: string, minimum: string): boolean {
  const parts = (text: string) => text.split('.').map(part => Number.parseInt(part, 10) || 0)
  const [have, need] = [parts(version), parts(minimum)]
  const index = need.findIndex((value, position) => (have[position] ?? 0) !== value)
  return index !== -1 && (have[index] ?? 0) < (need[index] ?? 0)
}

const check = (name: string, ok: boolean, detail: string, fix: string, exit: number): Check => (ok ? {name, ok, detail, fix} : {name, ok, detail, fix, exit})

const DOCTOR_STEPS: readonly string[] = ['provision', 'grant', 'approve', 'signin']

function stepCheck(policy: StepPolicy, image: BaseImageState, now: Date, name: string = `image ${policy.step}`): Check {
  const {step, maxAgeDays} = policy
  const marker = image.steps[step]
  const fix = `vm image ${step} mac`
  if (marker === undefined) return check(name, false, 'not done', fix, EXIT.noInput)
  const age = markerAgeDays(marker.at, now)
  if (maxAgeDays !== undefined && !isCurrentAge(age, maxAgeDays))
    return check(name, false, Number.isFinite(age) ? `done ${Math.floor(age)} days ago, and the step lapses after ${maxAgeDays}` : `done at an unreadable date: ${marker.at}`, fix, EXIT.noInput)
  return check(name, true, `done ${marker.at}`, fix, EXIT.noInput)
}

const GIGABYTE = 1024 ** 3
const gigabytes = (bytes: number): string => `${(bytes / GIGABYTE).toFixed(1)} GB`

function macStepPolicy(step: string): StepPolicy {
  const policy = MAC_STEPS.find(candidate => candidate.step === step)
  if (policy === undefined) throw new Error(`MAC_STEPS has no ${step} step, and vm doctor reads its marker`)
  return policy
}

const AUDIO_POLICY = macStepPolicy('audio')

function diskCheck(disk: DoctorFacts['disk']): Check {
  if ('error' in disk) return check('free disk', false, `could not read the free disk space: ${disk.error}`, 'make the home volume readable, then run vm doctor again', EXIT.unavailable)
  return check('free disk', disk.freeBytes > DISK.thresholdBytes, `${gigabytes(disk.freeBytes)} free (vm up needs more than ${gigabytes(DISK.thresholdBytes)})`, 'free disk space', EXIT.ioErr)
}

function macChecks(facts: MacHostFacts, now: Date): Check[] {
  const softnetReady = facts.softnet?.owner === 'root' && facts.softnet.setuid
  return [
    check('Apple silicon', facts.arch === 'arm64', facts.arch, 'Tart runs macOS guests only on Apple silicon', EXIT.unavailable),
    check('bun', !bunTooOld(facts.bunVersion, MIN_BUN), `${facts.bunVersion} (needs ${MIN_BUN} or later)`, 'bun upgrade', EXIT.unavailable),
    check('tart', facts.tartVersion !== undefined, facts.tartVersion ?? 'not found', 'brew install cirruslabs/cli/tart', EXIT.unavailable),
    check(
      'softnet',
      softnetReady,
      facts.softnet ? `owner ${facts.softnet.owner}, setuid ${facts.softnet.setuid ? 'on' : 'off'}` : 'not found',
      'setup/install-softnet.sh (asks for your sudo password once)',
      EXIT.unavailable
    ),
    check('ffmpeg', facts.ffmpeg && facts.ffprobe, facts.ffmpeg && facts.ffprobe ? 'found' : 'ffmpeg or ffprobe not found', 'brew install ffmpeg', EXIT.unavailable),
    ffmpegVersionCheck(facts),
    check('Google Chrome', facts.chrome, facts.chrome ? 'found' : 'not found', 'install Google Chrome: the video editor draws its overlays with it', EXIT.unavailable),
    check('base image', facts.baseImage, facts.baseImage ? MAC_BASE : `${MAC_BASE} not found`, 'vm image build mac (see setup/README.md)', EXIT.noInput),
    ...MAC_STEPS.filter(policy => DOCTOR_STEPS.includes(policy.step)).map(policy => stepCheck(policy, facts.image, now)),
    stepCheck(AUDIO_POLICY, facts.image, now, 'loopback driver in base'),
    googleSessionCheck(facts),
    check('vm on PATH', facts.onPath, facts.onPath ? 'found' : 'not found', './install.sh', EXIT.unavailable)
  ]
}

function parallelsChecks(parallels: Extract<WinHostFacts['parallels'], {version: string}>): Check[] {
  const missing = parallels.edition === 'missing'
  const upgrade = `upgrade to Parallels Desktop Pro or Business ${MIN_PARALLELS} or later (the Standard edition has no prlctl automation)`
  return [
    check('Parallels version', !missing && !bunTooOld(parallels.version, MIN_PARALLELS), missing ? 'Parallels Desktop not found' : `${parallels.version} (needs ${MIN_PARALLELS} or later)`, `upgrade Parallels Desktop to ${MIN_PARALLELS} or later`, EXIT.unavailable),
    check('Parallels edition', parallels.edition === 'pro' || parallels.edition === 'business', missing ? 'Parallels Desktop not found' : parallels.edition, upgrade, EXIT.unavailable)
  ]
}

const ACTIVATION_DETAIL: Record<WinActivation, string> = {
  activated: 'activated',
  'not-activated': 'not activated',
  unknown: 'could not read the activation state',
  busy: 'not checked: an image step holds the base',
  'not-running': 'not checked: base not running'
}

function activationCheck(base: WinBaseFacts, capacity: WinCapacity): Check {
  const name = `activation of win base ${base.slot}`
  const detail = ACTIVATION_DETAIL[base.activation]
  const fix = 'activate Windows in the base by hand, then run vm doctor again'
  if (capacity.kind === 'unlicensed') return {name, ok: true, detail: `${detail} (the profile has no Windows licenses, so vm runs unlicensed)`, fix}
  if (base.activation === 'busy') return {name, ok: true, detail, fix: 'run vm doctor again when the image step finishes'}
  if (base.activation === 'not-running') return {name, ok: true, detail, fix: 'start the base, then run vm doctor again'}
  return check(name, base.activation === 'activated', detail, fix, EXIT.noInput)
}

function loopbackCheck(base: WinBaseFacts): Check {
  const name = `loopback driver in win base ${base.slot}`
  const fix = 'vm image audio win'
  if (base.loopbackDriver === 'not-pinned') return {name, ok: true, detail: 'no loopback driver is chosen yet, so --mic loopback has no device to use', fix}
  return check(name, base.loopbackDriver === 'present', base.loopbackDriver === 'present' ? 'installed' : 'the audio step has not installed the driver', fix, EXIT.noInput)
}

function winBaseChecks(base: WinBaseFacts, capacity: WinCapacity): Check[] {
  const name = `win base ${base.slot}`
  if (!base.exists) return [check(name, false, 'not found', 'vm image build win', EXIT.noInput)]
  const age = base.state === 'suspended' && base.suspendedDays !== undefined ? `, suspended ${base.suspendedDays} days` : ''
  return [
    {name, ok: true, detail: `${base.state}${age}`, fix: 'vm image build win'},
    check(`isolation of ${name}`, base.isolation.ok, base.isolation.ok ? 'no host sharing is on' : `on: ${base.isolation.enabled.join(', ')}`, 'vm image build win', EXIT.config),
    activationCheck(base, capacity),
    loopbackCheck(base)
  ]
}

// vm setup network loads the rules as root, but a normal-user vm still cannot read them, so naming it here would loop.
const NO_ROOT_FIX = 'none yet: the network status service that reads pf as root is pending, and vm up win exits 78 until it exists'

const networkCheck = (network: NetworkStatus): Check =>
  network.ready
    ? {name: 'pf anchor', ok: true, detail: 'loaded for this host', fix: 'vm setup network'}
    : check('pf anchor', false, network.reason, network.cause === 'no-root' ? NO_ROOT_FIX : 'vm setup network', EXIT.unavailable)

const readError = (name: string, what: string, error: string): Check => check(name, false, `could not read ${what}: ${error}`, 'fix the error, then run vm doctor again', EXIT.unavailable)

export function winChecks(facts: WinHostFacts): Check[] {
  const {parallels, network, tools, bases} = facts
  return [
    ...(failedRead(parallels) ? [readError('Parallels', 'the Parallels version and edition', parallels.error)] : parallelsChecks(parallels)),
    failedRead(network) ? readError('pf anchor', 'the pf anchor', network.error) : networkCheck(network),
    failedRead(tools)
      ? readError('guest tools', 'the guest tools state', tools.error)
      : check('guest tools', tools.built && !tools.stale, !tools.built ? 'not built' : tools.stale ? 'built from older sources' : 'built', 'vm image build win', EXIT.noInput),
    ...(failedRead(bases) ? [readError('win bases', 'the list of VMs from prlctl', bases.error)] : bases.flatMap(base => winBaseChecks(base, facts.capacity)))
  ]
}

function platformChecks(name: PlatformName, facts: PlatformFacts | undefined, unavailable: string | undefined, now: Date): Check[] {
  if (facts?.platform === 'mac') return macChecks(facts.facts, now)
  if (facts?.platform === 'win') return winChecks(facts.facts)
  return [check(name, false, unavailable ?? `vm built no ${name} platform`, 'install what the detail names, then run vm doctor again', EXIT.unavailable)]
}

function legacyChecks(legacy: DoctorFacts['legacy']): Check[] {
  if (legacy.bareVms.length === 0 && legacy.bareLeases.length === 0) return []
  const parts = [
    ...(legacy.bareVms.length === 0 ? [] : [`VMs: ${legacy.bareVms.join(', ')}`]),
    ...(legacy.bareLeases.length === 0 ? [] : [`leases: ${legacy.bareLeases.join(', ')}`])
  ]
  return [{name: 'bare names left', ok: true, detail: `${parts.join('; ')}. The bare-name compatibility code can go when none are left`, fix: 'stop or delete the bare VMs, and remove the bare lease files'}]
}

const SNAPSHOT_PREFIX = 'com.apple.TimeMachine.'

export const parseLocalSnapshots = (listing: string): string[] =>
  listing
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith(SNAPSHOT_PREFIX))

// A deleted clone frees no space while a local snapshot still holds its blocks. The row informs and never fails, because
// macOS can deny the query and the snapshots expire on their own.
function snapshotCheck(snapshots: DoctorFacts['snapshots']): Check {
  const fix = 'tmutil deletelocalsnapshots <date>'
  if ('error' in snapshots) return {name: 'local snapshots', ok: true, detail: `could not list the local Time Machine snapshots: ${snapshots.error}`, fix}
  if (snapshots.names.length === 0) return {name: 'local snapshots', ok: true, detail: 'none', fix}
  return {name: 'local snapshots', ok: true, detail: `${snapshots.names.length} local Time Machine snapshots can hold the disk blocks of deleted clones: ${snapshots.names.join(', ')}`, fix}
}

export function diagnose(facts: DoctorFacts, now: Date): Check[] {
  const {requested} = facts
  if (requested !== undefined && !facts.enabled.includes(requested))
    return [check(requested, false, refusalDetail(requested, facts.profile), `enable ${requested} in the profile: see "Project profile" in the README`, EXIT.config)]
  const checked = requested === undefined ? facts.enabled : [requested]
  return [
    profileCheck(facts.profile),
    ...checked.flatMap(name => platformChecks(name, facts.perPlatform[name], facts.unavailable[name], now)),
    diskCheck(facts.disk),
    snapshotCheck(facts.snapshots),
    ...legacyChecks(facts.legacy)
  ]
}

const refusalDetail = (name: PlatformName, profile: ProfileStatus): string =>
  profile.kind === 'invalid' ? `the vm profile ${profile.path} is invalid: ${profile.reason}` : notEnabledReason(name)

function profileCheck(profile: ProfileStatus): Check {
  const fix = 'fix the profile: see "Project profile" in the README'
  if (profile.kind === 'invalid') return check('profile', false, `${profile.path} is invalid: ${profile.reason}`, fix, EXIT.config)
  if (profile.kind === 'defaults') return check('profile', true, `no ${profile.path}, so vm copies the whole checkout and adds no project setup`, fix, EXIT.config)
  return check('profile', true, profile.path, fix, EXIT.config)
}

function googleSessionCheck(facts: MacHostFacts): Check {
  const google = facts.image.google
  const detail = google === undefined ? 'never checked' : `${google.state}, checked ${google.at}`
  const stored = facts.sessionStored ? '' : ', no sealed session on the host'
  return check('Google session', google?.state === 'signed-in' && facts.sessionStored, `${detail}${stored}`, 'vm image signin mac', EXIT.noInput)
}
