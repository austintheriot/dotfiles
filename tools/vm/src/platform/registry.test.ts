import {describe, expect, test} from 'bun:test'
import type {IPlatform} from './types'
import {buildRegistry, enabledHypervisors, platformFor} from './registry'

const unused = (member: string) => (): never => {
  throw new Error(`the registry test does not use ${member}`)
}

const stubMac: IPlatform = {
  name: 'mac',
  capacity: {kind: 'guests', max: 2},
  hypervisor: {listVms: unused('listVms'), clone: unused('clone'), launch: unused('launch'), waitForAgent: unused('waitForAgent'), stop: unused('stop'), destroy: unused('destroy'), rename: unused('rename')},
  guest: {
    exec: unused('exec'),
    push: unused('push'),
    pushSecret: unused('pushSecret'),
    pull: unused('pull'),
    copyCheckout: unused('copyCheckout'),
    prepare: unused('prepare'),
    sync: unused('sync'),
    explainExecFailure: unused('explainExecFailure'),
    injectSession: unused('injectSession'),
    performOs: unused('performOs'),
    browser: unused('browser')
  },
  recorder: {start: unused('start'), stop: unused('stop'), discard: unused('discard'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), markInput: unused('markInput'), segmentIndex: unused('segmentIndex')},
  image: {steps: [], session: unused('session'), runStep: unused('runStep')},
  doctorFacts: unused('doctorFacts')
}

const stubWin: IPlatform = {...stubMac, name: 'win', capacity: {kind: 'slots'}, hypervisor: {...stubMac.hypervisor}}

const unusedFactory = (name: string) => (): never => {
  throw new Error(`the registry must not build ${name}`)
}

describe('platformFor', () => {
  test('returns the mac entry when the profile enables mac', () => {
    const registry = buildRegistry(['mac'], {mac: () => stubMac, win: unusedFactory('win')})
    expect(platformFor(registry, 'mac')).toBe(stubMac)
  })

  test('refuses with 78 a platform the profile does not enable', () => {
    const registry = buildRegistry(['mac'], {mac: () => stubMac, win: unusedFactory('win')})
    expect(platformFor(registry, 'win')).toEqual({refuse: 'the profile does not enable win', code: 78})
  })

  test('refuses with 69 an enabled platform whose factory names a reason, and gives that reason', () => {
    const registry = buildRegistry(['mac', 'win'], {mac: () => stubMac, win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})})
    expect(platformFor(registry, 'win')).toEqual({refuse: 'Parallels Desktop Pro is not installed', code: 69})
  })

  test('a profile that enables win builds a win platform', () => {
    const registry = buildRegistry(['win'], {mac: unusedFactory('mac'), win: () => stubWin})
    expect(platformFor(registry, 'win')).toBe(stubWin)
  })

  test('builds only the platforms the profile enables', () => {
    const built: string[] = []
    const registry = buildRegistry(['win'], {
      mac: () => {
        built.push('mac')
        return stubMac
      },
      win: () => stubWin
    })
    expect(built).toEqual([])
    expect(platformFor(registry, 'mac')).toEqual({refuse: 'the profile does not enable mac', code: 78})
  })
})

describe('enabledHypervisors', () => {
  test('names the hypervisor of every platform the registry built, so vm up can reclaim on each', () => {
    expect(enabledHypervisors(buildRegistry(['mac', 'win'], {mac: () => stubMac, win: () => stubWin}))).toEqual({mac: stubMac.hypervisor, win: stubWin.hypervisor})
  })

  test('is empty when the profile enables no built platform', () => {
    expect(enabledHypervisors(buildRegistry(['win'], {mac: () => stubMac, win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})}))).toEqual({})
  })
})
