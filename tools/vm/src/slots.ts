import {randomUUID} from 'node:crypto'
import {closeSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import type {Slot} from './admission'
import {EXIT} from './config'
import {LEASE_DIR} from './host-home'
import {errorText, VmError} from './errors'
import type {Owner} from './lease'

export const SLOT_DIR = join(LEASE_DIR, '..', 'vm-slots')

const SLOT_FILE = /^win-([1-9][0-9]*)\.json$/
const slotPath = (dir: string, slot: number): string => join(dir, `win-${slot}.json`)

const Count = z.number().int().positive().safe()
const OwnerFields = z.object({pid: Count, started: z.string()})
const SlotFile = z.object({version: z.literal(1), vm: z.string().min(1), owner: OwnerFields.optional(), admitter: OwnerFields.optional()})

const errorCode = (error: unknown): unknown => (error instanceof Error && 'code' in error ? error.code : undefined)

const slotText = (record: Slot): string =>
  `${JSON.stringify({version: 1, vm: record.vm, ...(record.owner === undefined ? {} : {owner: record.owner}), ...(record.admitter === undefined ? {} : {admitter: record.admitter})})}\n`

const slotRecord = (slot: number, vm: string, owner: Owner | undefined, admitter: Owner | undefined): Slot => ({
  slot,
  vm,
  ...(owner === undefined ? {} : {owner}),
  ...(admitter === undefined ? {} : {admitter})
})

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

function writeTemp(path: string, text: string): void {
  const fd = openSync(path, 'wx')
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function publish(tempPath: string, path: string): boolean {
  try {
    linkSync(tempPath, path)
    return true
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    throw slotWriteError('create', path, error)
  }
}

// The slot file is a hard link to a complete, synced temp file, so it never exists empty or half written.
// The link fails with EEXIST when another take won, which makes it the claim.
export function takeSlot(dir: string, record: Slot, beforePublish: (tempPath: string) => void = () => {}): boolean {
  const path = slotPath(dir, record.slot)
  const tempPath = join(dir, `.win-${record.slot}.${process.pid}.${randomUUID()}.tmp`)
  try {
    try {
      mkdirSync(dir, {recursive: true})
      writeTemp(tempPath, slotText(record))
    } catch (error) {
      throw slotWriteError('write', path, error)
    }
    beforePublish(tempPath)
    if (!publish(tempPath, path)) return false
    try {
      syncDirectory(dir)
    } catch (error) {
      rmSync(path, {force: true})
      throw slotWriteError('write', path, error)
    }
    return true
  } finally {
    rmSync(tempPath, {force: true})
  }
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
  const {vm, owner, admitter} = parsed.data
  return [slotRecord(slot, vm, owner, admitter)]
}

export const readSlots = (dir: string): Slot[] =>
  slotFiles(dir)
    .sort((left, right) => left.slot - right.slot)
    .flatMap(({file, slot}) => readSlot(dir, file, slot))

export const releaseSlot = (dir: string, slot: number): void => rmSync(slotPath(dir, slot), {force: true})

export interface ISlotStore {
  read(): Slot[]
  take(record: Slot): boolean
  // Deletes the file only while it still names the holder that was checked.
  release(checked: Slot): void
}

const sameProcess = (left: Owner | undefined, right: Owner | undefined): boolean => left?.pid === right?.pid && left?.started === right?.started

export const sameSlotHolder = (left: Slot, right: Slot): boolean =>
  left.slot === right.slot && left.vm === right.vm && sameProcess(left.owner, right.owner) && sameProcess(left.admitter, right.admitter)

export const fileSlotStore = (dir: string): ISlotStore => ({
  read: () => readSlots(dir),
  take: record => takeSlot(dir, record),
  release: checked => {
    if (readSlots(dir).some(current => sameSlotHolder(current, checked))) releaseSlot(dir, checked.slot)
  }
})

export const FILE_SLOTS = fileSlotStore(SLOT_DIR)
