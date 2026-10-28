import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {daysSinceLastStep, imageVersionsText, parseActivation, parseParallelsEdition, parseParallelsVersion} from './host-facts'

describe('the Parallels version and edition', () => {
  test('reads the version from prlctl --version', () => {
    expect(parseParallelsVersion('prlctl version 26.1.1 (57288)\n')).toBe('26.1.1')
  })

  test('refuses version text it does not know, instead of guessing a version', () => {
    expect(vmErrorFrom(() => parseParallelsVersion('something else')).exitCode).toBe(EXIT.unavailable)
  })

  for (const [text, edition] of [
    ['pro', 'pro'],
    ['Business', 'business'],
    ['STANDARD', 'standard']
  ] as const) {
    test(`reads the ${edition} edition from prlsrvctl info --license --json`, () => {
      expect(parseParallelsEdition(JSON.stringify({status: 'ACTIVE', edition: text, is_trial: 'no'}))).toBe(edition)
    })
  }

  test('reads the edition from the shape measured on Parallels Desktop 27.0.3 (2026-10-26)', () => {
    const measured = {status: 'ACTIVE', cpu_total: 32, max_memory: 131072, edition: 'business', is_trial: 'no', is_volume: 'yes', activation_type: 'LIC_KEY'}
    expect(parseParallelsEdition(JSON.stringify(measured))).toBe('business')
  })

  test('refuses an edition it does not know, so doctor shows a read error and not a pass', () => {
    const refusal = vmErrorFrom(() => parseParallelsEdition(JSON.stringify({License: {state: 'valid', key: 'XXXX'}})))
    expect(refusal.exitCode).toBe(EXIT.unavailable)
    expect(refusal.message).toContain('edition')
  })
})

describe('the Windows activation answer', () => {
  test('license status 1 is activated', () => {
    expect(parseActivation('1')).toBe(true)
  })

  test('any other license status is not activated', () => {
    expect(parseActivation('5\r\n')).toBe(false)
  })

  test('text that is not a license status is no answer', () => {
    expect(parseActivation('')).toBeUndefined()
    expect(parseActivation('Get-CimInstance : Access denied')).toBeUndefined()
  })
})

describe('the days since the last image step', () => {
  const now = new Date('2026-10-24T12:00:00Z')

  test('counts whole days from the newest step marker', () => {
    const state = {steps: {provision: {at: '2026-10-01T12:00:00Z', inputs: {}}, warm: {at: '2026-10-20T11:00:00Z', inputs: {}}}}
    expect(daysSinceLastStep(state, now)).toBe(4)
  })

  test('has no answer for a base with no step marker', () => {
    expect(daysSinceLastStep({steps: {}}, now)).toBeUndefined()
  })
})

describe('the image line of vm up win', () => {
  test('lists the provision inputs, with the tool stamp cut to 12 characters', () => {
    const state = {steps: {provision: {at: '2026-10-24T08:00:00Z', inputs: {pwsh: '7.6.6', node: '24.21.0', guestTools: 'abcdef0123456789abcdef'}}}}
    expect(imageVersionsText(state)).toBe('provisioned 2026-10-24T08:00:00Z: pwsh 7.6.6, node 24.21.0, guestTools abcdef012345')
  })

  test('has no line for a base with no provision marker', () => {
    expect(imageVersionsText({steps: {}})).toBeUndefined()
  })
})
