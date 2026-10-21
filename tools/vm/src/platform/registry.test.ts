import {describe, expect, test} from 'bun:test'
import type {IPlatform} from './types'
import {buildRegistry, platformFor} from './registry'

const fakeMac = {name: 'mac'} as IPlatform

describe('platformFor', () => {
  test('returns the mac entry when the profile enables mac', () => {
    const registry = buildRegistry(['mac'], {mac: () => fakeMac})
    expect(platformFor(registry, 'mac')).toBe(fakeMac)
  })

  test('refuses with 78 a platform the profile does not enable', () => {
    const registry = buildRegistry(['mac'], {mac: () => fakeMac})
    expect(platformFor(registry, 'win')).toEqual({refuse: 'the profile does not enable win', code: 78})
  })

  test('refuses with 69 an enabled win platform that has no implementation', () => {
    const registry = buildRegistry(['mac', 'win'], {mac: () => fakeMac})
    expect(platformFor(registry, 'win')).toEqual({refuse: 'the win platform is not available in this build', code: 69})
  })

  test('builds only the platforms the profile enables', () => {
    let built = 0
    const registry = buildRegistry(['win'], {mac: () => (built++, fakeMac)})
    expect(built).toBe(0)
    expect(platformFor(registry, 'mac')).toEqual({refuse: 'the profile does not enable mac', code: 78})
  })
})
