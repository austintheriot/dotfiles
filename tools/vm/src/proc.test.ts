import {describe, expect, test} from 'bun:test'
import {EXIT} from './config'
import {output, run, runStreaming, shouldDiagnoseNetwork, stdinCarriesData, stdinKind} from './proc'
import {vmErrorFrom} from './test-support/vm-error'
import {brokenPipeSink, collectingSink} from './test-support/sinks'

describe('stdinKind', () => {
  const stats = (kind: 'fifo' | 'file' | 'socket' | 'character-device' | 'directory') => ({
    isFIFO: () => kind === 'fifo',
    isFile: () => kind === 'file',
    isSocket: () => kind === 'socket',
    isCharacterDevice: () => kind === 'character-device'
  })

  test.each(['fifo', 'file', 'socket', 'character-device'] as const)('reads a %s', kind => {
    expect(stdinKind(stats(kind))).toBe(kind)
  })

  test('calls anything else other', () => {
    expect(stdinKind(stats('directory'))).toBe('other')
  })

  test('calls a closed stdin closed', () => {
    expect(stdinKind(undefined)).toBe('closed')
  })
})

describe('stdinCarriesData', () => {
  test.each(['fifo', 'file'] as const)('is true for a %s, which a caller pipes or redirects', kind => {
    expect(stdinCarriesData(kind)).toBe(true)
  })

  test('is false for a socket, which a background agent shell holds open with no data and never closes', () => {
    expect(stdinCarriesData('socket')).toBe(false)
  })

  test.each(['character-device', 'other', 'closed'] as const)('is false for %s, which covers a terminal and /dev/null under an agent', kind => {
    expect(stdinCarriesData(kind)).toBe(false)
  })

  test.each(['socket', 'fifo', 'file', 'character-device', 'other'] as const)('is true for a %s when the caller asks to read stdin', kind => {
    expect(stdinCarriesData(kind, 'read')).toBe(true)
  })

  test('is false for a closed stdin even when the caller asks to read it', () => {
    expect(stdinCarriesData('closed', 'read')).toBe(false)
  })
})

describe('shouldDiagnoseNetwork', () => {
  test('diagnoses a failed command', () => {
    expect(shouldDiagnoseNetwork({code: 1, stdoutClosed: false})).toBe(true)
  })

  test('skips a success', () => {
    expect(shouldDiagnoseNetwork({code: 0, stdoutClosed: false})).toBe(false)
  })

  test('skips a run whose host stdout reader closed, whatever its code', () => {
    expect(shouldDiagnoseNetwork({code: 141, stdoutClosed: true})).toBe(false)
    expect(shouldDiagnoseNetwork({code: 1, stdoutClosed: true})).toBe(false)
  })

  test('diagnoses a guest command that itself exits 141', () => {
    expect(shouldDiagnoseNetwork({code: 141, stdoutClosed: false})).toBe(true)
  })
})

describe('runStreaming', () => {
  test('delivers every byte to a slow sink before it resolves', async () => {
    const out = collectingSink(1)
    const result = await runStreaming(['/bin/sh', '-c', 'head -c 5000000 /dev/zero'], false, {stdout: out.sink, stderr: collectingSink().sink})
    expect(result.code).toBe(0)
    expect(out.bytes()).toBe(5000000)
  })

  test('stops and kills the child when the stdout reader is gone', async () => {
    const result = await runStreaming(['/bin/sh', '-c', 'yes'], false, {stdout: brokenPipeSink(), stderr: collectingSink().sink})
    expect(result.stdoutClosed).toBe(true)
  })

  test('keeps only a bounded tail of stderr', async () => {
    const err = collectingSink()
    const result = await runStreaming(['/bin/sh', '-c', 'head -c 300000 /dev/zero | tr "\\0" x >&2; echo END >&2'], false, {stdout: collectingSink().sink, stderr: err.sink})
    expect(result.stderr.length).toBeLessThanOrEqual(65536)
    expect(result.stderr.endsWith('END\n')).toBe(true)
    expect(err.bytes()).toBe(300004)
  })
})

describe('run with a time bound', () => {
  test('kills a child that outlives its bound and reports the timeout', () => {
    const startedMs = performance.now()
    const result = run(['sleep', '30'], {timeoutMs: 200})
    expect({timedOut: result.timedOut, endedEarly: performance.now() - startedMs < 10_000}).toEqual({timedOut: true, endedEarly: true})
  })

  test('reports no timeout for a child that ends inside its bound', () => {
    expect(run(['true'], {timeoutMs: 10_000})).toEqual({code: 0, stdout: '', stderr: '', timedOut: false, stdoutBytes: new Uint8Array()})
  })
})

describe('run and the signal that ended a command', () => {
  test('names the signal that ended the command', () => {
    expect(run(['/bin/sh', '-c', 'kill -TERM $$']).signal).toBe('SIGTERM')
  })

  test('names no signal for a command that exited, or that ran past its bound, so a time-out is never retried as a signal', () => {
    expect(run(['/usr/bin/true']).signal).toBeUndefined()
    const killed = run(['/bin/sleep', '5'], {timeoutMs: 100})
    expect({timedOut: killed.timedOut, signal: killed.signal}).toEqual({timedOut: true, signal: undefined})
  })
})

describe('run with bytes', () => {
  test('passes stdin bytes through unchanged and returns the exact stdout bytes', () => {
    const bytes = new Uint8Array([0xff, 0x00, 0xc3])
    expect(run(['/bin/cat'], {stdin: bytes}).stdoutBytes).toEqual(bytes)
  })
})

describe('output', () => {
  test('a failed command exits 69, so a known failure never shares exit 1 with a crash', () => {
    const error = vmErrorFrom(() => output(['/bin/sh', '-c', 'echo broken >&2; exit 3']))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('/bin/sh -c echo broken >&2; exit 3 failed: broken')
  })
})
