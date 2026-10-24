import {randomBytes as cryptoRandomBytes} from 'node:crypto'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {newRunId} from './exec-core'
import type {IPrlctl, PrlExecStream} from './prlctl'
import {isPort, sessionToolArgs, type RelayService} from './relay-core'

export type {RelayService} from './relay-core'

export const SESSION_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-session.exe'
export const RELAY_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-relay.exe'
export const RELAY_CLOSE_TIMEOUT_MS = 5000

export type Relay = {write(bytes: Uint8Array): void; readable: ReadableStream<Uint8Array>; close(): Promise<void>}
export type RelayDeps = {randomBytes: (count: number) => Uint8Array; closeTimeoutMs: number}

const defaultDeps: RelayDeps = {randomBytes: count => new Uint8Array(cryptoRandomBytes(count)), closeTimeoutMs: RELAY_CLOSE_TIMEOUT_MS}

// A second vm-session for the same pipe name cannot create the pipe and exits, so a retry after a start that reached the guest
// still leaves one server. The spike measured an 8.7 % flake rate on these calls, every one before the guest ran.
const SESSION_START_ATTEMPTS = 2

async function startSession(prlctl: IPrlctl, uuid: string, argv: readonly string[], attempt = 1): Promise<void> {
  const result = await prlctl.exec(uuid, 'desktop', argv)
  if (result.hostCode === 0) return
  if (attempt < SESSION_START_ATTEMPTS) return startSession(prlctl, uuid, argv, attempt + 1)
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
  const pipe = newRunId(deps.randomBytes)
  await startSession(prlctl, uuid, [SESSION_TOOL_PATH, ...sessionToolArgs(pipe, checked)])
  const abort = new AbortController()
  const stream = prlctl.execStream(uuid, 'system', [RELAY_TOOL_PATH, pipe], abort.signal)
  return {write: bytes => stream.stdin.write(bytes), readable: stream.stdout, close: closeOnce(stream, abort, deps.closeTimeoutMs)}
}
