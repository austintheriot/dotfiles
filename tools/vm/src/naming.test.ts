import {describe, expect, test} from 'bun:test'
import {VmError} from './errors'
import {EXIT, PULL_DIR} from './config'
import {vmErrorFrom} from './test-support/vm-error'
import {baseName, LEGACY_BASE, legacyVmName, parseVmName, recordOutput, requireStepName, stepNameDecision, vmName, type PlatformName} from './naming'

const PLATFORMS: PlatformName[] = ['mac', 'win']

describe('vmName and parseVmName', () => {
  for (const pr of [1, 42, 990001]) {
    for (const platform of PLATFORMS) {
      test(`round trips pr ${pr} on ${platform}`, () => {
        const id = {pr, platform}
        expect(vmName(id)).toBe(`pr-qa-${pr}-${platform}`)
        expect(parseVmName(vmName(id))).toEqual({kind: 'current', id})
      })
    }
  }

  test('reads the legacy name as mac', () => {
    expect(parseVmName('pr-qa-12')).toEqual({kind: 'legacy', id: {pr: 12, platform: 'mac'}})
  })

  for (const name of ['pr-qa-base', 'pr-qa-base-mac', 'pr-qa-base-win-1', 'pr-qa-12-linux', 'pr-qa-012-mac', 'pr-qa--mac', 'pr-qa-12-mac.pvm', 'xpr-qa-12-mac', 'pr-qa-12345678901234567-mac', 'pr-qa-12345678901234567']) {
    test(`${name} is not a QA VM`, () => {
      expect(parseVmName(name)).toBeUndefined()
    })
  }
})

describe('stepNameDecision', () => {
  for (const step of ['1', '2a', 'open-settings', 'A'.repeat(32)]) {
    test(`accepts ${step}`, () => {
      expect(stepNameDecision(step)).toEqual({ok: true, step: requireStepName(step)})
    })
  }

  for (const step of ['', '../victim', 'x/../../../../Users/someone', '/Users/someone', 'a b', 'a.b', 'step\n', 'A'.repeat(33)]) {
    test(`refuses ${JSON.stringify(step)}, so no host path can leave the video directory`, () => {
      expect(stepNameDecision(step)).toEqual({ok: false, reason: `a step name is 1 to 32 letters, digits, or dashes, got ${JSON.stringify(step)}`})
    })
  }

  test('refuses a value that is not a string', () => {
    for (const value of [1, undefined, null, {step: '1'}]) expect(stepNameDecision(value).ok).toBe(false)
  })

  test('requireStepName exits 64 for a bad name', () => {
    expect(vmErrorFrom(() => requireStepName('../x')).exitCode).toBe(EXIT.usage)
  })
})

describe('recordOutput', () => {
  test('names the step video after the VM', () => {
    expect(recordOutput({pr: 7, platform: 'mac'}, requireStepName('2a'))).toBe(`${PULL_DIR}/pr-qa-7-mac-step-2a.mp4`)
  })

  test('differs between platforms for one PR and step', () => {
    expect(recordOutput({pr: 7, platform: 'win'}, requireStepName('2a'))).not.toBe(recordOutput({pr: 7, platform: 'mac'}, requireStepName('2a')))
  })

  test('writes under the pull directory it is given', () => {
    expect(recordOutput({pr: 7, platform: 'mac'}, requireStepName('2a'), '/tmp/elsewhere')).toBe('/tmp/elsewhere/pr-qa-7-mac-step-2a.mp4')
  })
})

describe('baseName', () => {
  test('names the mac base without a slot', () => {
    expect(baseName('mac')).toBe('pr-qa-base-mac')
  })

  test('names a win base slot', () => {
    expect(baseName('win', 2)).toBe('pr-qa-base-win-2')
  })

  test('refuses a win base without a slot', () => {
    try {
      baseName('win')
      throw new Error('baseName did not throw')
    } catch (error) {
      expect(error).toBeInstanceOf(VmError)
      expect((error as VmError).exitCode).toBe(64)
    }
  })

  test('keeps the live legacy base name', () => {
    expect(LEGACY_BASE).toBe('pr-qa-base')
  })
})

describe('input validation', () => {
  const exitCodeOf = (action: () => unknown): number | undefined => {
    try {
      action()
    } catch (error) {
      return error instanceof VmError ? error.exitCode : undefined
    }
    return undefined
  }

  for (const slot of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    test(`baseName refuses win slot ${slot}`, () => {
      expect(exitCodeOf(() => baseName('win', slot))).toBe(64)
    })
  }

  for (const pr of [0, -3, 2.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    test(`vmName refuses pr ${pr}`, () => {
      expect(exitCodeOf(() => vmName({pr, platform: 'mac'}))).toBe(64)
    })
  }
})

describe('legacyVmName', () => {
  test('is the bare name that parseVmName reads as legacy', () => {
    expect(legacyVmName({pr: 12, platform: 'mac'})).toBe('pr-qa-12')
    expect(parseVmName(legacyVmName({pr: 12, platform: 'mac'}))).toEqual({kind: 'legacy', id: {pr: 12, platform: 'mac'}})
  })

  test('refuses a PR number that vmName refuses', () => {
    expect(() => legacyVmName({pr: 0, platform: 'mac'})).toThrow(VmError)
  })
})
