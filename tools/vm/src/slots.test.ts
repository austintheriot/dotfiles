import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {flockOn} from './admission-lock'
import {EXIT} from './config'
import {VmError} from './errors'
import type {Owner} from './lease'
import {fileSlotStore, readSlots, releaseSlot, slotWriteExit, takeSlot} from './slots'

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

const ADMITTER: Owner = {pid: 500, started: STARTED}

describe('slot files', () => {
  test('a slot file records the vm up process that admitted it, next to the owner', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', admitter: ADMITTER})
      expect(readSlots(dir)).toStrictEqual([{slot: 1, vm: 'pr-qa-5-win', admitter: ADMITTER}])
    })
  })

  test('a slot file appears only with its whole content, so a crash before the publish leaves no slot file', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      const seen: unknown[] = []
      const crash = (tempPath: string) => {
        seen.push(readSlots(dir), JSON.parse(readFileSync(tempPath, 'utf8')))
        throw new Error('vm up crashed before the publish')
      }
      expect(() => takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF}, crash)).toThrow('vm up crashed before the publish')
      expect(seen).toEqual([[], {version: 1, vm: 'pr-qa-5-win', owner: SELF}])
      expect(readdirSync(dir)).toEqual([])
      expect(takeSlot(dir, {slot: 1, vm: 'pr-qa-6-win', owner: OTHER})).toBe(true)
    })
  })

  test('a take leaves only the slot file in the directory', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF})
      expect(takeSlot(dir, {slot: 1, vm: 'pr-qa-6-win', owner: OTHER})).toBe(false)
      expect(readdirSync(dir)).toEqual(['win-1.json'])
    })
  })

  test('a slot write that fails for a reason other than a full disk exits 69, not 74', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      mkdirSync(dir, {mode: 0o500})
      const failure = (() => {
        try {
          takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF})
          return undefined
        } catch (error) {
          return error
        }
      })()
      expect(failure instanceof VmError ? failure.exitCode : failure).toBe(EXIT.unavailable)
      expect(failure instanceof VmError ? failure.message : '').toContain(join(dir, 'win-1.json'))
    })
  })

  test('only ENOSPC maps a slot write failure to 74', () => {
    const failing = (code: string) => Object.assign(new Error(code), {code})
    expect(slotWriteExit(failing('ENOSPC'))).toBe(EXIT.ioErr)
    expect(slotWriteExit(failing('EACCES'))).toBe(EXIT.unavailable)
    expect(slotWriteExit(failing('EROFS'))).toBe(EXIT.unavailable)
    expect(slotWriteExit(new Error('no code'))).toBe(EXIT.unavailable)
  })

  test('two takes of slot 1 give true, then false', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      expect(takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF})).toBe(true)
      expect(takeSlot(dir, {slot: 1, vm: 'pr-qa-6-win', owner: OTHER})).toBe(false)
      expect(readSlots(dir)).toEqual([{slot: 1, vm: 'pr-qa-5-win', owner: SELF}])
    })
  })

  test('readSlots returns what was written, including a slot with no owner', async () => {
    await withTempDir(root => {
      const dir = join(root, 'vm-slots')
      takeSlot(dir, {slot: 2, vm: 'pr-qa-6-win'})
      takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF})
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
      takeSlot(dir, {slot: 1, vm: 'pr-qa-5-win', owner: SELF})
      releaseSlot(dir, 1)
      expect(takeSlot(dir, {slot: 1, vm: 'pr-qa-6-win', owner: OTHER})).toBe(true)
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
      store.take({slot: 1, vm: 'pr-qa-5-win', owner: SELF})
      const checked = store.read()
      releaseSlot(dir, 1)
      store.take({slot: 1, vm: 'pr-qa-6-win', owner: OTHER})
      checked.forEach(slot => store.release(slot))
      expect(store.read()).toEqual([{slot: 1, vm: 'pr-qa-6-win', owner: OTHER}])
      store.read().forEach(slot => store.release(slot))
      expect(store.read()).toEqual([])
    })
  })
})

const spawnHolder = (path: string, holdMs: number) => Bun.spawn([process.execPath, join(import.meta.dir, 'test-support', 'flock-holder.ts'), path, String(holdMs)], {stdout: 'ignore', stderr: 'ignore'})

async function holderHasLock(path: string, pid: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (existsSync(path) && readFileSync(path, 'utf8') === `${pid}\n`) return
    await Bun.sleep(20)
  }
  throw new Error(`the holder ${pid} never wrote its pid into ${path}`)
}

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

  test('exits 75 and names the lock file and the holder pid when the lock stays held past the deadline', async () => {
    await withTempDir(async root => {
      const path = join(root, 'admission.lock')
      const holder = spawnHolder(path, 10_000)
      try {
        await holderHasLock(path, holder.pid)
        const waits: string[] = []
        const outcome = await flockOn(path, {report: message => void waits.push(message), deadlineMs: 300, pollMs: 50})(async () => 'ran').catch((error: unknown) => error)
        expect(outcome instanceof VmError ? outcome.exitCode : outcome).toBe(EXIT.tempFail)
        expect(outcome instanceof VmError ? outcome.message : '').toContain(path)
        expect(outcome instanceof VmError ? outcome.message : '').toContain(`pid ${holder.pid}`)
        expect(waits).toHaveLength(1)
      } finally {
        holder.kill()
        await holder.exited
      }
    })
  }, 20_000)

  test('takes the lock once its holder lets go before the deadline', async () => {
    await withTempDir(async root => {
      const path = join(root, 'admission.lock')
      const holder = spawnHolder(path, 400)
      await holderHasLock(path, holder.pid)
      expect(await flockOn(path, {report: () => {}, deadlineMs: 10_000, pollMs: 50})(async () => readFileSync(path, 'utf8'))).toBe(`${process.pid}\n`)
      expect(await holder.exited).toBe(0)
    })
  }, 20_000)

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
