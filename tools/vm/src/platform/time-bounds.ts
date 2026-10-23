// Measured in the contract run on 2026-10-21: list 0.03 s, clone 0.06 s, stop 0.44 s, delete 5.7 s at most.
// tart stop itself waits up to 30 s for a clean guest shutdown before it forces one.
export const TART_LIST_TIMEOUT_MS = 30_000
export const TART_CLONE_TIMEOUT_MS = 120_000
export const TART_STOP_TIMEOUT_MS = 90_000
export const TART_DELETE_TIMEOUT_MS = 60_000
// Not measured, and not checked in the tart source: I expect tart rename to move one directory in its VM store.
export const TART_RENAME_TIMEOUT_MS = 30_000

// vm up launches under the host admission lock, so this bound caps how long one launch can hold every other vm up.
export const LAUNCH_TIMEOUT_MS = 30_000
export const LAUNCH_POLL_MS = 500

// A guest agent that takes the connection and never finishes the exec would hold the agent wait without a limit,
// and a signal to the vm pid waits for the probe to end.
export const AGENT_PROBE_TIMEOUT_MS = 10_000
// The wait starts no new probe after this bound, so a guest whose probes all hang still ends within it plus one probe.
export const AGENT_WAIT_MS = 180_000

// Not measured: moving one plug-in directory and restarting coreaudiod.
export const MIC_DEVICE_TIMEOUT_MS = 30_000
// The device check starts no new system_profiler call after MIC_POLL_SECONDS. One call can take a few seconds
// (not measured), so the bound leaves 15 s for the last call and the tart exec around it.
export const MIC_POLL_SECONDS = 15
export const MIC_CHECK_TIMEOUT_MS = 30_000
// Not measured: one sqlite3 write to a TCC database, or one lookup of the guest agent path.
export const MIC_GRANT_TIMEOUT_MS = 30_000

// Measured in Plan 2 Tasks 1 and 2: resume 6.0 s and 8.6 s, capture 0.9 to 3.5 s, register of a copy well under 1 s.
// The bound is about 7 times the slowest measured call, and caps how long a wedged Parallels dispatcher holds vm.
export const PRLCTL_TIMEOUT_MS = 60_000
// prlctl exec here starts a fixed guest tool that returns at once: the slowest measured start was 1062 ms.
// Calls in the first 7 s after resume failed fast, not slowly, so 30 s only ends a guest that never answers.
export const PRLCTL_EXEC_TIMEOUT_MS = 30_000
