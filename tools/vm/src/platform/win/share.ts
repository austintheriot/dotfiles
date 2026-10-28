import {randomBytes} from 'node:crypto'
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync, type Stats} from 'node:fs'
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {HOME} from '../../host-home'

export const XFER_ROOT = join(HOME, '.cache', 'vm', 'xfer')
// The isolate step shares XFER_ROOT with every base under this name, and the guest reaches it as \\Mac\<name>.
export const XFER_SHARE_NAME = 'vm-xfer'

export type Share = {hostDir: string; guestUnc: string}

export interface IShareFiles {
  write(path: string, bytes: Uint8Array): void
  // fill writes the whole file through a descriptor to a fresh temp file, which then replaces path by rename.
  writeFrom(path: string, fill: (fd: number) => void): void
  // Undefined when nothing is at path. Throws a VmError with exit 69 for a link or anything but a regular file.
  regularFileSize(path: string): number | undefined
  // Appends the whole regular file at path to fd and returns the byte count. The caller owns fd.
  // Throws a VmError with exit 74 once the file holds more than expectedBytes, because the guest writes the file.
  readInto(path: string, fd: number, expectedBytes: number): number
  // Removes path only while its folder resolves to itself under the real root and path is not a link.
  removeIfContained(path: string): {removed: true} | {removed: false; reason: string}
  read(path: string): Uint8Array | undefined
  modifiedMs(path: string): number | undefined
  list(dir: string): string[]
  remove(dir: string): void
}

const VM_FOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const shareFor = (vm: string): Share => {
  if (!VM_FOLDER_PATTERN.test(vm)) throw new VmError(`vm: ${JSON.stringify(vm)} is not a VM name that can name a share folder`, EXIT.software)
  return {hostDir: join(XFER_ROOT, vm), guestUnc: `\\\\Mac\\${XFER_SHARE_NAME}\\${vm}`}
}

const errnoCode = (error: unknown): string | undefined => (error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined)

const unavailable = (message: string, cause: unknown) => new VmError(message, EXIT.unavailable, {cause})

const missingAsUndefined = <Value>(action: () => Value, describe: string): Value | undefined => {
  try {
    return action()
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return undefined
    throw unavailable(`vm: could not ${describe}: ${errorText(error)}`, error)
  }
}

const TEMP_OPEN_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
const READ_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW
const COPY_CHUNK_BYTES = 1024 * 1024

function writeAll(fd: number, bytes: Uint8Array, count: number): void {
  for (let written = 0; written < count; ) written += writeSync(fd, bytes, written, count - written)
}

export function copyFd(source: number, target: number): number {
  const buffer = new Uint8Array(COPY_CHUNK_BYTES)
  for (let total = 0; ; ) {
    const count = readSync(source, buffer, 0, buffer.length, null)
    if (count === 0) return total
    writeAll(target, buffer, count)
    total += count
  }
}

// Reads at most limit plus one byte, so a guest that keeps appending cannot fill the host disk.
function copyFdBounded(source: number, target: number, limit: number, full: string): number {
  const buffer = new Uint8Array(COPY_CHUNK_BYTES)
  for (let total = 0; ; ) {
    const count = readSync(source, buffer, 0, Math.min(buffer.length, limit + 1 - total), null)
    if (count === 0) return total
    if (total + count > limit) throw new VmError(`vm: share file ${full} holds more than the expected ${limit} bytes, so vm stopped the copy`, EXIT.ioErr)
    writeAll(target, buffer, count)
    total += count
  }
}

function refuseIrregular(full: string, stats: Stats): void {
  if (stats.isSymbolicLink()) throw new VmError(`vm: share file ${full} is a symbolic link, so vm will not read it`, EXIT.unavailable)
  if (!stats.isFile()) throw new VmError(`vm: share file ${full} is not a regular file, so vm will not read it`, EXIT.unavailable)
}

function openNoFollow(full: string): number {
  try {
    return openSync(full, READ_OPEN_FLAGS | constants.O_NONBLOCK)
  } catch (error) {
    if (errnoCode(error) === 'ELOOP') throw new VmError(`vm: share file ${full} is a symbolic link, so vm will not read it`, EXIT.unavailable, {cause: error})
    throw unavailable(`vm: could not open share file ${full}: ${errorText(error)}`, error)
  }
}

// openForRead is the one step between the two folder checks, so a test can swap a share folder around it.
export type ShareFileSteps = {openForRead: (open: (full: string) => number) => (full: string) => number}
const NO_WRAP: ShareFileSteps = {openForRead: open => open}

export function fileShareFiles(root: string, steps: ShareFileSteps = NO_WRAP): IShareFiles {
  const base = resolve(root)
  const openForRead = steps.openForRead(openNoFollow)

  const inside = (path: string, allowRoot: boolean): string => {
    const full = resolve(path)
    const rel = relative(base, full)
    const escapes = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
    if (escapes || (!allowRoot && rel === '')) throw new VmError(`vm: ${full} is outside the share root ${base}`, EXIT.software)
    return full
  }

  // A link anywhere below the root could point a share write at any host path, so vm makes each folder from the root down
  // itself, and refuses one that is a link.
  const makeRealFolders = (dir: string): void => {
    const parts = relative(base, dir).split(sep).filter(part => part !== '')
    parts.reduce((current, part) => {
      const next = join(current, part)
      const stats = missingAsUndefined(() => lstatSync(next), `read share folder ${next}`)
      if (stats === undefined) mkdirSync(next)
      else if (stats.isSymbolicLink()) throw new VmError(`vm: share folder ${next} is a symbolic link, so vm will not write through it`, EXIT.unavailable)
      else if (!stats.isDirectory()) throw new VmError(`vm: share path ${next} is not a folder`, EXIT.unavailable)
      return next
    }, base)
  }

  const writeTemp = (temp: string, fill: (fd: number) => void): void => {
    const fd = openSync(temp, TEMP_OPEN_FLAGS, 0o644)
    try {
      fill(fd)
    } finally {
      closeSync(fd)
    }
  }

  const writeFrom = (path: string, fill: (fd: number) => void): void => {
    const full = inside(path, false)
    const dir = dirname(full)
    const temp = join(dir, `.${basename(full)}.${randomBytes(8).toString('hex')}.tmp`)
    try {
      mkdirSync(base, {recursive: true})
      makeRealFolders(dir)
      writeTemp(temp, fill)
      renameSync(temp, full)
    } catch (error) {
      missingAsUndefined(() => unlinkSync(temp), `remove ${temp}`)
      if (error instanceof VmError) throw error
      throw unavailable(`vm: could not write share file ${full}: ${errorText(error)}`, error)
    }
  }

  const write = (path: string, bytes: Uint8Array): void => writeFrom(path, fd => writeAll(fd, bytes, bytes.length))

  const regularFileSize = (path: string): number | undefined => {
    const full = inside(path, false)
    const stats = missingAsUndefined(() => lstatSync(full), `read share file ${full}`)
    if (stats === undefined) return undefined
    refuseIrregular(full, stats)
    return stats.size
  }

  // The guest can replace a share folder with a link, so the folder must resolve to itself under the real root,
  // before and after the open that follows no link at the file name.
  const linkedFolderReason = (full: string): string | undefined => {
    const expected = join(realpathSync(base), relative(base, dirname(full)))
    const resolved = missingAsUndefined(() => realpathSync(dirname(full)), `resolve share folder ${dirname(full)}`)
    return resolved === expected ? undefined : `share folder ${dirname(full)} resolves to ${resolved ?? 'nothing'}`
  }

  const refuseLinkedFolder = (full: string): void => {
    const reason = linkedFolderReason(full)
    if (reason !== undefined) throw new VmError(`vm: ${reason}, so vm will not read through it`, EXIT.unavailable)
  }

  const removeIfContained = (path: string): {removed: true} | {removed: false; reason: string} => {
    const full = inside(path, false)
    const stats = missingAsUndefined(() => lstatSync(full), `read share path ${full}`)
    if (stats === undefined) return {removed: true}
    const folderReason = linkedFolderReason(full)
    if (folderReason !== undefined) return {removed: false, reason: folderReason}
    if (stats.isSymbolicLink()) return {removed: false, reason: `${full} is a symbolic link`}
    try {
      rmSync(full, {recursive: true, force: true})
    } catch (error) {
      throw unavailable(`vm: could not remove share path ${full}: ${errorText(error)}`, error)
    }
    return {removed: true}
  }

  // A folder swapped to a link for the open and back before the second check leaves the descriptor on another file.
  const refuseOtherFile = (full: string, opened: Stats): void => {
    const named = missingAsUndefined(() => lstatSync(full), `read share file ${full}`)
    if (named === undefined || named.dev !== opened.dev || named.ino !== opened.ino) throw new VmError(`vm: share file ${full} changed while vm opened it, so vm will not read it`, EXIT.unavailable)
  }

  const readInto = (path: string, target: number, expectedBytes: number): number => {
    const full = inside(path, false)
    refuseLinkedFolder(full)
    const fd = openForRead(full)
    try {
      const opened = fstatSync(fd)
      refuseIrregular(full, opened)
      refuseLinkedFolder(full)
      refuseOtherFile(full, opened)
      return copyFdBounded(fd, target, expectedBytes, full)
    } finally {
      closeSync(fd)
    }
  }

  const read = (path: string): Uint8Array | undefined => {
    const full = inside(path, false)
    return missingAsUndefined(() => {
      const fd = openSync(full, READ_OPEN_FLAGS)
      try {
        if (!fstatSync(fd).isFile()) throw new Error('it is not a regular file')
        return new Uint8Array(readFileSync(fd))
      } finally {
        closeSync(fd)
      }
    }, `read share file ${full}`)
  }

  return {
    write,
    writeFrom,
    regularFileSize,
    readInto,
    removeIfContained,
    read,
    modifiedMs: path => {
      const full = inside(path, false)
      return missingAsUndefined(() => lstatSync(full).mtimeMs, `read the modification time of ${full}`)
    },
    list: dir => {
      const full = inside(dir, true)
      return missingAsUndefined(() => readdirSync(full), `list share folder ${full}`) ?? []
    },
    remove: dir => {
      const full = inside(dir, false)
      try {
        rmSync(full, {recursive: true, force: true})
      } catch (error) {
        throw unavailable(`vm: could not remove share folder ${full}: ${errorText(error)}`, error)
      }
    }
  }
}
