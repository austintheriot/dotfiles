export type StartTimer = (action: () => void, ms: number) => () => void

const systemTimer: StartTimer = (action, ms) => {
  const handle = setTimeout(action, ms)
  return () => clearTimeout(handle)
}

// A timer left pending after the work wins keeps the contract process alive until it fires.
export async function withinBound<Value>(work: Promise<Value>, ms: number, startTimer: StartTimer = systemTimer): Promise<Value | undefined> {
  let cancel = (): void => {}
  const bound = new Promise<undefined>(resolve => {
    cancel = startTimer(() => resolve(undefined), ms)
  })
  try {
    return await Promise.race([work, bound])
  } finally {
    cancel()
  }
}
