import {basename, join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {
  guestToolPath,
  LOST_RUN_EXIT,
  START_DEADLINE_MS,
  SWEEP_CONFIRM_GAP_MS,
  commandScript,
  type ScriptCwd,
  confirmedStaleRuns,
  heartbeatStale,
  mapGuestExit,
  newRunId,
  nextStep,
  parseRunId,
  runFiles,
  runState,
  sweepable,
  watchHeartbeat,
  type CommandBody,
  type ExitRecord,
  type HeartbeatWatch,
  type LauncherMode,
  type NextStep,
  type RunFiles,
  type RunId,
  type RunState,
  type StaleLook,
  type SweepCandidate
} from './exec-core'
import type {IPrlctl, PrlExecResult, PrlUser} from './prlctl'
import type {IShareFiles, Share} from './share'
import {tailFile} from './tail-file'

export const LAUNCHER_PATH = guestToolPath('vm-launcher')
export const EXEC_STDOUT_CLOSED = 141

// The caller aborts the exec signal with this reason when the reader of host stdout goes away.
export class ReaderClosedError extends Error {
  public constructor() {
    super('the reader of vm exec output closed')
  }
}

export type RunDeps = {prlctl: IPrlctl; files: IShareFiles; clock: () => number; randomBytes: (count: number) => Uint8Array}
export type Token = 'standard' | 'elevated'

export type WinExecRequest = {
  share: Share
  body: CommandBody
  cwd: ScriptCwd
  token: Token
  stdin: Uint8Array | undefined
  stdout: (bytes: Uint8Array) => void
  stderr: (bytes: Uint8Array) => void
  signal: AbortSignal
}

export type RunToExitRequest = {share: Share; body: CommandBody; cwd: ScriptCwd; token: Token; stdin: Uint8Array | undefined; timeoutMs: number}
export type RunOutput = {code: number; stdout: Uint8Array; stderr: Uint8Array}

const POLL_MS = 50
// Task 1 saw no stdout byte become visible later than the exit file, so this bound only ends a run whose output never arrives.
const DRAIN_DEADLINE_MS = 5000

type Launch = {attempts: number; returnedAt: number | undefined; lastFailure: string | undefined}
type Observation = {state: RunState; statusMs: number | undefined}

class Halted extends Error {}

// The VM is not running, so its run can still be alive: vm neither stops the run nor deletes its folder.
class KeptRunError extends VmError {}

const decoder = new TextDecoder()
const encoder = new TextEncoder()

const launcherArgv = (share: Share, runId: RunId, mode: LauncherMode): string[] => [LAUNCHER_PATH, share.guestUnc, runId, mode]
const userFor = (token: Token): PrlUser => (token === 'standard' ? 'desktop' : 'system')

const failureOf = (result: PrlExecResult): string | undefined => (result.hostCode === 0 ? undefined : `exit ${result.hostCode}: ${result.stderr.trim()}`)

function startRun(deps: RunDeps, share: Share, body: CommandBody, cwd: ScriptCwd, stdin: Uint8Array | undefined): {runId: RunId; run: RunFiles} {
  const runId = newRunId(deps.randomBytes)
  const run = runFiles(share.hostDir, runId)
  if (stdin !== undefined) deps.files.write(run.stdin, stdin)
  deps.files.write(run.script, commandScript(body, cwd))
  return {runId, run}
}

function observe(files: IShareFiles, run: RunFiles): Observation {
  const statusMs = files.modifiedMs(run.status)
  const exit = files.read(run.exit)
  return {state: runState({status: statusMs === undefined ? undefined : 'started', exit: exit === undefined ? undefined : decoder.decode(exit)}), statusMs}
}

// A heartbeat that vm watched stay unchanged for the sweep bound means the launcher is gone: the guest restarted, or the launcher died.
const decide = (observation: Observation, heartbeat: HeartbeatWatch | undefined, launch: Launch, now: number): NextStep =>
  nextStep({
    state: observation.state,
    launcherReturned: launch.returnedAt !== undefined,
    attempts: launch.attempts,
    startDeadlinePassed: launch.returnedAt !== undefined && now - launch.returnedAt >= START_DEADLINE_MS,
    guestRebooted: heartbeatStale(heartbeat, now)
  })

export type VmState = {name: string; state: string}

export function readVmState(prlctl: IPrlctl, uuid: string): VmState {
  try {
    const vm = prlctl.list().find(entry => entry.uuid === uuid)
    return vm === undefined ? {name: uuid, state: 'not registered'} : {name: vm.name, state: vm.state}
  } catch (error) {
    return {name: uuid, state: `in an unknown state (${errorText(error)})`}
  }
}

const exitedRecord = (state: RunState, runId: RunId): ExitRecord => {
  if (state.kind !== 'exited') throw new VmError(`vm: internal error: run ${runId} is done but has no exit record`, EXIT.software)
  return state.record
}

const lostError = (runId: RunId, reason: string, launch: Launch): VmError =>
  new VmError(`vm: guest run ${runId} was lost: ${reason}${launch.lastFailure === undefined ? '' : ` (last launcher call: ${launch.lastFailure})`}`, LOST_RUN_EXIT)

// A suspended VM or a stopped guest looks like a lost run from the share, so vm reads the VM state before it gives up on a run.
function lostOrKept(prlctl: IPrlctl, uuid: string, runId: RunId, reason: string, launch: Launch): VmError {
  const vm = readVmState(prlctl, uuid)
  if (vm.state === 'running') return lostError(runId, reason, launch)
  return new KeptRunError(`vm: ${vm.name} is ${vm.state}; the run ${runId} is kept`, EXIT.unavailable)
}

function sweepCandidate(files: IShareFiles, run: RunFiles, now: number): SweepCandidate | undefined {
  const exitMs = files.modifiedMs(run.exit)
  if (exitMs !== undefined) return {kind: 'exited', exitAgeMs: now - exitMs}
  const statusMs = files.modifiedMs(run.status)
  if (statusMs !== undefined) return {kind: 'running', heartbeatAgeMs: now - statusMs}
  const folderMs = files.modifiedMs(run.script) ?? files.modifiedMs(run.dir)
  return folderMs === undefined ? undefined : {kind: 'not-started', folderAgeMs: now - folderMs}
}

type SweepMarks = {at: number; runs: readonly StaleLook[]}

// The first look deletes exited and unstarted runs that are old enough, and only marks running runs with a stale heartbeat.
function sweepFirstLook(files: IShareFiles, share: Share, now: number): SweepMarks {
  const runIds = files.list(join(share.hostDir, 'runs')).flatMap(name => {
    const runId = parseRunId(name)
    return runId === undefined ? [] : [runId]
  })
  const marked = runIds.flatMap((runId): StaleLook[] => {
    const run = runFiles(share.hostDir, runId)
    const candidate = sweepCandidate(files, run, now)
    if (candidate === undefined || !sweepable(candidate)) return []
    if (candidate.kind === 'running') return [{runId, statusMs: files.modifiedMs(run.status)}]
    files.remove(run.dir)
    return []
  })
  return {at: now, runs: marked}
}

const lookAgain = (files: IShareFiles, share: Share, runIds: readonly RunId[]): StaleLook[] =>
  runIds.map(runId => {
    const run = runFiles(share.hostDir, runId)
    return {runId, statusMs: files.modifiedMs(run.exit) === undefined ? files.modifiedMs(run.status) : undefined}
  })

function sweepSecondLook(deps: RunDeps, uuid: string, share: Share, marks: SweepMarks, now: number): void {
  if (marks.runs.length === 0) return
  const second = {at: now, runs: lookAgain(deps.files, share, marks.runs.map(look => look.runId)), vmRunning: readVmState(deps.prlctl, uuid).state === 'running'}
  for (const runId of confirmedStaleRuns(marks, second)) deps.files.remove(runFiles(share.hostDir, runId).dir)
}

const exitNotes = (record: ExitRecord): string[] => {
  const truncated = record.truncated === true ? [`vm: guest exit code ${record.guestCode} is only the low 8 bits of the real code`] : []
  const note = mapGuestExit(record.guestCode).note
  return [...truncated, ...(note === undefined ? [] : [note])]
}

const stopFailure = (runId: RunId, failure: string): string => `vm: could not stop guest run ${runId}, so its command can still be running (${failure})`

// stop is a GUI launcher call that returns at once, so a non-zero host code is the exec flake, and one more call covers it.
async function stopRun(deps: RunDeps, uuid: string, share: Share, runId: RunId): Promise<string | undefined> {
  const argv = launcherArgv(share, runId, 'stop')
  const attempt = () => deps.prlctl.exec(uuid, 'system', argv).then(failureOf, (error: unknown) => errorText(error))
  const first = await attempt()
  if (first === undefined) return undefined
  const second = await attempt()
  return second === undefined ? undefined : stopFailure(runId, second)
}

function stopRunSync(deps: RunDeps, uuid: string, share: Share, runId: RunId): string | undefined {
  const argv = launcherArgv(share, runId, 'stop')
  const attempt = (): string | undefined => {
    try {
      return failureOf(deps.prlctl.execSync(uuid, 'system', argv))
    } catch (error) {
      return errorText(error)
    }
  }
  const first = attempt()
  if (first === undefined) return undefined
  const second = attempt()
  return second === undefined ? undefined : stopFailure(runId, second)
}

const abortedOutcome = (signal: AbortSignal): number => {
  if (signal.reason instanceof ReaderClosedError) return EXEC_STDOUT_CLOSED
  throw signal.reason
}

export async function winExec(deps: RunDeps & {sleep: (ms: number) => Promise<void>}, uuid: string, request: WinExecRequest): Promise<number> {
  if (request.signal.aborted) return abortedOutcome(request.signal)
  const marks = sweepFirstLook(deps.files, request.share, deps.clock())
  const sweep = {confirmed: false}
  // The second look runs once, at the first moment it is due, so an exec shorter than the gap leaves its marks for a later exec.
  const confirmSweepWhenDue = () => {
    if (sweep.confirmed || deps.clock() - marks.at < SWEEP_CONFIRM_GAP_MS) return
    sweep.confirmed = true
    sweepSecondLook(deps, uuid, request.share, marks, deps.clock())
  }
  const {runId, run} = startRun(deps, request.share, request.body, request.cwd, request.stdin)
  const launch: Launch = {attempts: 0, returnedAt: undefined, lastFailure: undefined}
  const heartbeat: {watch: HeartbeatWatch | undefined} = {watch: undefined}
  const launcherCalls: Promise<void>[] = []
  const outcome: {record: ExitRecord | undefined} = {record: undefined}
  const halt = new AbortController()
  const onAbort = () => halt.abort()
  request.signal.addEventListener('abort', onAbort, {once: true})
  if (request.signal.aborted) halt.abort()

  // The exit file is the only completion signal, so a failed launcher call only counts as a returned one.
  const callLauncher = () => {
    launch.attempts += 1
    launch.returnedAt = undefined
    const attempt = launch.attempts
    const call = deps.prlctl.exec(uuid, userFor(request.token), launcherArgv(request.share, runId, request.token)).then(failureOf, (error: unknown) => errorText(error))
    launcherCalls.push(
      call.then(failure => {
        if (launch.attempts !== attempt) return
        launch.lastFailure = failure
        launch.returnedAt = deps.clock()
      })
    )
  }

  const pause = async (ms: number) => {
    if (halt.signal.aborted) throw new Halted()
    await deps.sleep(ms)
    if (halt.signal.aborted) throw new Halted()
  }

  const watch = async (): Promise<void> => {
    callLauncher()
    for (;;) {
      const observation = observe(deps.files, run)
      heartbeat.watch = watchHeartbeat(heartbeat.watch, observation.statusMs, deps.clock())
      const step = decide(observation, heartbeat.watch, launch, deps.clock())
      confirmSweepWhenDue()
      if (step.kind === 'done') {
        outcome.record = exitedRecord(observation.state, runId)
        return
      }
      if (step.kind === 'lost') throw lostOrKept(deps.prlctl, uuid, runId, step.reason, launch)
      if (step.kind === 'retry') callLauncher()
      await pause(POLL_MS)
    }
  }

  const tail = (path: string, sink: (bytes: Uint8Array) => void, count: (record: ExitRecord) => number) =>
    tailFile(path, sink, () => (outcome.record === undefined ? undefined : count(outcome.record)), {pollMs: POLL_MS, drainDeadlineMs: DRAIN_DEADLINE_MS, clock: deps.clock, sleep: pause})

  const haltOnFailure = (task: Promise<void>) =>
    task.catch((error: unknown) => {
      halt.abort()
      throw error
    })

  const settled = await Promise.allSettled([
    haltOnFailure(watch()),
    haltOnFailure(tail(run.stdout, request.stdout, record => record.stdoutBytes)),
    haltOnFailure(tail(run.stderr, request.stderr, record => record.stderrBytes))
  ])
  request.signal.removeEventListener('abort', onAbort)
  const failure: unknown = settled.flatMap(result => (result.status === 'rejected' && !(result.reason instanceof Halted) ? [result.reason] : []))[0]
  const record = outcome.record
  const finished = !request.signal.aborted && failure === undefined && record !== undefined

  if (failure instanceof KeptRunError) {
    await Promise.allSettled(launcherCalls)
    throw failure
  }
  const stopNote = finished ? undefined : await stopRun(deps, uuid, request.share, runId)
  // The folder goes before the wait: a launcher call that the guest receives late then finds no folder and runs nothing.
  deps.files.remove(run.dir)
  await Promise.allSettled(launcherCalls)
  if (stopNote !== undefined) request.stderr(encoder.encode(`${stopNote}\n`))

  if (request.signal.aborted) return abortedOutcome(request.signal)
  if (failure instanceof ReaderClosedError) return EXEC_STDOUT_CLOSED
  if (failure !== undefined) throw failure
  if (record === undefined) throw new VmError(`vm: internal error: run ${runId} ended with no exit record`, EXIT.software)
  confirmSweepWhenDue()
  for (const note of exitNotes(record)) request.stderr(encoder.encode(`${note}\n`))
  return mapGuestExit(record.guestCode).code
}

function readCounted(deps: RunDeps & {sleepSync: (ms: number) => void}, path: string, count: number, deadlineAt: number): Uint8Array {
  for (;;) {
    const bytes = deps.files.read(path) ?? new Uint8Array()
    if (bytes.length >= count) return bytes.slice(0, count)
    if (deps.clock() >= deadlineAt) throw new VmError(`output file ${basename(path)} has ${bytes.length} of ${count} bytes after the exit file`, EXIT.unavailable)
    deps.sleepSync(POLL_MS)
  }
}

// Internal guest operations keep IGuest synchronous, so this path blocks. It returns the raw guest code, not the vm exit status.
export function runToExit(deps: RunDeps & {sleepSync: (ms: number) => void}, uuid: string, request: RunToExitRequest): RunOutput {
  const {runId, run} = startRun(deps, request.share, request.body, request.cwd, request.stdin)
  const startedAt = deps.clock()
  const launch: Launch = {attempts: 0, returnedAt: undefined, lastFailure: undefined}
  const heartbeat: {watch: HeartbeatWatch | undefined} = {watch: undefined}

  const callLauncher = () => {
    launch.attempts += 1
    launch.returnedAt = undefined
    try {
      launch.lastFailure = failureOf(deps.prlctl.execSync(uuid, userFor(request.token), launcherArgv(request.share, runId, request.token)))
    } catch (error) {
      launch.lastFailure = errorText(error)
    }
    launch.returnedAt = deps.clock()
  }

  const abandon = (error: VmError): never => {
    const stopNote = stopRunSync(deps, uuid, request.share, runId)
    deps.files.remove(run.dir)
    throw stopNote === undefined ? error : new VmError(`${error.message}. ${stopNote}`, error.exitCode, {cause: error})
  }

  const collect = (record: ExitRecord): RunOutput => {
    const deadlineAt = deps.clock() + DRAIN_DEADLINE_MS
    try {
      return {code: record.guestCode, stdout: readCounted(deps, run.stdout, record.stdoutBytes, deadlineAt), stderr: readCounted(deps, run.stderr, record.stderrBytes, deadlineAt)}
    } finally {
      deps.files.remove(run.dir)
    }
  }

  callLauncher()
  for (;;) {
    if (deps.clock() - startedAt > request.timeoutMs) abandon(new VmError(`vm: guest run ${runId} did not finish within ${request.timeoutMs} ms`, EXIT.unavailable))
    const observation = observe(deps.files, run)
    heartbeat.watch = watchHeartbeat(heartbeat.watch, observation.statusMs, deps.clock())
    const step = decide(observation, heartbeat.watch, launch, deps.clock())
    if (step.kind === 'done') return collect(exitedRecord(observation.state, runId))
    if (step.kind === 'lost') {
      const error = lostOrKept(deps.prlctl, uuid, runId, step.reason, launch)
      if (error instanceof KeptRunError) throw error
      abandon(error)
    }
    if (step.kind === 'retry') callLauncher()
    deps.sleepSync(POLL_MS)
  }
}
