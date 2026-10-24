import {randomBytes as cryptoRandomBytes} from 'node:crypto'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {newRunId} from './exec-core'
import type {IPrlctl, PrlExecStream} from './prlctl'
import {isPort, parsePipeName, sessionToolArgs, type PipeName, type RelayService} from './relay-core'

export type {RelayService} from './relay-core'

export const SESSION_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-session.exe'
export const RELAY_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-relay.exe'
export const RELAY_CLOSE_TIMEOUT_MS = 5000

export type Relay = {write(bytes: Uint8Array): void; readable: ReadableStream<Uint8Array>; close(): Promise<void>}
export type RelayDeps = {randomBytes: (count: number) => Uint8Array; closeTimeoutMs: number}

const defaultDeps: RelayDeps = {randomBytes: count => new Uint8Array(cryptoRandomBytes(count)), closeTimeoutMs: RELAY_CLOSE_TIMEOUT_MS}

// The spike measured an 8.7 % flake rate on these calls. Each attempt names a fresh pipe, so a session left by a start that
// reached the guest after all never meets the relay, and waits out its accept deadline alone.
const SESSION_START_ATTEMPTS = 2

function freshPipeName(randomBytes: (count: number) => Uint8Array): PipeName {
  const runId = newRunId(randomBytes)
  const pipe = parsePipeName(runId)
  if (pipe === undefined) throw new VmError(`internal error: the run id ${runId} is not a pipe name`, EXIT.software)
  return pipe
}

async function startSession(prlctl: IPrlctl, uuid: string, service: RelayService, randomBytes: (count: number) => Uint8Array, attempt = 1): Promise<PipeName> {
  const pipe = freshPipeName(randomBytes)
  const result = await prlctl.exec(uuid, 'desktop', [SESSION_TOOL_PATH, ...sessionToolArgs(pipe, service)])
  if (result.hostCode === 0) return pipe
  if (attempt < SESSION_START_ATTEMPTS) return startSession(prlctl, uuid, service, randomBytes, attempt + 1)
  throw new VmError(`vm-session did not start in ${uuid} after ${attempt} prlctl exec calls: ${result.stderr.trim() || `host exit ${result.hostCode}`}`, EXIT.unavailable)
}

function checkedService(service: RelayService): RelayService {
  if (service.kind === 'cdp' && !isPort(service.port)) throw new VmError(`the cdp relay needs a guest port from 1 to 65535, got ${service.port}`, EXIT.usage)
  return service
}

async function endRelay(stream: PrlExecStream, abort: AbortController, timeoutMs: number): Promise<void> {
  stream.stdin.end()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  try {
    await stream.exited
  } finally {
    clearTimeout(timer)
  }
}

function closeOnce(stream: PrlExecStream, abort: AbortController, timeoutMs: number): () => Promise<void> {
  const state: {closing: Promise<void> | undefined} = {closing: undefined}
  return () => {
    state.closing ??= endRelay(stream, abort, timeoutMs)
    return state.closing
  }
}

export async function openRelay(prlctl: IPrlctl, uuid: string, service: RelayService, deps: RelayDeps = defaultDeps): Promise<Relay> {
  const checked = checkedService(service)
  const pipe = await startSession(prlctl, uuid, checked, deps.randomBytes)
  const abort = new AbortController()
  const stream = prlctl.execStream(uuid, 'system', [RELAY_TOOL_PATH, pipe], abort.signal)
  return {write: bytes => stream.stdin.write(bytes), readable: stream.stdout, close: closeOnce(stream, abort, deps.closeTimeoutMs)}
}
