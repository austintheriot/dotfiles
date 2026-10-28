import {describe, expect, test} from 'bun:test'
import {EventEmitter} from 'node:events'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {createFakeSignals} from '../../test-support/signal-host'
import {ReaderClosedError} from './exec'
import {createExecIo, type IOutputStream} from './exec-io'

const brokenPipe = () => Object.assign(new Error('write EPIPE'), {code: 'EPIPE'})

function fakeStream() {
  const events = new EventEmitter()
  const written: string[] = []
  const state: {throwOnWrite: Error | undefined} = {throwOnWrite: undefined}
  const stream: IOutputStream = {
    write: bytes => {
      if (state.throwOnWrite !== undefined) throw state.throwOnWrite
      written.push(new TextDecoder().decode(bytes))
    },
    on: (event, listener) => events.on(event, listener),
    off: (event, listener) => events.off(event, listener)
  }
  return {stream, written, state, fail: (error: Error) => void events.emit('error', error), listeners: () => events.listenerCount('error')}
}

function fakeTimers() {
  const pending = new Map<number, {ms: number; run: () => void}>()
  const ids = {next: 0}
  const after = (ms: number, run: () => void) => {
    const timerId = ids.next++
    pending.set(timerId, {ms, run})
    return () => void pending.delete(timerId)
  }
  const fireAll = () => [...pending.values()].forEach(timer => timer.run())
  return {after, pending, fireAll}
}

function setup(stdinText = '', readStdin?: () => Promise<Uint8Array>) {
  const stdout = fakeStream()
  const stderr = fakeStream()
  const signals = createFakeSignals()
  const timers = fakeTimers()
  const reads = {count: 0}
  const open = createExecIo({
    readStdin:
      readStdin ??
      (async () => {
        reads.count += 1
        return new TextEncoder().encode(stdinText)
      }),
    stdout: stdout.stream,
    stderr: stderr.stream,
    signals: signals.host,
    after: timers.after
  })
  return {open, stdout, stderr, signals, reads, timers}
}

describe('the vm exec host side of a win command', () => {
  test('reads all of piped stdin before the command starts', async () => {
    const world = setup('input bytes')
    const io = await world.open(true)
    expect(new TextDecoder().decode(io.stdin)).toBe('input bytes')
  })

  test('warns on stderr when stdin has not ended after 3 seconds', async () => {
    const stdin = Promise.withResolvers<Uint8Array>()
    const world = setup('', () => stdin.promise)
    const opening = world.open(true)
    expect([...world.timers.pending.values()].map(timer => timer.ms)).toEqual([3000])
    world.timers.fireAll()
    expect(world.stderr.written.join('')).toBe('vm: waiting for end of file on stdin (pass input through a pipe or a file, or close stdin)\n')
    stdin.resolve(new TextEncoder().encode('late'))
    expect(new TextDecoder().decode((await opening).stdin)).toBe('late')
  })

  test('cancels the stdin warning when stdin ends in time', async () => {
    const world = setup('quick')
    await world.open(true)
    expect(world.timers.pending.size).toBe(0)
    expect(world.stderr.written).toEqual([])
  })

  test('leaves stdin undefined and unread when nothing is piped', async () => {
    const world = setup('ignored')
    const io = await world.open(false)
    expect(io.stdin).toBeUndefined()
    expect(world.reads.count).toBe(0)
  })

  test('writes the guest output to the host streams', async () => {
    const world = setup()
    const io = await world.open(false)
    io.stdout(new TextEncoder().encode('out'))
    io.stderr(new TextEncoder().encode('err'))
    expect(world.stdout.written).toEqual(['out'])
    expect(world.stderr.written).toEqual(['err'])
  })

  test('aborts with ReaderClosedError when the reader of stdout goes away', async () => {
    const world = setup()
    const io = await world.open(false)
    world.stdout.fail(brokenPipe())
    expect(io.signal.reason).toBeInstanceOf(ReaderClosedError)
  })

  test('aborts with ReaderClosedError when a stdout write throws EPIPE', async () => {
    const world = setup()
    const io = await world.open(false)
    world.stdout.state.throwOnWrite = brokenPipe()
    io.stdout(new TextEncoder().encode('lost'))
    expect(io.signal.reason).toBeInstanceOf(ReaderClosedError)
  })

  test('aborts with exit 74 on a stdout failure that is not a closed reader', async () => {
    const world = setup()
    const io = await world.open(false)
    world.stdout.fail(Object.assign(new Error('disk full'), {code: 'ENOSPC'}))
    expect(io.signal.reason).toBeInstanceOf(VmError)
    expect(io.signal.reason instanceof VmError ? io.signal.reason.exitCode : undefined).toBe(EXIT.ioErr)
  })

  test('keeps the command running when only stderr loses its reader', async () => {
    const world = setup()
    const io = await world.open(false)
    world.stderr.fail(brokenPipe())
    expect(io.signal.aborted).toBe(false)
  })

  test('aborts with the signal exit code on SIGINT, so winExec stops the guest run', async () => {
    const world = setup()
    const io = await world.open(false)
    world.signals.deliver('SIGINT')
    expect(io.signal.reason instanceof VmError ? io.signal.reason.exitCode : undefined).toBe(130)
  })

  test('close removes every listener it added', async () => {
    const world = setup()
    const io = await world.open(false)
    io.close()
    expect(world.stdout.listeners()).toBe(0)
    expect(world.stderr.listeners()).toBe(0)
    expect(world.signals.listening()).toEqual([])
  })
})
