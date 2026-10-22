import type {Slot} from '../admission'
import type {AdmissionLock} from '../admission-lock'
import {EXIT} from '../config'
import {VmError} from '../errors'
import {leaseId, shouldRelease, type StoredLease} from '../lease'
import type {ILeaseLock, ILeaseStore} from '../leases'
import {vmName} from '../naming'
import type {ISlotStore} from '../slots'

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

// held is every lock any process holds, so a test can add a name to stand for another vm command.
// Each process view tracks its own locks, which is what holdsAny reports.
export function createMemoryLock() {
  const held = new Set<string>()
  const processView = (): ILeaseLock => {
    const mine = new Set<string>()
    const holdFree = <Result>(name: string, body: () => Result): Result => {
      held.add(name)
      mine.add(name)
      try {
        return body()
      } finally {
        held.delete(name)
        mine.delete(name)
      }
    }
    return {
      hold: (id, body) => {
        const name = vmName(id)
        if (held.has(name)) throw new VmError(`${name} is locked by another vm command`, EXIT.inUse)
        return holdFree(name, body)
      },
      tryHold: (id, body) => {
        const name = vmName(id)
        return held.has(name) ? {held: false} : {held: true, result: holdFree(name, body)}
      },
      holdsAny: () => mine.size > 0
    }
  }
  return {held, lock: processView(), otherProcess: processView}
}

// Serializes bodies the way the host flock does, so a test can start two ups and see the second wait.
export function createMemoryAdmission() {
  const queue = {tail: Promise.resolve(), holding: false}
  const admission: AdmissionLock = body => {
    const result = queue.tail.then(async () => {
      queue.holding = true
      try {
        return await body()
      } finally {
        queue.holding = false
      }
    })
    queue.tail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
  return {admission, queue}
}

export function createMemorySlots(initial: Slot[]) {
  const files = new Map(initial.map(slot => [slot.slot, slot]))
  const store: ISlotStore = {
    read: () => [...files.values()].sort((left, right) => left.slot - right.slot),
    take: (slot, vm, owner) => {
      if (files.has(slot)) return false
      files.set(slot, owner === undefined ? {slot, vm} : {slot, vm, owner})
      return true
    },
    release: checked => {
      const current = files.get(checked.slot)
      if (current !== undefined && current.vm === checked.vm && current.owner?.pid === checked.owner?.pid) files.delete(checked.slot)
    }
  }
  return {files, store}
}
