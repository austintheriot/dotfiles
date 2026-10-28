import {dlopen, read} from 'bun:ffi'
import {closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {ADMISSION_WAIT_MS} from './admission-budget'
import {EXIT} from './config'
import {LEASE_DIR} from './host-home'
import {errorText, VmError} from './errors'

export type AdmissionLock = <Result>(body: () => Promise<Result>) => Promise<Result>

export const ADMISSION_LOCK_FILE = join(LEASE_DIR, 'admission.lock')

export const ADMISSION_POLL_MS = 250

export type AdmissionLockOptions = {report?: (message: string) => void; deadlineMs?: number; pollMs?: number}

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

const flockFailure = (path: string, errno: number): VmError => new VmError(`could not lock ${path}: flock failed with errno ${errno}`, EXIT.unavailable)

const holderText = (path: string): string => {
  try {
    const pid = readFileSync(path, 'utf8').trim()
    return pid === '' ? 'an unknown pid' : `pid ${pid}`
  } catch {
    return 'an unknown pid'
  }
}

// A blocking flock would ignore the deadline, so the wait polls the non-blocking form.
async function lockOrThrow(fd: number, path: string, options: Required<AdmissionLockOptions>): Promise<void> {
  const deadline = Date.now() + options.deadlineMs
  for (let attempt = 0; ; attempt += 1) {
    const now = flock(fd, LOCK_EX | LOCK_NB)
    if (now.ok) return
    if (now.errno !== EWOULDBLOCK) throw flockFailure(path, now.errno)
    if (attempt === 0) options.report(`waiting for another vm up to finish its admission (${path})`)
    if (Date.now() >= deadline) {
      throw new VmError(`gave up after ${options.deadlineMs / 1000} s waiting for the admission lock ${path}, held by ${holderText(path)}. Retry when that vm up finishes`, EXIT.tempFail)
    }
    await Bun.sleep(options.pollMs)
  }
}

// Only for the timeout message: the flock is the lock, and the pid can be stale or partly written.
function recordHolder(fd: number): void {
  try {
    ftruncateSync(fd, 0)
    writeSync(fd, `${process.pid}\n`)
  } catch {
    // A missing pid only makes the timeout message say "an unknown pid".
  }
}

// Lock order: take the admission lock before any per-VM lock, never after one. A command that holds a
// per-VM lock and then waits here can deadlock with a vm up that holds this lock and waits for that per-VM lock.
// The kernel drops a flock when its process exits, so a killed vm up never leaves the lock held.
export const flockOn =
  (path: string, options: AdmissionLockOptions = {}): AdmissionLock =>
  async body => {
    const fd = openLockFile(path)
    try {
      await lockOrThrow(fd, path, {report: message => console.error(message), deadlineMs: ADMISSION_WAIT_MS, pollMs: ADMISSION_POLL_MS, ...options})
      recordHolder(fd)
      return await body()
    } finally {
      closeSync(fd)
    }
  }

// For a reader that must not wait: returns the release, or undefined while another process holds the lock.
export function tryFlockOn(path: string): (() => void) | undefined {
  const fd = openLockFile(path)
  const taken = flock(fd, LOCK_EX | LOCK_NB)
  if (taken.ok) return () => closeSync(fd)
  closeSync(fd)
  if (taken.errno === EWOULDBLOCK) return undefined
  throw flockFailure(path, taken.errno)
}

export const withAdmissionLock: AdmissionLock = flockOn(ADMISSION_LOCK_FILE)
