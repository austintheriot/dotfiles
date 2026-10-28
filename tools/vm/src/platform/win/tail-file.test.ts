import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {tailFile} from './tail-file'

const POLL_MS = 10
const DEADLINE_MS = 100

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-tail-'))
})

afterEach(() => {
  rmSync(dir, {recursive: true, force: true})
})

const fakeClock = (onSleep: (step: number) => void) => {
  let now = 0
  let step = 0
  return {
    clock: () => now,
    sleep: async (ms: number) => {
      now += ms
      step += 1
      onSleep(step)
    }
  }
}

const collect = () => {
  const received: number[] = []
  return {received, sink: (bytes: Uint8Array) => void received.push(...bytes)}
}

describe('tailFile', () => {
  test('tailFile reads bytes written after the exit count appears', async () => {
    const path = join(dir, 'stdout')
    writeFileSync(path, 'abc')
    let expected: number | undefined
    const {clock, sleep} = fakeClock(step => {
      if (step === 1) expected = 9
      if (step === 2) appendFileSync(path, 'def')
      if (step === 3) appendFileSync(path, 'ghi')
    })
    const {received, sink} = collect()
    await tailFile(path, sink, () => expected, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep})
    expect(new TextDecoder().decode(Uint8Array.from(received))).toBe('abcdefghi')
  })

  test('tailFile stops at the expected count even when the file holds more', async () => {
    const path = join(dir, 'stdout')
    writeFileSync(path, 'abcdef')
    const {clock, sleep} = fakeClock(() => {})
    const {received, sink} = collect()
    await tailFile(path, sink, () => 4, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep})
    expect(new TextDecoder().decode(Uint8Array.from(received))).toBe('abcd')
  })

  test('tailFile waits for a file that does not exist yet', async () => {
    const path = join(dir, 'stderr')
    let expected: number | undefined
    const {clock, sleep} = fakeClock(step => {
      if (step === 2) writeFileSync(path, 'hi')
      if (step === 3) expected = 2
    })
    const {received, sink} = collect()
    await tailFile(path, sink, () => expected, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep})
    expect(new TextDecoder().decode(Uint8Array.from(received))).toBe('hi')
  })

  test('tailFile returns at once for an expected count of zero and no file', async () => {
    const {clock, sleep} = fakeClock(() => {})
    const {received, sink} = collect()
    await tailFile(join(dir, 'stderr'), sink, () => 0, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep})
    expect(received).toEqual([])
  })

  test('tailFile fails with EXIT.unavailable when the bytes stay short past the drain deadline', async () => {
    const path = join(dir, 'stdout')
    writeFileSync(path, 'abc')
    const {clock, sleep} = fakeClock(() => {})
    const {received, sink} = collect()
    const failure = await tailFile(path, sink, () => 10, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep}).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(VmError)
    if (!(failure instanceof VmError)) return
    expect(failure.exitCode).toBe(EXIT.unavailable)
    expect(failure.message).toContain('output file stdout has 3 of 10 bytes after the exit file')
    expect(received.length).toBe(3)
  })

  test('tailFile never fails before the exit count appears', async () => {
    const path = join(dir, 'stdout')
    writeFileSync(path, 'abc')
    let expected: number | undefined
    const {clock, sleep} = fakeClock(step => {
      if (step === 50) expected = 3
    })
    const {received, sink} = collect()
    await tailFile(path, sink, () => expected, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep})
    expect(new TextDecoder().decode(Uint8Array.from(received))).toBe('abc')
  })

  test('tailFile refuses a FIFO promptly instead of blocking on open', async () => {
    const fifo = join(dir, 'fifo')
    execFileSync('mkfifo', [fifo])
    const {clock, sleep} = fakeClock(() => {})
    const {sink} = collect()
    const failure = await tailFile(fifo, sink, () => 1, {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep}).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(VmError)
    if (!(failure instanceof VmError)) return
    expect(failure.exitCode).toBe(EXIT.unavailable)
    expect(failure.message).toContain('is not a regular file')
  }, 3000)

  test('tailFile refuses a symlink and a directory', async () => {
    const target = join(dir, 'real')
    writeFileSync(target, 'secret')
    const link = join(dir, 'link')
    symlinkSync(target, link)
    const {clock, sleep} = fakeClock(() => {})
    const {sink} = collect()
    const options = {pollMs: POLL_MS, drainDeadlineMs: DEADLINE_MS, clock, sleep}
    await expect(tailFile(link, sink, () => 6, options)).rejects.toBeInstanceOf(VmError)
    await expect(tailFile(dir, sink, () => 6, options)).rejects.toBeInstanceOf(VmError)
  })
})
