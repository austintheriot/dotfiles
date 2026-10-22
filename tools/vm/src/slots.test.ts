import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {flockOn} from './admission-lock'
import {EXIT} from './config'
import {VmError} from './errors'
import type {Owner} from './lease'
import {fileSlotStore, readSlots, releaseSlot, takeSlot} from './slots'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const SELF: Owner = {pid: 100, started: STARTED}
const OTHER: Owner = {pid: 200, started: STARTED}

async function withTempDir<Result>(body: (root: string) => Result | Promise<Result>): Promise<Result> {
  const root = mkdtempSync(join(tmpdir(), 'vm-slots-'))
  try {
    return await body(root)
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

describe('slot files', () => {
  test('two takes of slot 1 give true, then false', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      expect(takeSlot(dir, 1, 'pr-qa-5-win', SELF)).toBe(true)
      expect(takeSlot(dir, 1, 'pr-qa-6-win', OTHER)).toBe(false)
      expect(readSlots(dir)).toEqual([{slot: 1, vm: 'pr-qa-5-win', owner: SELF}])
    })
  })

  test('readSlots returns what was written, including a slot with no owner', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      takeSlot(dir, 2, 'pr-qa-6-win', undefined)
      takeSlot(dir, 1, 'pr-qa-5-win', SELF)
      expect(readSlots(dir)).toStrictEqual([
        {slot: 1, vm: 'pr-qa-5-win', owner: SELF},
        {slot: 2, vm: 'pr-qa-6-win'}
      ])
      expect(readdirSync(dir).sort()).toEqual(['win-1.json', 'win-2.json'])
    })
  })

  test('releaseSlot frees the slot, so the next take succeeds', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      takeSlot(dir, 1, 'pr-qa-5-win', SELF)
      releaseSlot(dir, 1)
      expect(takeSlot(dir, 1, 'pr-qa-6-win', OTHER)).toBe(true)
      expect(readSlots(dir)).toEqual([{slot: 1, vm: 'pr-qa-6-win', owner: OTHER}])
    })
  })

  test('readSlots is empty when the slot directory does not exist', async () => {
    await withTempDir(root => {
      expect(readSlots(join(root, 'vm-slots'))).toEqual([])
    })
  })

  test('readSlots exits 69 and names the file when a slot file cannot be parsed, because its slot has an unknown holder', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      mkdirSync(dir)
      writeFileSync(join(dir, 'win-1.json'), 'not json')
      const error = (() => {
        try {
          readSlots(dir)
        } catch (thrown) {
          return thrown
        }
        return undefined
      })()
      expect(error).toBeInstanceOf(VmError)
      if (!(error instanceof VmError)) return
      expect(error.exitCode).toBe(EXIT.unavailable)
      expect(error.message).toContain(join(dir, 'win-1.json'))
    })
  })

  test('the store releases a slot only while its file still names the holder that was checked', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      const store = fileSlotStore(dir)
      store.take(1, 'pr-qa-5-win', SELF)
      const checked = store.read()
      releaseSlot(dir, 1)
      store.take(1, 'pr-qa-6-win', OTHER)
      checked.forEach(slot => store.release(slot))
      expect(store.read()).toEqual([{slot: 1, vm: 'pr-qa-6-win', owner: OTHER}])
      store.read().forEach(slot => store.release(slot))
      expect(store.read()).toEqual([])
    })
  })
})

describe('the admission lock', () => {
  test('eight processes that each read, check, and write one counter under the lock end at 8', async () => {
    await withTempDir(async root => {
      const counter = join(root, 'counter')
      writeFileSync(counter, '0')
      const script = join(import.meta.dir, 'test-support', 'flock-counter.ts')
      const children = Array.from({length: 8}, () => Bun.spawn([process.execPath, script, join(root, 'admission.lock'), counter], {stdout: 'ignore', stderr: 'pipe'}))
      const codes = await Promise.all(children.map(child => child.exited))
      expect(codes).toEqual(Array.from({length: 8}, () => 0))
      expect(readFileSync(counter, 'utf8')).toBe('8')
    })
  }, 20_000)

  test('returns the value of the body, and releases the lock when the body throws', async () => {
    await withTempDir(async root => {
      const hold = flockOn(join(root, 'admission.lock'))
      await expect(hold(async () => Promise.reject(new Error('body failed')))).rejects.toThrow('body failed')
      expect(await hold(async () => 'next')).toBe('next')
    })
  })

  test('exits 69 and names the path when it cannot open the lock file', async () => {
    await withTempDir(async root => {
      writeFileSync(join(root, 'not-a-dir'), '')
      const path = join(root, 'not-a-dir', 'admission.lock')
      const outcome = await flockOn(path)(async () => 'ran').catch((error: unknown) => error)
      expect(outcome).toBeInstanceOf(VmError)
      if (!(outcome instanceof VmError)) return
      expect(outcome.exitCode).toBe(EXIT.unavailable)
      expect(outcome.message).toContain(path)
    })
  })
})
