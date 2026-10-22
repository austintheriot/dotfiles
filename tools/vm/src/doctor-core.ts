import {DISK} from './admission'
import {EXIT} from './config'
import {isCurrentAge, markerAgeDays} from './image/plan'
import {MAC_STEPS, type BaseImageState, type StepPolicy} from './image/steps'
import {MAC_BASE, notEnabledReason, unavailableReason, type PlatformName} from './naming'
import type {ProfileStatus} from './profile-core'

export const MIN_BUN = '1.2.0'

export type MacHostFacts = {
  arch: string
  bunVersion: string
  tartVersion: string | undefined
  softnet: {owner: string; setuid: boolean} | undefined
  ffmpeg: boolean
  ffprobe: boolean
  chrome: boolean
  baseImage: boolean
  onPath: boolean
  image: BaseImageState
  sessionStored: boolean
}

export type PlatformFacts = {platform: 'mac'; facts: MacHostFacts} | {platform: 'win'; available: false}

export type DoctorFacts = {
  enabled: readonly PlatformName[]
  requested?: PlatformName
  perPlatform: Partial<Record<PlatformName, PlatformFacts>>
  profile: ProfileStatus
  disk: {freeBytes: number} | {error: string}
  legacy: {bareVms: readonly string[]; bareLeases: readonly string[]}
}

// A failed row carries the exit code vm doctor returns for it, so a failed row without a code does not type-check.
export type Check = {name: string; detail: string; fix: string} & ({ok: true} | {ok: false; exit: number})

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
    check('Google Chrome', facts.chrome, facts.chrome ? 'found' : 'not found', 'install Google Chrome: the video editor draws its overlays with it', EXIT.unavailable),
    check('base image', facts.baseImage, facts.baseImage ? MAC_BASE : `${MAC_BASE} not found`, 'vm image build mac (see setup/README.md)', EXIT.noInput),
    ...MAC_STEPS.filter(policy => DOCTOR_STEPS.includes(policy.step)).map(policy => stepCheck(policy, facts.image, now)),
    stepCheck(AUDIO_POLICY, facts.image, now, 'loopback driver in base'),
    googleSessionCheck(facts),
    check('vm on PATH', facts.onPath, facts.onPath ? 'found' : 'not found', './install.sh', EXIT.unavailable)
  ]
}

function platformChecks(name: PlatformName, facts: PlatformFacts | undefined, now: Date): Check[] {
  if (facts?.platform === 'mac') return macChecks(facts.facts, now)
  return [check(name, false, unavailableReason(name), `use a vm build that includes ${name}`, EXIT.unavailable)]
}

function legacyChecks(legacy: DoctorFacts['legacy']): Check[] {
  if (legacy.bareVms.length === 0 && legacy.bareLeases.length === 0) return []
  const parts = [
    ...(legacy.bareVms.length === 0 ? [] : [`VMs: ${legacy.bareVms.join(', ')}`]),
    ...(legacy.bareLeases.length === 0 ? [] : [`leases: ${legacy.bareLeases.join(', ')}`])
  ]
  return [{name: 'bare names left', ok: true, detail: `${parts.join('; ')}. The bare-name compatibility code can go when none are left`, fix: 'stop or delete the bare VMs, and remove the bare lease files'}]
}

export function diagnose(facts: DoctorFacts, now: Date): Check[] {
  const {requested} = facts
  if (requested !== undefined && !facts.enabled.includes(requested))
    return [check(requested, false, refusalDetail(requested, facts.profile), `enable ${requested} in the profile: see "Project profile" in the README`, EXIT.config)]
  const checked = requested === undefined ? facts.enabled : [requested]
  return [
    profileCheck(facts.profile),
    ...checked.flatMap(name => platformChecks(name, facts.perPlatform[name], now)),
    diskCheck(facts.disk),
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
