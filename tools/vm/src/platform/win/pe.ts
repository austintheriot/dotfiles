import {EXIT} from '../../config'
import {VmError} from '../../errors'

export type PeSubsystem = 'gui' | 'console'
export type PeSubsystemReading = PeSubsystem | {kind: 'other'; value: number} | {kind: 'not-pe'; reason: string}

const SUBSYSTEM_VALUES: Record<PeSubsystem, number> = {gui: 2, console: 3}
const DOS_HEADER_BYTES = 64
const E_LFANEW_OFFSET = 0x3c
const OPTIONAL_HEADER_FROM_SIGNATURE = 24
const SUBSYSTEM_FROM_OPTIONAL_HEADER = 68

type Located = {kind: 'located'; subsystemOffset: number} | {kind: 'not-pe'; reason: string}

const locateSubsystem = (image: Uint8Array): Located => {
  if (image.length < DOS_HEADER_BYTES) return {kind: 'not-pe', reason: 'file is shorter than a DOS header'}
  if (image[0] !== 0x4d || image[1] !== 0x5a) return {kind: 'not-pe', reason: 'missing MZ header'}
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength)
  const signatureOffset = view.getUint32(E_LFANEW_OFFSET, true)
  const subsystemOffset = signatureOffset + OPTIONAL_HEADER_FROM_SIGNATURE + SUBSYSTEM_FROM_OPTIONAL_HEADER
  if (subsystemOffset + 2 > image.length) return {kind: 'not-pe', reason: `e_lfanew ${signatureOffset} is past the end of the ${image.length} byte file`}
  const signature = [0x50, 0x45, 0, 0]
  if (signature.some((byte, index) => image[signatureOffset + index] !== byte)) return {kind: 'not-pe', reason: `missing PE signature at ${signatureOffset}`}
  return {kind: 'located', subsystemOffset}
}

export const peSubsystem = (image: Uint8Array): PeSubsystemReading => {
  const located = locateSubsystem(image)
  if (located.kind === 'not-pe') return located
  const value = new DataView(image.buffer, image.byteOffset, image.byteLength).getUint16(located.subsystemOffset, true)
  if (value === SUBSYSTEM_VALUES.gui) return 'gui'
  if (value === SUBSYSTEM_VALUES.console) return 'console'
  return {kind: 'other', value}
}

export const withPeSubsystem = (image: Uint8Array, subsystem: PeSubsystem): Uint8Array => {
  const located = locateSubsystem(image)
  if (located.kind === 'not-pe') throw new VmError(`cannot patch the PE subsystem: ${located.reason}`, EXIT.software)
  const patched = image.slice()
  new DataView(patched.buffer).setUint16(located.subsystemOffset, SUBSYSTEM_VALUES[subsystem], true)
  return patched
}
