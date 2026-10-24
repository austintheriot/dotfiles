import {randomBytes as cryptoRandomBytes} from 'node:crypto'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {newRunId, PRLCTL_EXEC_TIMEOUT_MS} from './exec-core'
import {readVmState} from './exec'
import {stderrTail, type IPrlctl, type PrlExecStream} from './prlctl'
import {isPort, parsePipeName, sessionToolArgs, type PipeName, type RelayService} from './relay-core'

export type {RelayService} from './relay-core'

export const SESSION_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-session.exe'
export const RELAY_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-relay.exe'
export const RELAY_CLOSE_TIMEOUT_MS = 5000

export type Relay = {write(bytes: Uint8Array): Promise<void>; readable: ReadableStream<Uint8Array>; close(): Promise<void>}
export type RelayDeps = {randomBytes: (count: number) => Uint8Array; closeTimeoutMs: number}

const defaultDeps: RelayDeps = {randomBytes: count => new Uint8Array(cryptoRandomBytes(count)), closeTimeoutMs: RELAY_CLOSE_TIMEOUT_MS}

// The spike measured an 8.7 % flake rate on these calls. Each attempt names a fresh pipe, so a session left by a start that
// reached the guest after all never meets the relay, and waits out its accept deadline alone.
const SESSION_START_ATTEMPTS = 2
// The longest openRelay can take: every session start attempt runs to the prlctl exec bound.
export const RELAY_OPEN_BOUND_MS = SESSION_START_ATTEMPTS * PRLCTL_EXEC_TIMEOUT_MS

function freshPipeName(randomBytes: (count: number) => Uint8Array): PipeName {
  const runId = newRunId(randomBytes)
  const pipe = parsePipeName(runId)
  if (pipe === undefined) throw new VmError(`internal error: the run id ${runId} is not a pipe name`, EXIT.software)
  return pipe
}

const startFailure = (uuid: string, attempt: number, why: string) => new VmError(`vm-session did not start in ${uuid} after ${attempt} prlctl exec calls: ${why}`, EXIT.unavailable)

// A VM that is not running fails every attempt the same way, so only a running VM gets a second attempt.
async function startSession(prlctl: IPrlctl, uuid: string, service: RelayService, randomBytes: (count: number) => Uint8Array, attempt = 1): Promise<PipeName> {
  const pipe = freshPipeName(randomBytes)
  const result = await prlctl.exec(uuid, 'desktop', [SESSION_TOOL_PATH, ...sessionToolArgs(pipe, service)])
  if (result.hostCode === 0) return pipe
  const why = result.stderr.trim() || `host exit ${result.hostCode}`
  const vm = readVmState(prlctl, uuid)
  if (vm.state !== 'running') throw startFailure(uuid, attempt, `${vm.name} is ${vm.state} (${why})`)
  if (attempt < SESSION_START_ATTEMPTS) return startSession(prlctl, uuid, service, randomBytes, attempt + 1)
  throw startFailure(uuid, attempt, why)
}

function checkedService(service: RelayService): RelayService {
  if (service.kind === 'cdp' && !isPort(service.port)) throw new VmError(`the cdp relay needs a guest port from 1 to 65535, got ${service.port}`, EXIT.usage)
  return service
}

type RelayLife = {stream: PrlExecStream; abort: AbortController; closing: boolean; failure: Promise<VmError | undefined>}

function relayFailure(code: number, stderr: string, stoppedAfterMs: number | undefined): VmError {
  const cause = stoppedAfterMs === undefined ? `vm-relay exited with exit ${code}` : `vm-relay did not exit within ${stoppedAfterMs} ms after close, so vm stopped it (exit ${code})`
  const tail = stderrTail(stderr).trim()
  return new VmError(tail === '' ? cause : `${cause}: ${tail}`, EXIT.unavailable)
}

function watchRelay(stream: PrlExecStream, abort: AbortController, closeTimeoutMs: number): RelayLife {
  const failure = stream.exited.then(async code => (code === 0 ? undefined : relayFailure(code, await stream.stderr, abort.signal.aborted ? closeTimeoutMs : undefined)))
  return {stream, abort, closing: false, failure}
}

// The host reads end-of-stream as "no more bytes", so a relay that died before close must surface as an error, not as an empty reply.
function guardedReadable(life: RelayLife): ReadableStream<Uint8Array> {
  const reader = life.stream.stdout.getReader()
  return new ReadableStream<Uint8Array>({
    pull: async controller => {
      const {value, done} = await reader.read()
      if (!done) return controller.enqueue(value)
      const error = life.closing ? undefined : await life.failure
      if (error === undefined) controller.close()
      else controller.error(error)
    },
    cancel: reason => reader.cancel(reason)
  })
}

// The relay cannot exit while its stdout is full, so an unread reply would hold close() until the abort.
// A locked readable belongs to a caller that is reading it, so close() leaves that one alone.
const drainUnread = (readable: ReadableStream<Uint8Array>): void => {
  if (!readable.locked) void readable.pipeTo(new WritableStream()).catch(() => undefined)
}

async function endRelay(life: RelayLife, readable: ReadableStream<Uint8Array>, timeoutMs: number): Promise<void> {
  life.closing = true
  life.stream.stdin.end()
  drainUnread(readable)
  const timer = setTimeout(() => life.abort.abort(), timeoutMs)
  try {
    const error = await life.failure
    if (error !== undefined) throw error
  } finally {
    clearTimeout(timer)
  }
}

function closeOnce(life: RelayLife, readable: ReadableStream<Uint8Array>, timeoutMs: number): () => Promise<void> {
  const state: {closing: Promise<void> | undefined} = {closing: undefined}
  return () => {
    state.closing ??= endRelay(life, readable, timeoutMs)
    return state.closing
  }
}

export async function openRelay(prlctl: IPrlctl, uuid: string, service: RelayService, deps: RelayDeps = defaultDeps): Promise<Relay> {
  const checked = checkedService(service)
  const pipe = await startSession(prlctl, uuid, checked, deps.randomBytes)
  const abort = new AbortController()
  const life = watchRelay(prlctl.execStream(uuid, 'system', [RELAY_TOOL_PATH, pipe], abort.signal), abort, deps.closeTimeoutMs)
  const readable = guardedReadable(life)
  return {write: async bytes => await life.stream.stdin.write(bytes), readable, close: closeOnce(life, readable, deps.closeTimeoutMs)}
}
