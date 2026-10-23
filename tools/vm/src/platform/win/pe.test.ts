import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {peSubsystem, withPeSubsystem} from './pe'

const PE_OFFSET = 0x80
const SUBSYSTEM_OFFSET = PE_OFFSET + 24 + 68

const syntheticPe = (subsystem: number): Uint8Array => {
  const image = new Uint8Array(PE_OFFSET + 24 + 96)
  const view = new DataView(image.buffer)
  image[0] = 0x4d
  image[1] = 0x5a
  view.setUint32(0x3c, PE_OFFSET, true)
  image.set([0x50, 0x45, 0, 0], PE_OFFSET)
  for (let i = PE_OFFSET + 4; i < image.length; i++) image[i] = i % 251
  view.setUint16(SUBSYSTEM_OFFSET, subsystem, true)
  return image
}

describe('peSubsystem', () => {
  test('reads the console subsystem', () => {
    expect(peSubsystem(syntheticPe(3))).toBe('console')
  })

  test('reads the gui subsystem', () => {
    expect(peSubsystem(syntheticPe(2))).toBe('gui')
  })

  test('reports an unknown subsystem value', () => {
    expect(peSubsystem(syntheticPe(9))).toEqual({kind: 'other', value: 9})
  })

  test('refuses a file without MZ', () => {
    const image = syntheticPe(3)
    image[0] = 0
    expect(peSubsystem(image)).toEqual({kind: 'not-pe', reason: 'missing MZ header'})
  })

  test('refuses an e_lfanew past the end', () => {
    const image = syntheticPe(3)
    new DataView(image.buffer).setUint32(0x3c, image.length, true)
    expect(peSubsystem(image)).toEqual({kind: 'not-pe', reason: `e_lfanew ${image.length} is past the end of the ${image.length} byte file`})
  })

  test('refuses a file that is too short for a DOS header', () => {
    expect(peSubsystem(new Uint8Array([0x4d, 0x5a]))).toEqual({kind: 'not-pe', reason: 'file is shorter than a DOS header'})
  })

  test('refuses a missing PE signature', () => {
    const image = syntheticPe(3)
    image[PE_OFFSET] = 0
    expect(peSubsystem(image)).toEqual({kind: 'not-pe', reason: `missing PE signature at ${PE_OFFSET}`})
  })
})

describe('withPeSubsystem', () => {
  test('patches console to gui and leaves every other byte unchanged', () => {
    const original = syntheticPe(3)
    const patched = withPeSubsystem(original, 'gui')
    expect(peSubsystem(patched)).toBe('gui')
    const changed = [...patched.keys()].filter(index => patched[index] !== original[index])
    expect(changed).toEqual([SUBSYSTEM_OFFSET])
  })

  test('returns a new array and leaves the input untouched', () => {
    const original = syntheticPe(3)
    const patched = withPeSubsystem(original, 'gui')
    expect(patched).not.toBe(original)
    expect(peSubsystem(original)).toBe('console')
  })

  test('patches gui back to console', () => {
    expect(peSubsystem(withPeSubsystem(syntheticPe(2), 'console'))).toBe('console')
  })

  test('throws a software error on a non-PE input', () => {
    const image = syntheticPe(3)
    image[1] = 0
    const failure = (() => {
      try {
        withPeSubsystem(image, 'gui')
      } catch (error) {
        return error
      }
    })()
    expect(failure).toBeInstanceOf(VmError)
    expect(failure instanceof VmError && failure.exitCode).toBe(EXIT.software)
  })
})
