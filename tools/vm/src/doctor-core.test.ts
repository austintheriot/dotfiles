import {describe, expect, test} from 'bun:test'
import {bunTooOld, diagnose as diagnoseAt, parseLocalSnapshots, type DoctorFacts, type MacHostFacts} from './doctor-core'
import {DISK} from './admission'
import {EXIT} from './config'
import type {ProfileStatus} from './profile-core'

const now = new Date('2026-10-14T12:00:00.000Z')
const marker = (at = '2026-10-10T10:00:00.000Z') => ({at, inputs: {}})
const GB = 1024 ** 3

const macSteps = {provision: marker(), grant: marker(), audio: marker(), approve: marker(), signin: marker()}

const macHealthy: MacHostFacts = {
  arch: 'arm64',
  bunVersion: '1.3.14',
  tartVersion: '2.32.1',
  softnet: {owner: 'root', setuid: true},
  ffmpeg: true,
  ffprobe: true,
  chrome: true,
  baseImage: true,
  onPath: true,
  image: {steps: macSteps, google: {state: 'signed-in', at: '2026-10-10T10:00:00.000Z'}},
  sessionStored: true
}


const profile: ProfileStatus = {kind: 'file', path: '/home/me/.claude/local/vm/profile.json'}

type HostFactsWithProfile = MacHostFacts & {profile: ProfileStatus}
const healthy: HostFactsWithProfile = {...macHealthy, profile}

const factsFor = (host: HostFactsWithProfile, extra: Partial<DoctorFacts> = {}): DoctorFacts => {
  const {profile: hostProfile, ...mac} = host
  return {
    enabled: ['mac'],
    perPlatform: {mac: {platform: 'mac', facts: mac}},
    profile: hostProfile,
    disk: {freeBytes: 100 * GB},
    legacy: {bareVms: [], bareLeases: []},
    snapshots: {names: []},
    ...extra
  }
}
const diagnose = (host: HostFactsWithProfile, extra: Partial<DoctorFacts> = {}) => diagnoseAt(factsFor(host, extra), now)

const profileCheck = (facts: HostFactsWithProfile) => diagnose(facts).find(check => check.name === 'profile')

describe('bunTooOld', () => {
  test('compares versions number by number', () => {
    expect(bunTooOld('1.2.0', '1.3.0')).toBe(true)
    expect(bunTooOld('1.10.0', '1.3.0')).toBe(false)
    expect(bunTooOld('1.3.0', '1.3.0')).toBe(false)
  })
})

describe('diagnose', () => {
  test('gives every failed row an exit code, so vm doctor never exits 1', () => {
    const broken: HostFactsWithProfile = {
      arch: 'x86_64',
      bunVersion: '1.0.0',
      tartVersion: undefined,
      softnet: undefined,
      ffmpeg: false,
      ffprobe: false,
      chrome: false,
      baseImage: false,
      onPath: false,
      image: {steps: {}},
      sessionStored: false,
      profile: {kind: 'invalid', path: '/p.json', reason: 'not JSON'}
    }
    const exits = diagnose(broken, {disk: {freeBytes: GB}}).map(check => [check.name, check.ok ? 'ok' : check.exit])
    expect(exits).toEqual([
      ['profile', EXIT.config],
      ['Apple silicon', EXIT.unavailable],
      ['bun', EXIT.unavailable],
      ['tart', EXIT.unavailable],
      ['softnet', EXIT.unavailable],
      ['ffmpeg', EXIT.unavailable],
      ['Google Chrome', EXIT.unavailable],
      ['base image', EXIT.noInput],
      ['image provision', EXIT.noInput],
      ['image grant', EXIT.noInput],
      ['image approve', EXIT.noInput],
      ['image signin', EXIT.noInput],
      ['loopback driver in base', EXIT.noInput],
      ['Google session', EXIT.noInput],
      ['vm on PATH', EXIT.unavailable],
      ['free disk', EXIT.ioErr],
      ['local snapshots', 'ok']
    ])
    expect(diagnose(healthy, {disk: {error: 'EACCES'}}).find(check => check.name === 'free disk')).toMatchObject({ok: false, exit: EXIT.unavailable})
  })

  test('passes every check on a ready Mac', () => {
    expect(diagnose(healthy).every(check => check.ok)).toBe(true)
  })

  test('names a fix for each missing piece', () => {
    const failed = diagnose({...healthy, tartVersion: undefined, ffprobe: false, baseImage: false})
      .filter(check => !check.ok)
      .map(check => [check.name, check.fix])
    expect(failed).toEqual([
      ['tart', 'brew install cirruslabs/cli/tart'],
      ['ffmpeg', 'brew install ffmpeg'],
      ['base image', 'vm image build mac (see setup/README.md)']
    ])
  })

  test('refuses a Softnet that is not setuid root, because Tart cannot isolate the VM network without it', () => {
    const softnet = diagnose({...healthy, softnet: {owner: 'austin', setuid: false}}).find(check => check.name === 'softnet')
    expect(softnet).toMatchObject({ok: false, fix: 'setup/install-softnet.sh (asks for your sudo password once)'})
  })

  test('refuses an Intel Mac, because Tart runs macOS guests only on Apple silicon', () => {
    expect(diagnose({...healthy, arch: 'x86_64'}).find(check => check.name === 'Apple silicon')?.ok).toBe(false)
  })

  test('shows which profile file vm reads', () => {
    expect(profileCheck(healthy)).toMatchObject({ok: true, detail: '/home/me/.claude/local/vm/profile.json'})
  })

  test('accepts a missing profile, because the defaults work for any checkout', () => {
    expect(profileCheck({...healthy, profile: {kind: 'defaults', path: '/p.json'}})).toMatchObject({ok: true, detail: 'no /p.json, so vm copies the whole checkout and adds no project setup'})
  })

  test('refuses an invalid profile and names the reason', () => {
    expect(profileCheck({...healthy, profile: {kind: 'invalid', path: '/p.json', reason: 'worktree.paths: too_small'}})).toMatchObject({
      ok: false,
      detail: '/p.json is invalid: worktree.paths: too_small'
    })
  })

  test('flags a vm command that is not on PATH', () => {
    expect(diagnose({...healthy, onPath: false}).find(check => check.name === 'vm on PATH')).toMatchObject({ok: false, fix: './install.sh'})
  })

  test('names the fix for a missing image step marker', () => {
    const {approve, ...steps} = healthy.image.steps
    expect(diagnose({...healthy, image: {...healthy.image, steps}}).find(check => check.name === 'image approve')).toMatchObject({ok: false, fix: 'vm image approve mac'})
  })

  test('refuses a missing grant marker with vm image grant mac', () => {
    const {grant, ...steps} = healthy.image.steps
    expect(diagnose({...healthy, image: {...healthy.image, steps}}).find(check => check.name === 'image grant')).toMatchObject({ok: false, fix: 'vm image grant mac'})
  })

  test('does not check warm, because it is optional', () => {
    expect(diagnose(healthy).some(check => check.name === 'image warm')).toBe(false)
  })

  test('refuses a signed-out Google session', () => {
    const image = {...healthy.image, google: {state: 'signed-out' as const, at: '2026-10-10T10:00:00.000Z'}}
    expect(diagnose({...healthy, image}).find(check => check.name === 'Google session')).toMatchObject({ok: false, fix: 'vm image signin mac'})
  })

  test('refuses a missing sealed session', () => {
    expect(diagnose({...healthy, sessionStored: false}).find(check => check.name === 'Google session')).toMatchObject({ok: false, fix: 'vm image signin mac'})
  })

  test('refuses a Google session that was never checked', () => {
    const {google, ...image} = healthy.image
    expect(diagnose({...healthy, image}).find(check => check.name === 'Google session')).toMatchObject({ok: false, detail: expect.stringContaining('never checked')})
  })

  test('refuses an approve marker older than 28 days and names its age', () => {
    const steps = {...healthy.image.steps, approve: marker('2026-09-14T12:00:00.000Z')}
    expect(diagnose({...healthy, image: {...healthy.image, steps}}).find(check => check.name === 'image approve')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('30 days'),
      fix: 'vm image approve mac'
    })
  })

  test('names pr-qa-base-mac in the base image row', () => {
    expect(diagnose(healthy).find(check => check.name === 'base image')?.detail).toBe('pr-qa-base-mac')
    expect(diagnose({...healthy, baseImage: false}).find(check => check.name === 'base image')?.detail).toBe('pr-qa-base-mac not found')
  })

  test('keeps an approve marker that is 27 days old', () => {
    const steps = {...healthy.image.steps, approve: marker('2026-09-17T12:00:00.000Z')}
    expect(diagnose({...healthy, image: {...healthy.image, steps}}).find(check => check.name === 'image approve')?.ok).toBe(true)
  })
})

describe('diagnose per platform', () => {
  const names = (checks: {name: string}[]) => checks.map(check => check.name)

  test('with only mac enabled, shows mac rows and no win rows', () => {
    const checks = diagnose(healthy)
    expect(names(checks)).toContain('tart')
    expect(names(checks).some(name => name.includes('win'))).toBe(false)
    expect(checks.every(check => check.ok)).toBe(true)
  })

  test('refuses a requested platform that the profile does not enable with one failed row and exit 78', () => {
    const checks = diagnose(healthy, {requested: 'win'})
    expect(checks).toEqual([expect.objectContaining({name: 'win', ok: false, detail: 'the profile does not enable win', exit: EXIT.config})])
  })

  test('names the profile problem when an invalid profile leaves the requested platform not enabled', () => {
    const checks = diagnose({...healthy, profile: {kind: 'invalid', path: '/p.json', reason: 'not JSON'}}, {requested: 'win'})
    expect(checks).toEqual([expect.objectContaining({detail: 'the vm profile /p.json is invalid: not JSON', exit: EXIT.config})])
  })

  test('reports an enabled platform that is unavailable in this build as a failed row with exit 69', () => {
    const checks = diagnose(healthy, {enabled: ['mac', 'win'], perPlatform: {...factsFor(healthy).perPlatform, win: {platform: 'win', available: false}}})
    expect(checks.find(check => check.name === 'win')).toMatchObject({ok: false, detail: 'the win platform is not available in this build', exit: EXIT.unavailable})
    expect(names(checks)).toContain('tart')
  })

  test('checks only the requested platform when it is enabled', () => {
    const checks = diagnose(healthy, {enabled: ['mac', 'win'], requested: 'win', perPlatform: {...factsFor(healthy).perPlatform, win: {platform: 'win', available: false}}})
    expect(names(checks)).not.toContain('tart')
    expect(checks.find(check => check.name === 'win')).toMatchObject({ok: false, exit: EXIT.unavailable})
  })

  test('names vm image audio mac as the fix for a missing loopback driver marker', () => {
    const {audio, ...steps} = macSteps
    const checks = diagnose({...healthy, image: {...healthy.image, steps}})
    expect(checks.find(check => check.name === 'loopback driver in base')).toMatchObject({ok: false, fix: 'vm image audio mac'})
  })

  test('accepts a loopback driver marker', () => {
    expect(diagnose(healthy).find(check => check.name === 'loopback driver in base')?.ok).toBe(true)
  })

  test('refuses free disk at or below the admission threshold', () => {
    const low = diagnose(healthy, {disk: {freeBytes: DISK.thresholdBytes}})
    expect(low.find(check => check.name === 'free disk')?.ok).toBe(false)
    const roomy = diagnose(healthy, {disk: {freeBytes: DISK.thresholdBytes + 1}})
    expect(roomy.find(check => check.name === 'free disk')?.ok).toBe(true)
  })

  test('reports an unreadable disk as a failed free disk row, and keeps the other rows', () => {
    const checks = diagnose(healthy, {disk: {error: 'EACCES'}})
    expect(checks.find(check => check.name === 'free disk')).toMatchObject({ok: false, detail: expect.stringContaining('EACCES')})
    expect(names(checks)).toContain('tart')
  })

  test('adds no bare names row when there are no bare VMs and no bare leases', () => {
    expect(names(diagnose(healthy))).not.toContain('bare names left')
  })

  test('lists bare VMs and bare lease files in a note that is not a failure', () => {
    const row = diagnose(healthy, {legacy: {bareVms: ['pr-qa-12'], bareLeases: ['pr-qa-34.json']}}).find(check => check.name === 'bare names left')
    expect(row).toMatchObject({ok: true})
    expect(row?.detail).toContain('pr-qa-12')
    expect(row?.detail).toContain('pr-qa-34.json')
  })
})

describe('local snapshots', () => {
  const row = (snapshots: DoctorFacts['snapshots']) => diagnose(healthy, {snapshots}).find(check => check.name === 'local snapshots')

  test('reports no local snapshots as an ok row', () => {
    expect(row({names: []})).toEqual({name: 'local snapshots', ok: true, detail: 'none', fix: 'tmutil deletelocalsnapshots <date>'})
  })

  test('names the local snapshots that can hold the blocks of deleted clones, as an ok row', () => {
    expect(row({names: ['com.apple.TimeMachine.2026-10-21-101010.local', 'com.apple.TimeMachine.2026-10-22-090000.local']})).toEqual({
      name: 'local snapshots',
      ok: true,
      detail: '2 local Time Machine snapshots can hold the disk blocks of deleted clones: com.apple.TimeMachine.2026-10-21-101010.local, com.apple.TimeMachine.2026-10-22-090000.local',
      fix: 'tmutil deletelocalsnapshots <date>'
    })
  })

  test('says the query failed in an ok row, because the snapshots are information and not a requirement', () => {
    expect(row({error: 'tmutil: not found'})).toMatchObject({ok: true, detail: 'could not list the local Time Machine snapshots: tmutil: not found'})
  })
})

describe('parseLocalSnapshots', () => {
  test('reads the snapshot names from the tmutil listing and skips its heading', () => {
    expect(parseLocalSnapshots('Snapshots for disk /:\ncom.apple.TimeMachine.2026-10-21-101010.local\n\n')).toEqual(['com.apple.TimeMachine.2026-10-21-101010.local'])
  })

  test('is empty for a listing with no snapshot', () => {
    expect(parseLocalSnapshots('Snapshots for disk /:\n')).toEqual([])
  })
})
