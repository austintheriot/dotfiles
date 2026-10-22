import {LAUNCH_TIMEOUT_MS, TART_CLONE_TIMEOUT_MS, TART_DELETE_TIMEOUT_MS, TART_LIST_TIMEOUT_MS, TART_STOP_TIMEOUT_MS} from './platform/time-bounds'

// One vm up reclaims at most this many VMs, the macOS guest limit, so its time under the lock has a bound.
// The rest wait for the next vm up.
export const RECLAIM_LIMIT = 2

// Every tart list call an admission makes, outside the reclaims: the claim, one per enabled platform for reclaim
// and for the disk check, the slot release, the admission decision, and the polls inside the launch bound.
const ADMISSION_LISTS = 8

const reclaimMs = TART_STOP_TIMEOUT_MS + TART_DELETE_TIMEOUT_MS + 2 * TART_LIST_TIMEOUT_MS
const replaceOldCloneMs = TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS
const launchMs = LAUNCH_TIMEOUT_MS + TART_LIST_TIMEOUT_MS
const abandonMs = TART_STOP_TIMEOUT_MS + TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS

export const HOLDER_WORST_CASE_MS =
  RECLAIM_LIMIT * reclaimMs + ADMISSION_LISTS * TART_LIST_TIMEOUT_MS + replaceOldCloneMs + TART_CLONE_TIMEOUT_MS + launchMs + abandonMs

const ADMISSION_MARGIN_MS = 60_000

// A waiter gives up only after the longest time a working holder can keep the lock.
export const ADMISSION_WAIT_MS = HOLDER_WORST_CASE_MS + ADMISSION_MARGIN_MS
