import {describe, expect, test} from 'bun:test'
import {bunTooOld, diagnose as diagnoseAt, ffmpegVersionDecision, parseLocalSnapshots, type DoctorFacts, type MacHostFacts, type WinHostFacts} from './doctor-core'
import {DISK} from './admission'
import {EX_USAGE, parseArgs} from './args'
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
  ffmpegVersionOutput: 'ffmpeg version 9.0.2 Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with Apple clang',
  ffprobeVersionOutput: 'ffprobe version 9.0.2 Copyright (c) 2007-2026 the FFmpeg developers\n',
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
    unavailable: {},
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
      ffmpegVersionOutput: undefined,
      ffprobeVersionOutput: undefined,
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
      ['ffmpeg 7.0 or later', EXIT.unavailable],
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

  test('reports an enabled platform that this host cannot run as a failed row with its reason and exit 69', () => {
    const checks = diagnose(healthy, {enabled: ['mac', 'win'], unavailable: {win: 'Parallels Desktop Pro is not installed'}})
    expect(checks.find(check => check.name === 'win')).toMatchObject({ok: false, detail: 'Parallels Desktop Pro is not installed', exit: EXIT.unavailable})
    expect(names(checks)).toContain('tart')
  })

  test('checks only the requested platform when it is enabled', () => {
    const checks = diagnose(healthy, {enabled: ['mac', 'win'], requested: 'win', unavailable: {win: 'Parallels Desktop Pro is not installed'}})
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

describe('ffmpegVersionDecision', () => {
  const rows: [string, ReturnType<typeof ffmpegVersionDecision>][] = [
    ['ffmpeg version 7.1.1 Copyright (c) 2000-2025 the FFmpeg developers', {ok: true, version: '7.1.1', major: 7}],
    ['ffmpeg version 9.0.2 Copyright (c) 2000-2026 the FFmpeg developers', {ok: true, version: '9.0.2', major: 9}],
    ['ffmpeg version 6.1 Copyright (c) 2000-2023 the FFmpeg developers', {ok: true, version: '6.1', major: 6}],
    ['ffprobe version n7.0-2-gabc Copyright (c) 2007-2024 the FFmpeg developers', {ok: true, version: 'n7.0-2-gabc', major: 7}],
    ['zsh: command not found: ffmpeg', {ok: false, firstLine: 'zsh: command not found: ffmpeg'}],
    ['ffmpeg version N-112345-gabcdef Copyright', {ok: false, firstLine: 'ffmpeg version N-112345-gabcdef Copyright'}],
    ['', {ok: false, firstLine: ''}]
  ]
  for (const [output, expected] of rows) {
    test(`reads ${JSON.stringify(output)}`, () => {
      expect(ffmpegVersionDecision(`${output}\nconfiguration: --prefix=/opt/homebrew`)).toEqual(expected)
    })
  }
})

describe('the ffmpeg 7.0 or later row', () => {
  const versionRow = (facts: Partial<MacHostFacts>) => diagnose({...healthy, ...facts}).find(check => check.name === 'ffmpeg 7.0 or later')

  test('passes for ffmpeg and ffprobe 7.0 or later, and shows both versions', () => {
    expect(versionRow({})).toEqual({name: 'ffmpeg 7.0 or later', ok: true, detail: 'ffmpeg 9.0.2, ffprobe 9.0.2', fix: 'brew upgrade ffmpeg'})
    expect(versionRow({ffmpegVersionOutput: 'ffmpeg version 7.0 Copyright', ffprobeVersionOutput: 'ffprobe version n7.0-2-gabc Copyright'})?.ok).toBe(true)
  })

  test('fails for an older ffmpeg or ffprobe, and names the version it found', () => {
    expect(versionRow({ffmpegVersionOutput: 'ffmpeg version 6.1 Copyright'})).toEqual({
      name: 'ffmpeg 7.0 or later',
      ok: false,
      exit: EXIT.unavailable,
      detail: 'found ffmpeg 6.1, and the video editor needs 7.0 or later for -/filter_complex',
      fix: 'brew upgrade ffmpeg'
    })
    expect(versionRow({ffprobeVersionOutput: 'ffprobe version 6.0.1 Copyright'})?.detail).toBe('found ffprobe 6.0.1, and the video editor needs 7.0 or later for -/filter_complex')
  })

  test('fails with the raw first line when the version output cannot be read, and does not crash', () => {
    expect(versionRow({ffmpegVersionOutput: 'garbage line\nmore'})).toMatchObject({ok: false, exit: EXIT.unavailable, detail: 'could not read the ffmpeg version from: garbage line'})
  })

  test('fails when ffmpeg or ffprobe gave no version output', () => {
    expect(versionRow({ffprobeVersionOutput: undefined})).toMatchObject({ok: false, detail: 'ffprobe -version printed nothing, or ffprobe is not installed'})
  })
})

describe('diagnose for Windows', () => {
  const winBase = {slot: 1, exists: true, state: 'suspended' as const, suspendedDays: 2, activation: 'not-running' as const, isolation: {ok: true as const}, loopbackDriver: 'present' as const}
  const winHealthy: WinHostFacts = {
    parallels: {version: '27.0.3', edition: 'pro'},
    bases: [winBase],
    capacity: {kind: 'licensed', count: 1},
    network: {ready: true},
    tools: {built: true, stale: false}
  }
  const diagnoseWin = (win: WinHostFacts) =>
    diagnoseAt({...factsFor(healthy), enabled: ['win'], perPlatform: {win: {platform: 'win', facts: win}}}, now)
  const row = (win: WinHostFacts, name: string) => diagnoseWin(win).find(check => check.name === name)

  test('passes every row on a ready Windows host', () => {
    expect(diagnoseWin(winHealthy).filter(check => !check.ok)).toEqual([])
  })

  test('Parallels 26 fails the version row', () => {
    expect(row({...winHealthy, parallels: {version: '26.2.1', edition: 'pro'}}, 'Parallels version')).toMatchObject({ok: false, exit: EXIT.unavailable})
  })

  test('Parallels 27.0.10 passes the version row, because the parts compare as numbers', () => {
    expect(row({...winHealthy, parallels: {version: '27.0.10-59000', edition: 'pro'}}, 'Parallels version')?.ok).toBe(true)
  })

  test('a Standard edition fails with the fix to upgrade', () => {
    expect(row({...winHealthy, parallels: {version: '27.0.3', edition: 'standard'}}, 'Parallels edition')).toMatchObject({ok: false, fix: expect.stringContaining('upgrade'), exit: EXIT.unavailable})
  })

  test('a missing Parallels fails both rows', () => {
    const win = {...winHealthy, parallels: {version: '', edition: 'missing' as const}}
    expect([row(win, 'Parallels version')?.ok, row(win, 'Parallels edition')?.ok]).toEqual([false, false])
  })

  test('an unlicensed capacity reports activation as a note', () => {
    const win: WinHostFacts = {...winHealthy, capacity: {kind: 'unlicensed'}, bases: [{...winBase, activation: 'not-activated'}]}
    expect(row(win, 'activation of win base 1')).toMatchObject({ok: true, detail: expect.stringContaining('not activated')})
  })

  test('a licensed capacity fails an unactivated base', () => {
    expect(row({...winHealthy, bases: [{...winBase, activation: 'not-activated'}]}, 'activation of win base 1')).toMatchObject({ok: false, exit: EXIT.noInput})
  })

  test('a licensed capacity fails a base whose activation is unknown', () => {
    expect(row({...winHealthy, bases: [{...winBase, activation: 'unknown'}]}, 'activation of win base 1')?.ok).toBe(false)
  })

  test('a base that an image step holds gives a note, not a failure', () => {
    expect(row({...winHealthy, bases: [{...winBase, state: 'running', activation: 'busy'}]}, 'activation of win base 1')).toEqual({
      name: 'activation of win base 1',
      ok: true,
      detail: 'not checked: an image step holds the base',
      fix: 'run vm doctor again when the image step finishes'
    })
  })

  test('a licensed capacity gives a suspended base a note, because doctor queries only a running base', () => {
    expect(row({...winHealthy, bases: [{...winBase, activation: 'not-running'}]}, 'activation of win base 1')).toMatchObject({ok: true, detail: 'not checked: base not running'})
  })

  test('a licensed capacity fails a running base whose query says not activated', () => {
    expect(row({...winHealthy, bases: [{...winBase, state: 'running', activation: 'not-activated'}]}, 'activation of win base 1')).toMatchObject({ok: false, exit: EXIT.noInput})
  })

  test('a missing pf anchor fails with its reason and the fix vm setup network', () => {
    const network = {ready: false as const, cause: 'not-loaded' as const, reason: 'pf is not enabled'}
    expect(row({...winHealthy, network}, 'pf anchor')).toMatchObject({ok: false, detail: 'pf is not enabled', fix: 'vm setup network', exit: EXIT.unavailable})
  })

  test('a pf state that vm cannot read without root fails with that reason, and its fix does not send the person to vm setup network', () => {
    const network = {ready: false as const, cause: 'no-root' as const, reason: 'vm cannot read the pf state without root'}
    const pf = row({...winHealthy, network}, 'pf anchor')
    expect(pf).toMatchObject({ok: false, detail: 'vm cannot read the pf state without root', exit: EXIT.unavailable})
    expect(pf?.fix).not.toContain('vm setup network')
    expect(pf?.fix).toContain('network status service')
  })

  test('an enabled clipboard on a base fails its isolation row and names the clipboard', () => {
    const isolation = {ok: false as const, enabled: ['Miscellaneous Sharing/Shared clipboard mode']}
    expect(row({...winHealthy, bases: [{...winBase, isolation}]}, 'isolation of win base 1')).toMatchObject({
      ok: false,
      detail: expect.stringContaining('Shared clipboard mode'),
      exit: EXIT.config
    })
  })

  test('a base without the loopback driver fails its row when a driver is pinned', () => {
    expect(row({...winHealthy, bases: [{...winBase, loopbackDriver: 'missing'}]}, 'loopback driver in win base 1')).toMatchObject({ok: false, fix: 'vm image audio win', exit: EXIT.noInput})
  })

  test('with no driver pinned, the loopback row is a note that says none is chosen yet', () => {
    expect(row({...winHealthy, bases: [{...winBase, loopbackDriver: 'not-pinned'}]}, 'loopback driver in win base 1')).toMatchObject({ok: true, detail: expect.stringContaining('no loopback driver is chosen yet')})
  })

  test('a missing base fails one row and adds no per-base rows', () => {
    const checks = diagnoseWin({...winHealthy, bases: [{...winBase, exists: false}]})
    expect(checks.find(check => check.name === 'win base 1')).toMatchObject({ok: false, fix: 'vm image build win', exit: EXIT.noInput})
    expect(checks.some(check => check.name.startsWith('isolation of win base'))).toBe(false)
  })

  test('a stale or unbuilt guest tools set fails its row', () => {
    expect(row({...winHealthy, tools: {built: true, stale: true}}, 'guest tools')?.ok).toBe(false)
    expect(row({...winHealthy, tools: {built: false, stale: false}}, 'guest tools')?.ok).toBe(false)
  })

  test('a failed prlctl list gives one failed row with the error, and no per-base rows', () => {
    const checks = diagnoseWin({...winHealthy, bases: {error: 'prlctl list ran longer than 30 s'}})
    expect(checks.filter(check => !check.ok)).toEqual([expect.objectContaining({name: 'win bases', detail: expect.stringContaining('prlctl list ran longer than 30 s'), exit: EXIT.unavailable})])
    expect(checks.some(check => check.name.includes('win base '))).toBe(false)
  })

  test('a failed source read gives a failed row that names the error', () => {
    const win: WinHostFacts = {...winHealthy, parallels: {error: 'no prlctl'}, network: {error: 'pfctl denied'}, tools: {error: 'hash failed'}}
    expect(diagnoseWin(win).filter(check => !check.ok).map(check => [check.name, check.detail])).toEqual([
      ['Parallels', 'could not read the Parallels version and edition: no prlctl'],
      ['pf anchor', 'could not read the pf anchor: pfctl denied'],
      ['guest tools', 'could not read the guest tools state: hash failed']
    ])
  })

  test('every vm command in a fix parses as a real command', async () => {
    const broken: WinHostFacts = {
      ...winHealthy,
      parallels: {version: '26.0.0', edition: 'standard'},
      network: {ready: false, cause: 'not-loaded', reason: 'pf is not enabled'},
      tools: {built: false, stale: false},
      bases: [{...winBase, activation: 'not-activated', isolation: {ok: false, enabled: ['x']}, loopbackDriver: 'missing'}, {...winBase, slot: 2, exists: false}]
    }
    const fixes = diagnoseWin({...broken, capacity: {kind: 'licensed', count: 2}}).flatMap(check => (check.ok ? [] : [check.fix])).filter(fix => fix.startsWith('vm '))
    expect(fixes.length).toBeGreaterThan(0)
    const parsed = await Promise.all(fixes.map(async fix => [fix, await parseArgs(fix.split(' ').slice(1), {}, {dropRoot: '/drop'})] as const))
    expect(parsed.filter(([, result]) => result.kind === 'exit' && result.code === EX_USAGE).map(([fix]) => fix)).toEqual([])
  })

  test('gives every failed row an exit code', () => {
    const broken: WinHostFacts = {
      ...winHealthy,
      parallels: {version: '', edition: 'missing'},
      network: {ready: false, cause: 'not-loaded', reason: 'pf is not enabled'},
      tools: {built: false, stale: false},
      bases: [{...winBase, activation: 'not-activated', isolation: {ok: false, enabled: ['x']}, loopbackDriver: 'missing'}]
    }
    expect(diagnoseWin(broken).filter(check => !check.ok).every(check => 'exit' in check)).toBe(true)
  })
})
