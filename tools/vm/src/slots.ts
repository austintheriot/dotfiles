import {closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import type {Slot} from './admission'
import {EXIT, LEASE_DIR} from './config'
import {errorText, VmError} from './errors'
import type {Owner} from './lease'

export const SLOT_DIR = join(LEASE_DIR, '..', 'vm-slots')

const SLOT_FILE = /^win-([1-9][0-9]*)\.json$/
const slotPath = (dir: string, slot: number): string => join(dir, `win-${slot}.json`)

const Count = z.number().int().positive().safe()
const SlotFile = z.object({version: z.literal(1), vm: z.string().min(1), owner: z.object({pid: Count, started: z.string()}).optional()})

const errorCode = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined)

const slotText = (vm: string, owner: Owner | undefined): string => `${JSON.stringify(owner === undefined ? {version: 1, vm} : {version: 1, vm, owner})}\n`

// 74 means free disk below the floor everywhere in vm, so only a full disk earns it.
export const slotWriteExit = (error: unknown): typeof EXIT.ioErr | typeof EXIT.unavailable => (errorCode(error) === 'ENOSPC' ? EXIT.ioErr : EXIT.unavailable)

const slotWriteError = (action: string, path: string, error: unknown): VmError =>
  new VmError(`could not ${action} the slot file ${path}: ${errorText(error)}`, slotWriteExit(error), {cause: error})

// The file's own fsync does not persist its directory entry, so a crash could lose a slot the lease names.
function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function writeAndSync(dir: string, path: string, fd: number, text: string): void {
  try {
    writeSync(fd, text)
    fsyncSync(fd)
    syncDirectory(dir)
  } catch (error) {
    rmSync(path, {force: true})
    throw slotWriteError('write', path, error)
  } finally {
    closeSync(fd)
  }
}

// The exclusive create is the claim: of two takes of one slot, only one creates the file.
export function takeSlot(dir: string, slot: number, vm: string, owner: Owner | undefined): boolean {
  const path = slotPath(dir, slot)
  const opened = (() => {
    try {
      mkdirSync(dir, {recursive: true})
      return openSync(path, 'wx')
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return undefined
      throw slotWriteError('create', path, error)
    }
  })()
  if (opened === undefined) return false
  writeAndSync(dir, path, opened, slotText(vm, owner))
  return true
}

function slotFiles(dir: string): {file: string; slot: number}[] {
  try {
    return readdirSync(dir).flatMap(file => {
      const match = SLOT_FILE.exec(file)
      return match?.[1] === undefined ? [] : [{file, slot: Number(match[1])}]
    })
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return []
    throw new VmError(`could not read the slot directory ${dir}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// A slot file that cannot be read still holds its slot, so it refuses instead of counting as free.
function readSlot(dir: string, file: string, slot: number): Slot[] {
  const path = join(dir, file)
  const text = (() => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined
      throw new VmError(`could not read the slot file ${path}: ${errorText(error)}`, EXIT.unavailable, {cause: error})
    }
  })()
  if (text === undefined) return []
  const parsed = SlotFile.safeParse(parseJson(text))
  if (!parsed.success) throw new VmError(`the slot file ${path} is not valid, so slot ${slot} has an unknown holder. If no vm command uses slot ${slot}, remove ${path}`, EXIT.unavailable)
  const {vm, owner} = parsed.data
  return [owner === undefined ? {slot, vm} : {slot, vm, owner}]
}

export const readSlots = (dir: string): Slot[] =>
  slotFiles(dir)
    .sort((left, right) => left.slot - right.slot)
    .flatMap(({file, slot}) => readSlot(dir, file, slot))

export const releaseSlot = (dir: string, slot: number): void => rmSync(slotPath(dir, slot), {force: true})

export interface ISlotStore {
  read(): Slot[]
  take(slot: number, vm: string, owner: Owner | undefined): boolean
  // Deletes the file only while it still names the holder that was checked.
  release(checked: Slot): void
}

const sameHolder = (left: Slot, right: Slot): boolean =>
  left.slot === right.slot && left.vm === right.vm && left.owner?.pid === right.owner?.pid && left.owner?.started === right.owner?.started

export const fileSlotStore = (dir: string): ISlotStore => ({
  read: () => readSlots(dir),
  take: (slot, vm, owner) => takeSlot(dir, slot, vm, owner),
  release: checked => {
    if (readSlots(dir).some(current => sameHolder(current, checked))) releaseSlot(dir, checked.slot)
  }
})

export const FILE_SLOTS = fileSlotStore(SLOT_DIR)
