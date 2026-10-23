import {randomBytes} from 'node:crypto'
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync} from 'node:fs'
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

export function fileShareFiles(root: string): IShareFiles {
  const base = resolve(root)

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

  const writeTemp = (temp: string, bytes: Uint8Array): void => {
    const fd = openSync(temp, TEMP_OPEN_FLAGS, 0o644)
    try {
      let written = 0
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written)
    } finally {
      closeSync(fd)
    }
  }

  const write = (path: string, bytes: Uint8Array): void => {
    const full = inside(path, false)
    const dir = dirname(full)
    const temp = join(dir, `.${basename(full)}.${randomBytes(8).toString('hex')}.tmp`)
    try {
      mkdirSync(base, {recursive: true})
      makeRealFolders(dir)
      writeTemp(temp, bytes)
      renameSync(temp, full)
    } catch (error) {
      missingAsUndefined(() => unlinkSync(temp), `remove ${temp}`)
      if (error instanceof VmError) throw error
      throw unavailable(`vm: could not write share file ${full}: ${errorText(error)}`, error)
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
