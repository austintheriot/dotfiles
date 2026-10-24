import {describe, expect, test} from 'bun:test'
import type {WinHostFacts} from '../../doctor-core'
import type {BaseImageState} from '../../image/steps'
import type {PlatformFacts} from '../../vm-types'
import {winDoctorFacts, type WinDoctorDeps} from './doctor'
import {fakePrlctl, fakeVm} from './fake-prlctl'

const marker = {at: '2026-10-10T10:00:00.000Z', inputs: {}}
const withAudio: BaseImageState = {steps: {audio: marker}}

const quiet = (name: string, state: 'stopped' | 'suspended' = 'stopped') => {
  const vm = fakeVm({name, state})
  return {...vm, sharing: {...vm.sharing, devices: vm.sharing.devices.map(device => (device.kind === 'sound0' ? {...device, connected: false} : device))}}
}

const deps = (overrides: Partial<WinDoctorDeps> = {}): WinDoctorDeps => ({
  prlctl: fakePrlctl([quiet('pr-qa-base-win-1', 'suspended')]),
  capacity: {kind: 'unlicensed'},
  parallels: () => ({version: '27.0.3', edition: 'pro'}),
  networkReady: () => true,
  freeBytes: () => 123,
  tools: () => ({built: true, stale: false}),
  activation: () => true,
  suspendedDays: () => 3,
  imageState: () => withAudio,
  loopbackPinned: true,
  ...overrides
})

const facts = (overrides: Partial<WinDoctorDeps> = {}): WinHostFacts => {
  const gathered: PlatformFacts = winDoctorFacts(deps(overrides))
  if (gathered.platform !== 'win') throw new Error('expected win facts')
  return gathered.facts
}

describe('winDoctorFacts', () => {
  test('reads a suspended base with its isolation, activation, and driver marker', () => {
    expect(facts().bases).toEqual([{slot: 1, exists: true, state: 'suspended', suspendedDays: 3, activated: true, isolation: {ok: true}, loopbackDriver: 'present'}])
  })

  test('copies the host facts from their sources', () => {
    expect(facts()).toMatchObject({parallels: {version: '27.0.3', edition: 'pro'}, networkReady: true, freeBytes: 123, tools: {built: true, stale: false}, capacity: {kind: 'unlicensed'}})
  })

  test('names an enabled clipboard switch from the read-back sharing', () => {
    const base = quiet('pr-qa-base-win-1')
    const prlctl = fakePrlctl([{...base, sharing: {...base.sharing, switches: {'Miscellaneous Sharing/Shared clipboard mode': true}}}])
    expect(facts({prlctl}).bases[0]?.isolation).toEqual({ok: false, enabled: ['Miscellaneous Sharing/Shared clipboard mode']})
  })

  test('reports a connected host microphone, because the base allows none', () => {
    const base = quiet('pr-qa-base-win-1')
    const prlctl = fakePrlctl([{...base, sharing: {...base.sharing, devices: [...base.sharing.devices, {kind: 'sound0/input', connected: true}]}}])
    expect(facts({prlctl}).bases[0]?.isolation).toEqual({ok: false, enabled: ['host microphone sound0/input']})
  })

  test('a base that prlctl does not list does not exist and is not read further', () => {
    const base = facts({prlctl: fakePrlctl([])}).bases[0]
    expect(base).toEqual({slot: 1, exists: false, state: 'missing', suspendedDays: undefined, activated: undefined, isolation: {ok: true}, loopbackDriver: 'missing'})
  })

  test('a failed sharing read fails the isolation row closed', () => {
    const prlctl = {...fakePrlctl([quiet('pr-qa-base-win-1')]), sharing: (): never => { throw new Error('prlctl timed out') }}
    expect(facts({prlctl}).bases[0]?.isolation).toEqual({ok: false, enabled: ['could not read the sharing: prlctl timed out']})
  })

  test('a failed activation read is unknown, not false', () => {
    expect(facts({activation: () => { throw new Error('guest not ready') }}).bases[0]?.activated).toBeUndefined()
  })

  test('without the audio marker the driver is missing, and without a pin it is not-pinned', () => {
    expect(facts({imageState: () => ({steps: {}})}).bases[0]?.loopbackDriver).toBe('missing')
    expect(facts({loopbackPinned: false}).bases[0]?.loopbackDriver).toBe('not-pinned')
  })

  test('a licensed capacity of two reads two bases', () => {
    const prlctl = fakePrlctl([quiet('pr-qa-base-win-1'), quiet('pr-qa-base-win-2')])
    expect(facts({prlctl, capacity: {kind: 'licensed', count: 2}}).bases.map(base => [base.slot, base.exists])).toEqual([[1, true], [2, true]])
  })
})
