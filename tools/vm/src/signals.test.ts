import {describe, expect, test} from 'bun:test'
import {onTeardownSignal, TEARDOWN_SIGNALS, type TeardownSignal} from './signals'
import {createFakeSignals, SignalExit} from './test-support/signal-host'

const deliveredExit = (action: () => void): number | undefined => {
  try {
    action()
  } catch (error) {
    if (error instanceof SignalExit) return error.code
    throw error
  }
  return undefined
}

describe('onTeardownSignal', () => {
  test('listens for SIGINT, SIGTERM, and SIGHUP', () => {
    const signals = createFakeSignals()
    onTeardownSignal(signals.host, () => {})
    expect(signals.listening()).toEqual([...TEARDOWN_SIGNALS])
  })

  for (const [signal, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129]
  ] as const) {
    test(`on ${signal}, stops listening, runs the teardown once, then raises ${signal} again and exits ${code} only if the raise returns`, () => {
      const signals = createFakeSignals()
      const seen: {signal: TeardownSignal; listening: TeardownSignal[]}[] = []
      onTeardownSignal(signals.host, received => void seen.push({signal: received, listening: signals.listening()}))
      expect(deliveredExit(() => signals.deliver(signal))).toBe(code)
      expect(seen).toEqual([{signal, listening: []}])
      expect(signals.raised).toEqual([signal])
      expect(signals.exits).toEqual([code])
    })
  }

  test('raises the signal even when the teardown throws', () => {
    const signals = createFakeSignals()
    onTeardownSignal(signals.host, () => {
      throw new Error('tart delete hung')
    })
    expect(deliveredExit(() => signals.deliver('SIGTERM'))).toBe(143)
    expect(signals.raised).toEqual(['SIGTERM'])
  })

  test('after the returned stop, a signal runs no teardown', () => {
    const signals = createFakeSignals()
    const seen: TeardownSignal[] = []
    const stop = onTeardownSignal(signals.host, received => void seen.push(received))
    stop()
    signals.deliver('SIGINT')
    expect(signals.listening()).toEqual([])
    expect(seen).toEqual([])
    expect(signals.raised).toEqual([])
  })
})
