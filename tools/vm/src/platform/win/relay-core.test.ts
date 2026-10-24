import {describe, expect, test} from 'bun:test'
import {parseRunId, type RunId} from './exec-core'
import {isPort, parseRelayArgv, parseSessionArgv, pipePath, SESSION_ACCEPT_DEADLINE_MS, RELAY_CONNECT_DEADLINE_MS, sessionToolArgs, type RelayService} from './relay-core'

const runId = (text: string): RunId => {
  const parsed = parseRunId(text)
  if (parsed === undefined) throw new Error(`test run id ${text} is invalid`)
  return parsed
}

const PIPE = runId(`vm-${'ab'.repeat(16)}`)

describe('relay core', () => {
  test('a port is an integer from 1 to 65535', () => {
    expect([1, 9222, 65535].map(isPort)).toEqual([true, true, true])
    expect([0, -1, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(isPort)).toEqual([false, false, false, false, false, false])
  })

  test('the pipe path is the local named pipe for the run id', () => {
    expect(pipePath(PIPE)).toBe(`\\\\.\\pipe\\${PIPE}`)
  })

  test('session tool args name the pipe, the service, and the cdp port only', () => {
    expect(sessionToolArgs(PIPE, {kind: 'browser'})).toEqual([PIPE, 'browser'])
    expect(sessionToolArgs(PIPE, {kind: 'input'})).toEqual([PIPE, 'input'])
    expect(sessionToolArgs(PIPE, {kind: 'cdp', port: 9222})).toEqual([PIPE, 'cdp', '9222'])
  })

  test('session args round trip through the guest parser', () => {
    const services: RelayService[] = [{kind: 'browser'}, {kind: 'input'}, {kind: 'cdp', port: 1}, {kind: 'cdp', port: 65535}]
    for (const service of services) expect(parseSessionArgv(sessionToolArgs(PIPE, service))).toEqual({ok: true, pipe: PIPE, service})
  })

  test('the guest parser refuses a bad pipe, service, or port', () => {
    const refused = [
      [],
      [PIPE],
      ['vm-short', 'input'],
      ['..\\evil', 'input'],
      [`${PIPE}x`, 'input'],
      [PIPE, 'shell'],
      [PIPE, 'input', '9222'],
      [PIPE, 'browser', 'extra'],
      [PIPE, 'cdp'],
      [PIPE, 'cdp', '0'],
      [PIPE, 'cdp', '65536'],
      [PIPE, 'cdp', '09222'],
      [PIPE, 'cdp', '9222.0'],
      [PIPE, 'cdp', ' 9222'],
      [PIPE, 'cdp', '9222', 'extra']
    ]
    for (const argv of refused) expect(parseSessionArgv(argv).ok).toBe(false)
  })

  test('the relay parser takes exactly one run id', () => {
    expect(parseRelayArgv([PIPE])).toEqual({ok: true, pipe: PIPE})
    for (const argv of [[], ['vm-short'], [PIPE, 'extra'], ['\\\\.\\pipe\\other']]) expect(parseRelayArgv(argv).ok).toBe(false)
  })

  test('the session waits for a client longer than the relay tries to connect', () => {
    expect(SESSION_ACCEPT_DEADLINE_MS).toBeGreaterThan(RELAY_CONNECT_DEADLINE_MS)
  })
})
