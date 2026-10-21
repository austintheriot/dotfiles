import {EXIT} from '../config'
import {VmError} from '../errors'
import {leaseId, shouldRelease, type StoredLease} from '../lease'
import type {ILeaseLock, ILeaseStore} from '../leases'
import {vmName} from '../naming'

// afterRead runs after the snapshot is taken, so a test can change the files in the gap after a read.
export function createMemoryLeases(initial: StoredLease[], afterRead: () => void = () => {}) {
  const files = new Map(initial.map(stored => [stored.file, stored]))
  const store: ILeaseStore = {
    read: () => {
      const snapshot = [...files.values()]
      afterRead()
      return snapshot
    },
    write: lease => {
      const written: StoredLease = {file: `${vmName(leaseId(lease))}.json`, id: leaseId(lease), kind: 'known', lease}
      files.set(written.file, written)
      return written
    },
    release: checked => {
      if (shouldRelease(checked, files.get(checked.file))) files.delete(checked.file)
    }
  }
  return {files, store}
}

export function createMemoryLock() {
  const held = new Set<string>()
  const holdFree = <Result>(name: string, body: () => Result): Result => {
    held.add(name)
    try {
      return body()
    } finally {
      held.delete(name)
    }
  }
  const lock: ILeaseLock = {
    hold: (id, body) => {
      const name = vmName(id)
      if (held.has(name)) throw new VmError(`${name} is locked by another vm command`, EXIT.inUse)
      return holdFree(name, body)
    },
    tryHold: (id, body) => {
      const name = vmName(id)
      return held.has(name) ? {held: false} : {held: true, result: holdFree(name, body)}
    }
  }
  return {held, lock}
}
