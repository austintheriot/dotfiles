import {VmError} from '../errors'

export function vmErrorFrom(action: () => unknown): VmError {
  try {
    action()
  } catch (error) {
    if (error instanceof VmError) return error
    throw error
  }
  throw new Error('expected a VmError, but the action returned')
}

export async function rejectionOf(action: () => Promise<unknown>): Promise<VmError> {
  try {
    await action()
  } catch (error) {
    if (error instanceof VmError) return error
    throw error
  }
  throw new Error('expected a VmError, but the action resolved')
}
