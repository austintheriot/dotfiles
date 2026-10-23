import {closeSync, constants, fstatSync, openSync, readSync} from 'node:fs'
import {basename} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'

export type TailOptions = {pollMs: number; drainDeadlineMs: number; clock: () => number; sleep: (ms: number) => Promise<void>}

const READ_CHUNK_BYTES = 64 * 1024

const errnoCode = (error: unknown): string | undefined => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined)

const openRegular = (path: string): number | undefined => {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw new VmError(`could not open output file ${basename(path)}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
  if (!fstatSync(fd).isFile()) {
    closeSync(fd)
    throw new VmError(`output file ${basename(path)} is not a regular file`, EXIT.unavailable)
  }
  return fd
}

const readUpTo = (fd: number, offset: number, limit: number, sink: (bytes: Uint8Array) => void): number => {
  let total = 0
  while (total < limit) {
    const buffer = new Uint8Array(Math.min(READ_CHUNK_BYTES, limit - total))
    let count: number
    try {
      count = readSync(fd, buffer, 0, buffer.length, offset + total)
    } catch (error) {
      throw new VmError(`could not read output file: ${errorText(error)}`, EXIT.unavailable, {cause: error})
    }
    if (count === 0) break
    sink(buffer.subarray(0, count))
    total += count
  }
  return total
}

export const tailFile = async (path: string, sink: (bytes: Uint8Array) => void, expected: () => number | undefined, options: TailOptions): Promise<void> => {
  let fd: number | undefined
  let offset = 0
  let deadlineAt: number | undefined
  try {
    for (;;) {
      const target = expected()
      if (target !== undefined && deadlineAt === undefined) deadlineAt = options.clock() + options.drainDeadlineMs
      if (target !== undefined && offset >= target) return
      fd = fd ?? openRegular(path)
      if (fd !== undefined) offset += readUpTo(fd, offset, target === undefined ? Number.MAX_SAFE_INTEGER : target - offset, sink)
      if (target !== undefined && offset >= target) return
      if (target !== undefined && deadlineAt !== undefined && options.clock() >= deadlineAt) {
        throw new VmError(`output file ${basename(path)} has ${offset} of ${target} bytes after the exit file`, EXIT.unavailable)
      }
      await options.sleep(options.pollMs)
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
