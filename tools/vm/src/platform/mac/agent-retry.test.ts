import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {confinedPullDir, requireFileName, writeNoFollow} from '../../host-files'
import type {RunResult} from '../../proc'
import {COPY_COMPLETE} from '../../vm-types'
import {brokenPipeSink, collectingSink} from '../../test-support/sinks'
import {canRetryTartRun, isTransientAgentError, retryNote, runExecWithRetry, shouldRetryExec, withTransientRetry, withTruncatingRetry} from './agent-retry'

const AGENT_ERROR = 'Error: GRPC.GRPCConnectionPoolError(wrapped: ...). Is the Tart Guest Agent running?'

function sequence(results: RunResult[]) {
  const calls: number[] = []
  const runner = () => {
    calls.push(calls.length)
    const result = results[Math.min(calls.length - 1, results.length - 1)]
    if (result === undefined) throw new Error('sequence needs at least one result')
    return result
  }
  return {runner, calls}
}

describe('canRetryTartRun', () => {
  test('retries a tart exec that pipes stdin from a string and captures stderr', () => {
    expect(canRetryTartRun(['tart', 'exec', 'pr-qa-1', 'true'], {})).toBe(true)
    expect(canRetryTartRun(['tart', 'exec', '-i', 'pr-qa-1', 'cat'], {stdin: 'caption', stderr: 'pipe'})).toBe(true)
  })

  test('never retries a tart exec that reads host stdin, because the first attempt may have consumed it', () => {
    expect(canRetryTartRun(['tart', 'exec', '-i', 'pr-qa-1', 'cat'], {stdin: 'inherit'})).toBe(false)
  })

  test('never retries a tart exec that reads or writes a file descriptor, because the first attempt may have moved its offset', () => {
    expect(canRetryTartRun(['tart', 'exec', '-i', 'pr-qa-1', 'cat'], {stdin: {fd: 3}})).toBe(false)
    expect(canRetryTartRun(['tart', 'exec', 'pr-qa-1', 'cat', '/x'], {stdout: {fd: 3}})).toBe(false)
  })

  test('never retries a tart exec whose stderr is not captured, because the agent error cannot be read', () => {
    expect(canRetryTartRun(['tart', 'exec', 'pr-qa-1', 'true'], {stderr: 'inherit'})).toBe(false)
    expect(canRetryTartRun(['tart', 'exec', 'pr-qa-1', 'true'], {stderr: 'ignore'})).toBe(false)
  })

  test('never retries a command that is not tart exec', () => {
    expect(canRetryTartRun(['tart', 'list', '--format', 'json'], {})).toBe(false)
    expect(canRetryTartRun(['ssh', 'exec'], {})).toBe(false)
  })
})

describe('isTransientAgentError', () => {
  test('matches the guest agent connection pool error', () => {
    expect(isTransientAgentError(AGENT_ERROR)).toBe(true)
  })

  test('rejects other stderr text', () => {
    expect(isTransientAgentError('zsh: command not found: foo')).toBe(false)
    expect(isTransientAgentError('')).toBe(false)
  })
})

describe('withTransientRetry', () => {
  test('returns a success without a retry', () => {
    const {runner, calls} = sequence([{code: 0, stdout: 'ok', stderr: ''}])
    const pauses: number[] = []
    expect(withTransientRetry(runner, () => pauses.push(1)).stdout).toBe('ok')
    expect(calls).toHaveLength(1)
    expect(pauses).toHaveLength(0)
  })

  test('retries once after the transient error and returns the second result', () => {
    const {runner, calls} = sequence([
      {code: 1, stdout: '', stderr: AGENT_ERROR},
      {code: 0, stdout: 'ok', stderr: ''}
    ])
    const pauses: number[] = []
    expect(withTransientRetry(runner, () => pauses.push(1))).toEqual({code: 0, stdout: 'ok', stderr: ''})
    expect(calls).toHaveLength(2)
    expect(pauses).toHaveLength(1)
  })

  test('retries only once when the error repeats', () => {
    const failed = {code: 1, stdout: '', stderr: AGENT_ERROR}
    const {runner, calls} = sequence([failed])
    expect(withTransientRetry(runner, () => {})).toEqual(failed)
    expect(calls).toHaveLength(2)
  })

  test('does not retry a different failure', () => {
    const {runner, calls} = sequence([{code: 2, stdout: '', stderr: 'boom'}])
    expect(withTransientRetry(runner, () => {}).code).toBe(2)
    expect(calls).toHaveLength(1)
  })
})

describe('shouldRetryExec', () => {
  const base = {code: 1, stderr: AGENT_ERROR, wroteStdout: false, stdinPiped: false, attemptNumber: 1}

  test('retries a first attempt that failed with the transient error before any output', () => {
    expect(shouldRetryExec(base)).toBe(true)
  })

  test.each([
    ['exit code is zero', {code: 0}],
    ['stderr is a different error', {stderr: 'boom'}],
    ['stdout already received output', {wroteStdout: true}],
    ['stdin is piped', {stdinPiped: true}],
    ['it is already the second attempt', {attemptNumber: 2}]
  ])('does not retry when %s', (_name, override) => {
    expect(shouldRetryExec({...base, ...override})).toBe(false)
  })
})

describe('runExecWithRetry', () => {
  test('retries once after the transient error and says so on a terminal stderr', async () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'vm-retry-')), 'seen')
    const script = `if [ -f "${marker}" ]; then echo ok; else touch "${marker}"; echo GRPCConnectionPoolError >&2; exit 1; fi`
    const out = collectingSink()
    const err = collectingSink()
    const terminal = Object.assign(err.sink, {isTTY: true})
    const result = await runExecWithRetry(['/bin/sh', '-c', script], false, {stdout: out.sink, stderr: terminal})
    expect(result).toEqual({code: 0, stdoutClosed: false})
    expect(out.text()).toBe('ok\n')
    expect(err.text()).toContain('guest agent not ready, retrying once')
  })

  test('returns 141 and says the stdout reader closed, without a retry', async () => {
    const err = collectingSink()
    const result = await runExecWithRetry(['/bin/sh', '-c', 'yes'], false, {stdout: brokenPipeSink(), stderr: err.sink})
    expect(result).toEqual({code: 141, stdoutClosed: true})
    expect(err.text()).not.toContain('retrying')
  })

  test('returns a guest exit code of 141 as an ordinary code', async () => {
    const result = await runExecWithRetry(['/bin/sh', '-c', 'exit 141'], false, {stdout: collectingSink().sink, stderr: collectingSink().sink})
    expect(result).toEqual({code: 141, stdoutClosed: false})
  })
})

describe('retryNote', () => {
  test('is nothing when stderr is not a TTY, because the note is decoration for a person', () => {
    expect(retryNote(false)).toBeUndefined()
  })

  test('dims the note on a TTY', () => {
    expect(retryNote(true)).toBe('\x1b[2mvm: guest agent not ready, retrying once\x1b[0m\n')
  })

  test('writes no note to a sink that is not a TTY, and still retries', async () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'vm-retry-')), 'seen')
    const script = `if [ -f "${marker}" ]; then echo ok; else touch "${marker}"; echo GRPCConnectionPoolError >&2; exit 1; fi`
    const out = collectingSink()
    const err = collectingSink()
    await runExecWithRetry(['/bin/sh', '-c', script], false, {stdout: out.sink, stderr: err.sink})
    expect(out.text()).toBe('ok\n')
    expect(err.text()).toBe('GRPCConnectionPoolError\n')
  })
})

describe('a pull through writeNoFollow with the truncating retry', () => {
  const AGENT_FAILURE: RunResult = {code: 1, stdout: '', stderr: AGENT_ERROR}
  type Tree = {pullRoot: string; cleanup: () => void}
  const makeTree = (): Tree => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'vm-retry-pull-')))
    const pullRoot = join(base, 'pull')
    mkdirSync(pullRoot)
    return {pullRoot, cleanup: () => rmSync(base, {recursive: true, force: true})}
  }

  test('a transient guest error after a partial write leaves only the retried bytes', () => {
    const tree = makeTree()
    try {
      const target = writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), fd => {
        const attempts = [
          () => {
            writeSync(fd, 'stale partial bytes')
            return AGENT_FAILURE
          },
          () => {
            writeSync(fd, 'OK')
            return {code: 0, stdout: '', stderr: ''}
          }
        ]
        let attempt = 0
        const copied = withTruncatingRetry(() => attempts[attempt++]?.() ?? AGENT_FAILURE, fd, () => {})
        expect(copied.code).toBe(0)
        return COPY_COMPLETE
      })
      expect(readFileSync(target, 'utf8')).toBe('OK')
    } finally {
      tree.cleanup()
    }
  })
})
