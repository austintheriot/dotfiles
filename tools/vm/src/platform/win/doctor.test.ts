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
  networkStatus: () => ({ready: true}),
  tools: () => ({built: true, stale: false}),
  activation: () => true,
  tryLockBase: () => () => undefined,
  suspendedDays: () => 3,
  imageState: () => withAudio,
  loopbackPinned: true,
  ...overrides
})

const basesOf = (host: WinHostFacts) => {
  if ('error' in host.bases) throw new Error(host.bases.error)
  return host.bases
}

const facts = (overrides: Partial<WinDoctorDeps> = {}): WinHostFacts => {
  const gathered: PlatformFacts = winDoctorFacts(deps(overrides))
  if (gathered.platform !== 'win') throw new Error('expected win facts')
  return gathered.facts
}

describe('winDoctorFacts', () => {
  test('reads a suspended base with its isolation and driver marker, and does not query its activation', () => {
    expect(basesOf(facts())).toEqual([{slot: 1, exists: true, state: 'suspended', suspendedDays: 3, activation: 'not-running', isolation: {ok: true}, loopbackDriver: 'present'}])
  })

  test('queries a running base under its base lock and releases the lock after the query', () => {
    const events: string[] = []
    const running = fakePrlctl([{...quiet('pr-qa-base-win-1'), state: 'running'}])
    const gathered = facts({
      prlctl: running,
      tryLockBase: base => (events.push(`lock ${base}`), () => void events.push(`release ${base}`)),
      activation: vm => (events.push(`query ${vm.name}`), true)
    })
    expect(basesOf(gathered)[0]?.activation).toBe('activated')
    expect(events).toEqual(['lock pr-qa-base-win-1', 'query pr-qa-base-win-1', 'release pr-qa-base-win-1'])
  })

  test('a running base that an image step holds reports activation busy and runs no query', () => {
    const queried: string[] = []
    const running = fakePrlctl([{...quiet('pr-qa-base-win-1'), state: 'running'}])
    const gathered = facts({prlctl: running, tryLockBase: () => undefined, activation: vm => (queried.push(vm.name), true)})
    expect(basesOf(gathered)[0]?.activation).toBe('busy')
    expect(queried).toEqual([])
  })

  test('a query that throws still releases the base lock', () => {
    const released: string[] = []
    const running = fakePrlctl([{...quiet('pr-qa-base-win-1'), state: 'running'}])
    const gathered = facts({prlctl: running, tryLockBase: base => () => void released.push(base), activation: () => { throw new Error('guest not ready') }})
    expect(basesOf(gathered)[0]?.activation).toBe('unknown')
    expect(released).toEqual(['pr-qa-base-win-1'])
  })

  test('copies the host facts from their sources', () => {
    expect(facts()).toMatchObject({parallels: {version: '27.0.3', edition: 'pro'}, network: {ready: true}, tools: {built: true, stale: false}, capacity: {kind: 'unlicensed'}})
  })

  test('names an enabled clipboard switch from the read-back sharing', () => {
    const base = quiet('pr-qa-base-win-1')
    const prlctl = fakePrlctl([{...base, sharing: {...base.sharing, switches: {'Miscellaneous Sharing/Shared clipboard mode': true}}}])
    expect(basesOf(facts({prlctl}))[0]?.isolation).toEqual({ok: false, enabled: ['Miscellaneous Sharing/Shared clipboard mode']})
  })

  test('reports a connected host microphone, because the base allows none', () => {
    const base = quiet('pr-qa-base-win-1')
    const prlctl = fakePrlctl([{...base, sharing: {...base.sharing, devices: [...base.sharing.devices, {kind: 'sound0/input', connected: true}]}}])
    expect(basesOf(facts({prlctl}))[0]?.isolation).toEqual({ok: false, enabled: ['host microphone sound0/input']})
  })

  test('a base that prlctl does not list does not exist and is not read further', () => {
    const base = basesOf(facts({prlctl: fakePrlctl([])}))[0]
    expect(base).toEqual({slot: 1, exists: false, state: 'missing', suspendedDays: undefined, activation: 'unknown', isolation: {ok: true}, loopbackDriver: 'missing'})
  })

  test('a failed prlctl list becomes a bases error, not missing bases', () => {
    const prlctl = {...fakePrlctl([]), list: (): never => { throw new Error('prlctl list timed out') }}
    expect(facts({prlctl}).bases).toEqual({error: 'prlctl list timed out'})
  })

  test('a throwing host source becomes an error value, not a crash', () => {
    const gathered = facts({parallels: () => { throw new Error('prlctl --version failed') }, networkStatus: () => { throw new Error('pfctl denied') }, tools: () => { throw new Error('hash failed') }})
    expect([gathered.parallels, gathered.network, gathered.tools]).toEqual([{error: 'prlctl --version failed'}, {error: 'pfctl denied'}, {error: 'hash failed'}])
  })

  test('a failed sharing read fails the isolation row closed', () => {
    const prlctl = {...fakePrlctl([quiet('pr-qa-base-win-1')]), sharing: (): never => { throw new Error('prlctl timed out') }}
    expect(basesOf(facts({prlctl}))[0]?.isolation).toEqual({ok: false, enabled: ['could not read the sharing: prlctl timed out']})
  })

  test('a failed activation read is unknown, not false', () => {
    const running = fakePrlctl([{...quiet('pr-qa-base-win-1'), state: 'running'}])
    expect(basesOf(facts({prlctl: running, activation: () => { throw new Error('guest not ready') }}))[0]?.activation).toBe('unknown')
  })

  test('without the audio marker the driver is missing, and without a pin it is not-pinned', () => {
    expect(basesOf(facts({imageState: () => ({steps: {}})}))[0]?.loopbackDriver).toBe('missing')
    expect(basesOf(facts({loopbackPinned: false}))[0]?.loopbackDriver).toBe('not-pinned')
  })

  test('a licensed capacity of two reads two bases', () => {
    const prlctl = fakePrlctl([quiet('pr-qa-base-win-1'), quiet('pr-qa-base-win-2')])
    expect(basesOf(facts({prlctl, capacity: {kind: 'licensed', count: 2}})).map(base => [base.slot, base.exists])).toEqual([[1, true], [2, true]])
  })
})
