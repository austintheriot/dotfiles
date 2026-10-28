import {PLATFORM_NAMES} from './naming'
import {LAUNCH_POLL_MS, LAUNCH_TIMEOUT_MS, PRLCTL_TIMEOUT_MS, TART_CLONE_TIMEOUT_MS, TART_DELETE_TIMEOUT_MS, TART_LIST_TIMEOUT_MS, TART_STOP_TIMEOUT_MS} from './platform/time-bounds'

// One vm up checks at most this many reclaim candidates under their locks, the macOS guest limit, so its time
// under the admission lock has a bound. A candidate that the fresh read no longer finds counts too.
export const RECLAIM_LIMIT = 2

export const VM_LOCK_TIMEOUT_MS = 30_000
export const VM_LOCK_POLL_MS = 250

// vm up waits for the per-VM lock twice under the admission lock: for the claim and for the clone.
const VM_LOCK_WAITS = 2

// The tart list calls of one vm up under the admission lock, outside the reclaims, the deletes, and the launch.
// Each enabled platform lists once for the reclaim scan. The host guest census of the clone decision lists Tart once
// and Parallels once, whether or not the win platform is enabled.
const CLAIM_LISTS = 1
const CLONE_DECISION_LISTS = 1
const WIN_SLOT_RELEASE_LISTS = 1
const SCAN_LISTS_PER_ENABLED_PLATFORM = 1
const CENSUS_TART_LISTS = 1
export const ADMISSION_LISTS = CLAIM_LISTS + CLONE_DECISION_LISTS + WIN_SLOT_RELEASE_LISTS + SCAN_LISTS_PER_ENABLED_PLATFORM * PLATFORM_NAMES.length + CENSUS_TART_LISTS

// A delete that tart reports as failed lists once more to see whether the VM is gone.
const deleteMs = TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS

export const HOLDER_BUDGET_MS = {
  vmLockWaits: VM_LOCK_WAITS * (VM_LOCK_TIMEOUT_MS + VM_LOCK_POLL_MS),
  lists: ADMISSION_LISTS * TART_LIST_TIMEOUT_MS,
  censusParallelsList: PRLCTL_TIMEOUT_MS,
  reclaims: RECLAIM_LIMIT * (TART_LIST_TIMEOUT_MS + TART_STOP_TIMEOUT_MS + deleteMs),
  replaceOldClone: deleteMs,
  clone: TART_CLONE_TIMEOUT_MS,
  launch: LAUNCH_TIMEOUT_MS + LAUNCH_POLL_MS + TART_LIST_TIMEOUT_MS,
  abandon: TART_STOP_TIMEOUT_MS + deleteMs
}

export const HOLDER_WORST_CASE_MS = Object.values(HOLDER_BUDGET_MS).reduce((total, termMs) => total + termMs, 0)

const ADMISSION_MARGIN_MS = 60_000

// A waiter gives up only after the longest time a working holder can keep the lock.
export const ADMISSION_WAIT_MS = HOLDER_WORST_CASE_MS + ADMISSION_MARGIN_MS
