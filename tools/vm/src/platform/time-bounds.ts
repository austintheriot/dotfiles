// Measured in the contract run on 2026-10-21: list 0.03 s, clone 0.06 s, stop 0.44 s, delete 5.7 s at most.
// tart stop itself waits up to 30 s for a clean guest shutdown before it forces one.
export const TART_LIST_TIMEOUT_MS = 30_000
export const TART_CLONE_TIMEOUT_MS = 120_000
export const TART_STOP_TIMEOUT_MS = 90_000
export const TART_DELETE_TIMEOUT_MS = 60_000

// vm up launches under the host admission lock, so this bound caps how long one launch can hold every other vm up.
export const LAUNCH_TIMEOUT_MS = 30_000
export const LAUNCH_POLL_MS = 500
