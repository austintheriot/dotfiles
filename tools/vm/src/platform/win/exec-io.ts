import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {PROCESS_SIGNALS, SIGNAL_EXIT, TEARDOWN_SIGNALS, type ISignalHost, type TeardownSignal} from '../../signals'
import type {ExecIo} from '../types'
import {ReaderClosedError} from './exec'

export type ErrorListener = (error: unknown) => void
export interface IOutputStream {
  write(bytes: Uint8Array): unknown
  on(event: 'error', listener: ErrorListener): unknown
  off(event: 'error', listener: ErrorListener): unknown
}
export type ExecIoHost = {readStdin: () => Promise<Uint8Array>; stdout: IOutputStream; stderr: IOutputStream; signals: ISignalHost; after: (ms: number, run: () => void) => () => void}

export const STDIN_WAIT_WARN_MS = 3000
const STDIN_WAIT_WARNING = 'vm: waiting for end of file on stdin (pass input through a pipe or a file, or close stdin)\n'

// The guest command starts only after stdin ends, so a stdin that never ends looks like a hung exec unless vm says so.
async function readStdinWithWarning(host: ExecIoHost): Promise<Uint8Array> {
  const cancel = host.after(STDIN_WAIT_WARN_MS, () => host.stderr.write(new TextEncoder().encode(STDIN_WAIT_WARNING)))
  try {
    return await host.readStdin()
  } finally {
    cancel()
  }
}

const isBrokenPipe = (error: unknown): boolean => typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPIPE'

// The guest run keeps going after vm leaves, so every way the host side ends must abort the signal: winExec then stops the run.
export const createExecIo =
  (host: ExecIoHost) =>
  async (stdinPiped: boolean): Promise<ExecIo> => {
    const stdin = stdinPiped ? await readStdinWithWarning(host) : undefined
    const controller = new AbortController()
    const abort = (reason: Error) => {
      if (!controller.signal.aborted) controller.abort(reason)
    }
    const writeFailure = (stream: string, error: unknown) => new VmError(`vm could not write the exec ${stream}: ${errorText(error)}`, EXIT.ioErr, {cause: error})
    const onStdoutError: ErrorListener = error => abort(isBrokenPipe(error) ? new ReaderClosedError() : writeFailure('output', error))
    // A closed stderr loses only diagnostics, so the command keeps running for the reader of stdout.
    const onStderrError: ErrorListener = error => {
      if (!isBrokenPipe(error)) abort(writeFailure('error output', error))
    }
    const signalListeners = TEARDOWN_SIGNALS.map((signal: TeardownSignal) => ({signal, listener: () => abort(new VmError(`vm exec stopped the guest command on ${signal}`, SIGNAL_EXIT[signal]))}))
    host.stdout.on('error', onStdoutError)
    host.stderr.on('error', onStderrError)
    signalListeners.forEach(({signal, listener}) => host.signals.listen(signal, listener))
    const write = (stream: IOutputStream, onError: ErrorListener) => (bytes: Uint8Array) => {
      try {
        stream.write(bytes)
      } catch (error) {
        onError(error)
      }
    }
    return {
      stdin,
      stdout: write(host.stdout, onStdoutError),
      stderr: write(host.stderr, onStderrError),
      signal: controller.signal,
      close: () => {
        host.stdout.off('error', onStdoutError)
        host.stderr.off('error', onStderrError)
        signalListeners.forEach(({signal, listener}) => host.signals.unlisten(signal, listener))
      }
    }
  }

export const PROCESS_EXEC_IO = createExecIo({readStdin: async () => new Uint8Array(await Bun.stdin.arrayBuffer()), stdout: process.stdout, stderr: process.stderr, signals: PROCESS_SIGNALS,
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  }
})
