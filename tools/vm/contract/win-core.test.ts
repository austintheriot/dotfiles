import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {
  activationSkipReason,
  copyCleanupPlan,
  everLeftIdle,
  firstChangedFrame,
  leftoverText,
  meanAbsoluteDifference,
  meanRgb,
  parseGuestLeftovers,
  runningParallelsVms,
  secondBaseTakenReason,
  winSkipReason,
  withExtraHostShare,
  type WinContractFacts
} from './win-core'

const BASE = 'pr-qa-base-win-1'
const GB = 1024 ** 3

const ready: WinContractFacts = {
  parallels: true,
  profile: {path: '/home/qa/.claude/local/vm/profile.json', enablesWin: {ok: true, value: true}},
  base: {kind: 'present', state: 'suspended', provisioned: true, isolation: {ok: true}},
  network: {ready: true},
  freeBytes: 100 * GB,
  minFreeBytes: 20 * GB,
  slotHolder: {ok: true, value: undefined}
}

describe('winSkipReason', () => {
  test('a ready host runs the suite', () => {
    expect(winSkipReason(ready, BASE)).toBeUndefined()
  })

  test('each missing fact names its reason and the fix', () => {
    const cases: [Partial<WinContractFacts>, string][] = [
      [{parallels: false}, 'Parallels missing: prlctl is not on PATH; install Parallels Desktop Pro'],
      [{profile: {path: '/p.json', enablesWin: {ok: true, value: false}}}, 'win not enabled: /p.json does not enable win, and vm exec, pull, and record read only that profile; add "platforms": {"win": {}}'],
      [{base: {kind: 'missing'}}, `base missing: ${BASE} is not registered with Parallels; run vm image build win`],
      [{base: {kind: 'unreadable', reason: 'prlctl list timed out'}}, 'base unreadable: prlctl list timed out'],
      [{base: {kind: 'present', state: 'suspended', provisioned: false, isolation: {ok: true}}}, `base not provisioned: run vm image build win (${BASE} has no provision step)`],
      [{base: {kind: 'present', state: 'running', provisioned: true, isolation: {ok: true}}}, `base not suspended: ${BASE} is running; let the image step finish, or run vm image build win`],
      [{network: {ready: false, cause: 'not-loaded', reason: 'pf is not enabled'}}, 'pf anchor missing: pf is not enabled; run sudo vm setup network'],
      [{network: {ready: false, cause: 'no-root', reason: 'vm cannot read the pf state without root'}}, 'pf anchor unverified: vm cannot read the pf state without root'],
      [{freeBytes: 5 * GB}, 'disk below threshold: 5.0 GB free, the win cases need 20.0 GB'],
      [{slotHolder: {ok: true, value: 'pr-qa-7-win'}}, 'slot busy: win slot 1 is held by pr-qa-7-win'],
      [{profile: {path: '/p.json', enablesWin: {ok: false, reason: 'Unexpected token'}}}, 'profile unreadable: /p.json: Unexpected token'],
      [{slotHolder: {ok: false, reason: 'the slot file win-1.json is not valid'}}, 'slots unreadable: the slot file win-1.json is not valid'],
    ]
    for (const [change, reason] of cases) expect(winSkipReason({...ready, ...change}, BASE)).toBe(reason)
  })

  test('the isolation reason names Shared Applications first, with the other switches after it', () => {
    const base = {kind: 'present', state: 'suspended', provisioned: true, isolation: {ok: false, enabled: ['device usb', 'Shared Applications/enabled']}} as const
    expect(winSkipReason({...ready, base}, BASE)).toBe(`isolation: Shared Applications/enabled is on in ${BASE}, and no prlctl flag turns it off; also on: device usb`)
  })

  test('the isolation reason without Shared Applications points at the image build', () => {
    const base = {kind: 'present', state: 'suspended', provisioned: true, isolation: {ok: false, enabled: ['host share Home']}} as const
    expect(winSkipReason({...ready, base}, BASE)).toBe(`isolation: host share Home on in ${BASE}; run vm image build win`)
  })

  test('the first reason wins when several facts are missing', () => {
    expect(winSkipReason({...ready, parallels: false, base: {kind: 'missing'}, network: {ready: false, cause: 'not-loaded', reason: 'x'}}, BASE)).toStartWith('Parallels missing')
  })
})

describe('activationSkipReason', () => {
  test('skips with no license while capacity is unlicensed, and runs once a license exists', () => {
    expect(activationSkipReason({kind: 'unlicensed'})).toBe('no license')
    expect(activationSkipReason({kind: 'licensed', count: 1})).toBeUndefined()
  })
})

describe('meanAbsoluteDifference', () => {
  test('is 0 for equal images and the mean of the byte gaps otherwise', () => {
    expect(meanAbsoluteDifference(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(0)
    expect(meanAbsoluteDifference(new Uint8Array([0, 10, 250]), new Uint8Array([4, 0, 255]))).toBeCloseTo(19 / 3)
  })

  test('refuses images of different or zero size', () => {
    expect(() => meanAbsoluteDifference(new Uint8Array(3), new Uint8Array(4))).toThrow('3 bytes against 4')
    expect(() => meanAbsoluteDifference(new Uint8Array(0), new Uint8Array(0))).toThrow('empty')
  })
})

describe('meanRgb', () => {
  test('averages each channel of packed rgb24 pixels', () => {
    expect(meanRgb(new Uint8Array([250, 0, 10, 240, 20, 30]))).toEqual({red: 245, green: 10, blue: 20})
  })

  test('refuses a buffer that is not whole pixels', () => {
    expect(() => meanRgb(new Uint8Array(4))).toThrow('4 bytes is not a whole number of rgb24 pixels')
  })
})

describe('firstChangedFrame', () => {
  const frames = (...values: number[][]) => new Uint8Array(values.flat())

  test('returns the index of the first frame that differs from frame 0 by more than the threshold', () => {
    expect(firstChangedFrame(frames([0, 0], [1, 1], [0, 2], [90, 90]), 2, 5)).toBe(3)
  })

  test('returns undefined when no frame changes, and refuses a buffer that is not whole frames', () => {
    expect(firstChangedFrame(frames([7, 7], [7, 8]), 2, 5)).toBeUndefined()
    expect(() => firstChangedFrame(new Uint8Array(5), 2, 5)).toThrow('not a whole number of 2-byte frames')
  })
})

describe('withExtraHostShare', () => {
  const config = readFileSync(join(import.meta.dir, '..', 'src', 'platform', 'win', 'fixtures', 'config-copy-with-vm-xfer.pvs'), 'utf8')

  test('adds one enabled share after the last host share and keeps the rest of the file', () => {
    const changed = withExtraHostShare(config, {name: 'contract-extra', path: '/tmp/a&b'})
    expect(changed.match(/<SharedFolder /g)?.length).toBe((config.match(/<SharedFolder /g)?.length ?? 0) + 1)
    expect(changed).toContain('<Name>contract-extra</Name>')
    expect(changed).toContain('<Path>/tmp/a&amp;b</Path>')
    expect(changed.indexOf('<Name>contract-extra</Name>')).toBeLessThan(changed.indexOf('</HostSharing>'))
    expect(changed.indexOf('<Name>contract-extra</Name>')).toBeGreaterThan(changed.indexOf('<Name>vm-xfer</Name>'))
    expect(changed.replace(/\s*<SharedFolder id="contract"[\s\S]*?<\/SharedFolder>/, '')).toBe(config)
  })

  test('refuses a config with no host share to place it after', () => {
    expect(() => withExtraHostShare('<HostSharing></HostSharing>', {name: 'x', path: '/x'})).toThrow('no host share')
  })
})

const vm = (name: string, state: string, home = `/Users/qa/Parallels/${name}.pvm`, uuid = `{${name}}`) => ({uuid, name, state, home})

describe('runningParallelsVms', () => {
  test('names every guest that is not stopped or suspended, the reserved clone and other guests alike', () => {
    const vms = [vm('pr-qa-base-win-1', 'suspended'), vm('Windows 11', 'running'), vm('pr-qa-990001-win', 'transitioning'), vm('pr-qa-7-win', 'stopped'), vm('pr-qa-8-win', 'paused')]
    expect(runningParallelsVms(vms)).toEqual(['Windows 11', 'pr-qa-990001-win', 'pr-qa-8-win'])
    expect(runningParallelsVms([vm('pr-qa-base-win-1', 'suspended')])).toEqual([])
  })
})

describe('everLeftIdle', () => {
  test('is true once any sample is not stopped or suspended', () => {
    expect(everLeftIdle(['suspended', 'suspended', 'stopped'])).toBe(false)
    expect(everLeftIdle(['suspended', 'transitioning', 'suspended'])).toBe(true)
    expect(everLeftIdle([])).toBe(false)
  })
})

describe('secondBaseTakenReason', () => {
  const path = '/Users/qa/Parallels/pr-qa-base-win-2.pvm'
  test('is free when no VM has the name or the home and the bundle is absent', () => {
    expect(secondBaseTakenReason([vm('pr-qa-base-win-1', 'suspended')], 'pr-qa-base-win-2', path, false)).toBeUndefined()
  })

  test('names the name, the home, or the bundle that is taken', () => {
    expect(secondBaseTakenReason([vm('pr-qa-base-win-2', 'stopped', '/elsewhere')], 'pr-qa-base-win-2', path, false)).toBe('pr-qa-base-win-2 exists: the isolation refusal case needs that name free')
    expect(secondBaseTakenReason([vm('renamed', 'stopped', `${path}/`)], 'pr-qa-base-win-2', path, false)).toBe(`${path} is the home of a registered VM`)
    expect(secondBaseTakenReason([], 'pr-qa-base-win-2', path, true)).toBe(`${path} exists: the isolation refusal case needs that path free`)
  })
})

describe('copyCleanupPlan', () => {
  const copyPath = '/Users/qa/Parallels/pr-qa-base-win-2.pvm'
  const base = vm('pr-qa-base-win-1', 'suspended', '/Users/qa/Parallels/pr-qa-base-win-1.pvm', '{base}')
  const copy = vm('pr-qa-base-win-2', 'suspended', copyPath, '{copy}')

  test('does nothing when the case did not create the copy, even if a VM has the copy name', () => {
    expect(copyCleanupPlan({created: false, registeredUuid: undefined, baseUuid: '{base}', copyPath, listed: [base, copy]})).toEqual({deleteUuid: undefined, removeBundle: false, leftover: undefined})
  })

  test('deletes the registered uuid while Parallels lists it at the copy path', () => {
    expect(copyCleanupPlan({created: true, registeredUuid: '{copy}', baseUuid: '{base}', copyPath, listed: [base, copy]})).toEqual({deleteUuid: '{copy}', removeBundle: true, leftover: undefined})
  })

  test('removes only the bundle when register never ran and nothing is registered there', () => {
    expect(copyCleanupPlan({created: true, registeredUuid: undefined, baseUuid: '{base}', copyPath, listed: [base]})).toEqual({deleteUuid: undefined, removeBundle: true, leftover: undefined})
  })

  test('never deletes the base uuid, and leaves a VM registered at the copy path in place', () => {
    const aliased = vm('pr-qa-base-win-2', 'suspended', copyPath, '{base}')
    const plan = copyCleanupPlan({created: true, registeredUuid: '{base}', baseUuid: '{base}', copyPath, listed: [aliased]})
    expect(plan.deleteUuid).toBeUndefined()
    expect(plan.removeBundle).toBe(false)
    expect(plan.leftover).toContain(`is registered at ${copyPath}`)
  })

  test('does not delete a registered uuid whose home moved away from the copy path', () => {
    const moved = vm('pr-qa-base-win-2', 'suspended', '/Users/qa/Parallels/other.pvm', '{copy}')
    expect(copyCleanupPlan({created: true, registeredUuid: '{copy}', baseUuid: '{base}', copyPath, listed: [moved]})).toEqual({deleteUuid: undefined, removeBundle: true, leftover: undefined})
  })
})

describe('parseGuestLeftovers', () => {
  test('reads lists, and the bare string and null that ConvertTo-Json writes for one and zero items', () => {
    expect(parseGuestLeftovers('{"pwsh":["pwsh -c Start-Sleep 600","pwsh -File x"],"tasks":null}')).toEqual({pwsh: ['pwsh -c Start-Sleep 600', 'pwsh -File x'], tasks: []})
    expect(parseGuestLeftovers('{"pwsh":null,"tasks":"vm-1a2b"}')).toEqual({pwsh: [], tasks: ['vm-1a2b']})
  })

  test('refuses text that is not the leftover shape', () => {
    expect(() => parseGuestLeftovers('2 1')).toThrow('not JSON')
    expect(() => parseGuestLeftovers('{"pwsh":[3]}')).toThrow('unexpected shape')
  })

  test('the text names each leftover', () => {
    expect(leftoverText({pwsh: [], tasks: []})).toBe('no guest pwsh and no vm task left')
    expect(leftoverText({pwsh: ['pwsh -c Start-Sleep 600'], tasks: ['vm-1']})).toBe('guest pwsh left: [pwsh -c Start-Sleep 600], vm tasks left: [vm-1]')
  })
})
