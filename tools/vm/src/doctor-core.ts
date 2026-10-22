import {isCurrentAge, markerAgeDays} from './image/plan'
import {MAC_STEPS, type BaseImageState, type StepPolicy} from './image/steps'
import {MAC_BASE} from './naming'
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

export type HostFacts = MacHostFacts & {profile: ProfileStatus}

export type Check = {name: string; ok: boolean; detail: string; fix: string}

export function bunTooOld(version: string, minimum: string): boolean {
  const parts = (text: string) => text.split('.').map(part => Number.parseInt(part, 10) || 0)
  const [have, need] = [parts(version), parts(minimum)]
  const index = need.findIndex((value, position) => (have[position] ?? 0) !== value)
  return index !== -1 && (have[index] ?? 0) < (need[index] ?? 0)
}

const check = (name: string, ok: boolean, detail: string, fix: string): Check => ({name, ok, detail, fix})

const DOCTOR_STEPS: readonly string[] = ['provision', 'grant', 'approve', 'signin']

function stepCheck(policy: StepPolicy, facts: HostFacts, now: Date): Check {
  const {step, maxAgeDays} = policy
  const marker = facts.image.steps[step]
  const fix = `vm image ${step} mac`
  if (marker === undefined) return check(`image ${step}`, false, 'not done', fix)
  const age = markerAgeDays(marker.at, now)
  if (maxAgeDays !== undefined && !isCurrentAge(age, maxAgeDays))
    return check(`image ${step}`, false, Number.isFinite(age) ? `done ${Math.floor(age)} days ago, and the step lapses after ${maxAgeDays}` : `done at an unreadable date: ${marker.at}`, fix)
  return check(`image ${step}`, true, `done ${marker.at}`, fix)
}

export function diagnose(facts: HostFacts, now: Date): Check[] {
  const softnetReady = facts.softnet?.owner === 'root' && facts.softnet.setuid
  return [
    check('Apple silicon', facts.arch === 'arm64', facts.arch, 'Tart runs macOS guests only on Apple silicon'),
    profileCheck(facts.profile),
    check('bun', !bunTooOld(facts.bunVersion, MIN_BUN), `${facts.bunVersion} (needs ${MIN_BUN} or later)`, 'bun upgrade'),
    check('tart', facts.tartVersion !== undefined, facts.tartVersion ?? 'not found', 'brew install cirruslabs/cli/tart'),
    check(
      'softnet',
      softnetReady,
      facts.softnet ? `owner ${facts.softnet.owner}, setuid ${facts.softnet.setuid ? 'on' : 'off'}` : 'not found',
      'setup/install-softnet.sh (asks for your sudo password once)'
    ),
    check('ffmpeg', facts.ffmpeg && facts.ffprobe, facts.ffmpeg && facts.ffprobe ? 'found' : 'ffmpeg or ffprobe not found', 'brew install ffmpeg'),
    check('Google Chrome', facts.chrome, facts.chrome ? 'found' : 'not found', 'install Google Chrome: the video editor draws its overlays with it'),
    check('base image', facts.baseImage, facts.baseImage ? MAC_BASE : `${MAC_BASE} not found`, 'vm image build mac (see setup/README.md)'),
    ...MAC_STEPS.filter(policy => DOCTOR_STEPS.includes(policy.step)).map(policy => stepCheck(policy, facts, now)),
    googleSessionCheck(facts),
    check('vm on PATH', facts.onPath, facts.onPath ? 'found' : 'not found', './install.sh')
  ]
}

function profileCheck(profile: ProfileStatus): Check {
  const fix = 'fix the profile: see "Project profile" in the README'
  if (profile.kind === 'invalid') return check('profile', false, `${profile.path} is invalid: ${profile.reason}`, fix)
  if (profile.kind === 'defaults') return check('profile', true, `no ${profile.path}, so vm copies the whole checkout and adds no project setup`, fix)
  return check('profile', true, profile.path, fix)
}

function googleSessionCheck(facts: HostFacts): Check {
  const google = facts.image.google
  const detail = google === undefined ? 'never checked' : `${google.state}, checked ${google.at}`
  const stored = facts.sessionStored ? '' : ', no sealed session on the host'
  return check('Google session', google?.state === 'signed-in' && facts.sessionStored, `${detail}${stored}`, 'vm image signin mac')
}
