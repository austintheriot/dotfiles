import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {activationSkipReason, firstChangedFrame, meanAbsoluteDifference, meanRgb, winSkipReason, withExtraHostShare, type WinContractFacts} from './win-core'

const BASE = 'pr-qa-base-win-1'
const GB = 1024 ** 3

const ready: WinContractFacts = {
  parallels: true,
  profile: {path: '/home/qa/.claude/local/vm/profile.json', enablesWin: true},
  base: {kind: 'present', state: 'suspended', provisioned: true, isolation: {ok: true}},
  network: {ready: true},
  freeBytes: 100 * GB,
  minFreeBytes: 20 * GB,
  slotHolder: undefined
}

describe('winSkipReason', () => {
  test('a ready host runs the suite', () => {
    expect(winSkipReason(ready, BASE)).toBeUndefined()
  })

  test('each missing fact names its reason and the fix', () => {
    const cases: [Partial<WinContractFacts>, string][] = [
      [{parallels: false}, 'Parallels missing: prlctl is not on PATH; install Parallels Desktop Pro'],
      [{profile: {path: '/p.json', enablesWin: false}}, 'win not enabled: /p.json does not enable win, and vm exec, pull, and record read only that profile; add "platforms": {"win": {}}'],
      [{base: {kind: 'missing'}}, `base missing: ${BASE} is not registered with Parallels; run vm image build win`],
      [{base: {kind: 'unreadable', reason: 'prlctl list timed out'}}, 'base unreadable: prlctl list timed out'],
      [{base: {kind: 'present', state: 'suspended', provisioned: false, isolation: {ok: true}}}, `base not provisioned: run vm image build win (${BASE} has no provision step)`],
      [{base: {kind: 'present', state: 'running', provisioned: true, isolation: {ok: true}}}, `base not suspended: ${BASE} is running; let the image step finish, or run vm image build win`],
      [{network: {ready: false, reason: 'pf is not enabled'}}, 'pf anchor missing: pf is not enabled; run sudo vm setup network'],
      [{freeBytes: 5 * GB}, 'disk below threshold: 5.0 GB free, the win cases need 20.0 GB'],
      [{slotHolder: 'pr-qa-7-win'}, 'slot busy: win slot 1 is held by pr-qa-7-win'],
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
    expect(winSkipReason({...ready, parallels: false, base: {kind: 'missing'}, network: {ready: false, reason: 'x'}}, BASE)).toStartWith('Parallels missing')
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
