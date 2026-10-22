import type {ISignalHost, TeardownSignal} from '../signals'

export class SignalExit extends Error {
  public constructor(public readonly code: number) {
    super(`the process exited with ${code}`)
  }
}

// pending holds signals that arrived during a synchronous section, so the next checkpoint delivers them, as the event loop does.
// exit throws SignalExit, so the code after a delivered signal never runs, as after a real exit.
export function createFakeSignals() {
  const listeners = new Map<TeardownSignal, Set<() => void>>()
  const raised: TeardownSignal[] = []
  const exits: number[] = []
  const pending: TeardownSignal[] = []
  const deliver = (signal: TeardownSignal): void => [...(listeners.get(signal) ?? [])].forEach(listener => listener())
  const host: ISignalHost = {
    listen: (signal, listener) => void listeners.set(signal, new Set([...(listeners.get(signal) ?? []), listener])),
    unlisten: (signal, listener) => void listeners.get(signal)?.delete(listener),
    raise: signal => void raised.push(signal),
    exit: code => {
      exits.push(code)
      throw new SignalExit(code)
    },
    checkpoint: async () => {
      const next = pending.shift()
      if (next !== undefined) deliver(next)
    }
  }
  const listening = (): TeardownSignal[] => [...listeners].filter(([, set]) => set.size > 0).map(([signal]) => signal)
  return {host, raised, exits, pending, deliver, listening}
}
