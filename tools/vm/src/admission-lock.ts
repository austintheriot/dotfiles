import {dlopen, read} from 'bun:ffi'
import {closeSync, mkdirSync, openSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {EXIT, LEASE_DIR} from './config'
import {errorText, VmError} from './errors'

export type AdmissionLock = <Result>(body: () => Promise<Result>) => Promise<Result>

export const ADMISSION_LOCK_FILE = join(LEASE_DIR, 'admission.lock')

const LOCK_EX = 2
const LOCK_NB = 4
const EINTR = 4
const EWOULDBLOCK = 35

const libc = dlopen('libc.dylib', {
  flock: {args: ['i32', 'i32'], returns: 'i32'},
  __error: {args: [], returns: 'ptr'}
})

const lastErrno = (): number => {
  const pointer = libc.symbols.__error()
  return pointer === null ? -1 : read.i32(pointer, 0)
}

type FlockResult = {ok: true} | {ok: false; errno: number}

function flock(fd: number, operation: number): FlockResult {
  if (libc.symbols.flock(fd, operation) === 0) return {ok: true}
  const errno = lastErrno()
  return errno === EINTR ? flock(fd, operation) : {ok: false, errno}
}

function openLockFile(path: string): number {
  try {
    mkdirSync(dirname(path), {recursive: true})
    return openSync(path, 'a')
  } catch (error) {
    throw new VmError(`could not open the admission lock ${path}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

function lockOrThrow(fd: number, path: string, report: (message: string) => void): void {
  const now = flock(fd, LOCK_EX | LOCK_NB)
  if (now.ok) return
  if (now.errno !== EWOULDBLOCK) throw new VmError(`could not lock ${path}: flock failed with errno ${now.errno}`, EXIT.unavailable)
  report(`waiting for another vm up to finish its admission (${path})`)
  const waited = flock(fd, LOCK_EX)
  if (!waited.ok) throw new VmError(`could not lock ${path}: flock failed with errno ${waited.errno}`, EXIT.unavailable)
}

// Lock order: take the admission lock before any per-VM lock, never after one. A command that holds a
// per-VM lock and then waits here can deadlock with a vm up that holds this lock and waits for that per-VM lock.
// The kernel drops a flock when its process exits, so a killed vm up never leaves the lock held.
export const flockOn =
  (path: string, report: (message: string) => void = message => console.error(message)): AdmissionLock =>
  async body => {
    const fd = openLockFile(path)
    try {
      lockOrThrow(fd, path, report)
      return await body()
    } finally {
      closeSync(fd)
    }
  }

export const withAdmissionLock: AdmissionLock = flockOn(ADMISSION_LOCK_FILE)
