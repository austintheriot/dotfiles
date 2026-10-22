export const TEARDOWN_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
export type TeardownSignal = (typeof TEARDOWN_SIGNALS)[number]

export const SIGNAL_EXIT: Record<TeardownSignal, number> = {SIGHUP: 129, SIGINT: 130, SIGTERM: 143}

export interface ISignalHost {
  listen(signal: TeardownSignal, listener: () => void): void
  unlisten(signal: TeardownSignal, listener: () => void): void
  // Ends the process by the signal, so the exit status shows it. Returns only when the signal is ignored.
  raise(signal: TeardownSignal): void
  exit(code: number): never
  // Gives the event loop one turn. A listener runs only here, because every section of vm up between two checkpoints is synchronous.
  checkpoint(): Promise<void>
}

// setImmediate runs after the signal callbacks the event loop already holds, so a signal from the last synchronous section runs first.
export const PROCESS_SIGNALS: ISignalHost = {
  listen: (signal, listener) => void process.on(signal, listener),
  unlisten: (signal, listener) => void process.off(signal, listener),
  raise: signal => void process.kill(process.pid, signal),
  exit: code => process.exit(code),
  checkpoint: () => new Promise(resolve => setImmediate(resolve))
}

// The listeners stay while the teardown runs, so a second Ctrl-C cannot kill vm halfway through it. They go before the raise,
// so the raise ends the process with the default action.
export function onTeardownSignal(host: ISignalHost, teardown: (signal: TeardownSignal) => void): () => void {
  const state = {tearingDown: false}
  const listeners = TEARDOWN_SIGNALS.map(signal => ({signal, listener: () => stopFor(signal)}))
  const stopListening = (): void => listeners.forEach(({signal, listener}) => host.unlisten(signal, listener))
  function stopFor(signal: TeardownSignal): void {
    if (state.tearingDown) return
    state.tearingDown = true
    try {
      teardown(signal)
    } finally {
      stopListening()
      host.raise(signal)
      host.exit(SIGNAL_EXIT[signal])
    }
  }
  listeners.forEach(({signal, listener}) => host.listen(signal, listener))
  return stopListening
}
