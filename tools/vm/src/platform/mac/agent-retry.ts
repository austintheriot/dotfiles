import {ftruncateSync} from 'node:fs'
import type {Writable} from 'node:stream'
import {processSinks, run, runStreaming, sleep, type ExecResult, type RunOptions, type RunResult, type Sinks} from '../../proc'

export const isTransientAgentError = (stderr: string) => stderr.includes('GRPCConnectionPoolError')

export function withTransientRetry(runner: () => RunResult, pause: () => void): RunResult {
  const first = runner()
  if (first.code === 0 || !isTransientAgentError(first.stderr)) return first
  pause()
  return runner()
}

export type ExecAttempt = {code: number; stderr: string; wroteStdout: boolean; stdinPiped: boolean; attemptNumber: number}

export const shouldRetryExec = (attempt: ExecAttempt) =>
  attempt.attemptNumber === 1 && attempt.code !== 0 && !attempt.wroteStdout && !attempt.stdinPiped && isTransientAgentError(attempt.stderr)

const EXEC_STDOUT_CLOSED = 141

const execResult = (attempt: {code: number; stdoutClosed: boolean}): ExecResult =>
  attempt.stdoutClosed ? {code: EXEC_STDOUT_CLOSED, stdoutClosed: true} : {code: attempt.code, stdoutClosed: false}

const isTty = (sink: Writable) => 'isTTY' in sink && sink.isTTY === true

// The spec prints person-facing decoration only on a terminal, so logs that scripts capture get no extra line.
export const retryNote = (stderrIsTty: boolean): string | undefined => (stderrIsTty ? '\x1b[2mvm: guest agent not ready, retrying once\x1b[0m\n' : undefined)

export async function runExecWithRetry(command: string[], stdinPiped: boolean, sinks: Sinks = processSinks()): Promise<ExecResult> {
  const first = await runStreaming(command, stdinPiped, sinks)
  if (first.stdoutClosed || !shouldRetryExec({...first, stdinPiped, attemptNumber: 1})) return execResult(first)
  const note = retryNote(isTty(sinks.stderr))
  if (note !== undefined) sinks.stderr.write(note)
  await Bun.sleep(1000)
  return execResult(await runStreaming(command, stdinPiped, sinks))
}

const isTartExec = (command: readonly string[]) => command[0] === 'tart' && command[1] === 'exec'

const isDescriptor = (io: RunOptions['stdin'] | RunOptions['stdout']) => typeof io === 'object' && 'fd' in io

// A retry is safe only when the first attempt consumed no host stdin, moved no caller descriptor, and its stderr was captured to read the error.
export const canRetryTartRun = (command: readonly string[], options: RunOptions): boolean =>
  isTartExec(command) && options.stdin !== 'inherit' && !isDescriptor(options.stdin) && !isDescriptor(options.stdout) && (options.stderr ?? 'pipe') === 'pipe'

export function tartRun(command: string[], options: RunOptions = {}): RunResult {
  return canRetryTartRun(command, options) ? withTransientRetry(() => run(command, options), () => sleep(1000)) : run(command, options)
}
// fd must be open with O_APPEND, so truncating it to 0 also moves the next write to byte 0 (Bun has no lseek).
export const withTruncatingRetry = (runner: () => RunResult, fd: number, pause: () => void): RunResult =>
  withTransientRetry(runner, () => {
    ftruncateSync(fd, 0)
    pause()
  })

export const tartCopyToFd = (command: string[], fd: number): RunResult => withTruncatingRetry(() => run(command, {stdout: {fd}}), fd, () => sleep(1000))
