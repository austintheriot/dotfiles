// A pipe name has the run id format (exec-core newRunId). Core files import nothing under src/platform, so the pattern is
// repeated here, and relay-core.test.ts checks that it accepts exactly what parseRunId accepts.
export type PipeName = string & {readonly __pipeName: unique symbol}

const PIPE_NAME_PATTERN = /^vm-[0-9a-f]{32}$/

const isPipeName = (text: string): text is PipeName => PIPE_NAME_PATTERN.test(text)

export const parsePipeName = (text: string): PipeName | undefined => (isPipeName(text) ? text : undefined)

export type RelayService = {kind: 'browser'} | {kind: 'input'} | {kind: 'cdp'; port: number}
export type SessionArgv = {ok: true; pipe: PipeName; service: RelayService} | {ok: false; reason: string}
export type RelayArgv = {ok: true; pipe: PipeName} | {ok: false; reason: string}

// The spike measured the relay connect at under 1 s. The relay retries for 15 s because the session can start late after a resume.
export const RELAY_CONNECT_DEADLINE_MS = 15_000
// A session whose relay never connects exits on its own, so a flaked relay start leaves no server behind.
export const SESSION_ACCEPT_DEADLINE_MS = 30_000
// After the host's end frame, the browser service gives the MCP server this long to exit on its own stdin EOF, then kills it.
// The host's browser close bound is derived from it, so the guest kill always comes before the host gives up.
export const BROWSER_SERVER_EXIT_GRACE_MS = 5000

const MAX_PORT = 65535
const PORT_TEXT = /^[1-9][0-9]{0,4}$/

export const isPort = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= MAX_PORT

const parsePort = (text: string): number | undefined => {
  const port = PORT_TEXT.test(text) ? Number(text) : undefined
  return port !== undefined && isPort(port) ? port : undefined
}

export const pipePath = (pipe: PipeName): string => `\\\\.\\pipe\\${pipe}`

export const sessionToolArgs = (pipe: PipeName, service: RelayService): string[] =>
  service.kind === 'cdp' ? [pipe, service.kind, `${service.port}`] : [pipe, service.kind]

function parseService(args: readonly string[]): RelayService | string {
  const [kind, port, ...extra] = args
  if (extra.length > 0) return `takes no argument after ${port ?? ''}`
  if (kind === 'browser' || kind === 'input') return port === undefined ? {kind} : `the ${kind} service takes no port, got ${JSON.stringify(port)}`
  if (kind !== 'cdp') return `names no service: ${JSON.stringify(kind ?? '')} is not browser, input, or cdp`
  const parsed = port === undefined ? undefined : parsePort(port)
  return parsed === undefined ? `the cdp service needs a port from 1 to ${MAX_PORT}, got ${JSON.stringify(port ?? '')}` : {kind, port: parsed}
}

export function parseSessionArgv(argv: readonly string[]): SessionArgv {
  const [pipeText = '', ...rest] = argv
  const pipe = parsePipeName(pipeText)
  if (pipe === undefined) return {ok: false, reason: `vm-session: ${JSON.stringify(pipeText)} is not a pipe name`}
  const service = parseService(rest)
  return typeof service === 'string' ? {ok: false, reason: `vm-session: ${service}`} : {ok: true, pipe, service}
}

export function parseRelayArgv(argv: readonly string[]): RelayArgv {
  const [pipeText = '', ...extra] = argv
  const pipe = parsePipeName(pipeText)
  if (pipe === undefined) return {ok: false, reason: `vm-relay: ${JSON.stringify(pipeText)} is not a pipe name`}
  return extra.length === 0 ? {ok: true, pipe} : {ok: false, reason: `vm-relay: takes only the run id, got ${extra.length} more arguments`}
}

// Bun ends both directions of a client socket on end(), so the relay cannot half-close the pipe to say the host is done.
// Bytes toward the session therefore travel in frames: a 4-byte big-endian length, then the bytes. A zero length is the end.
// Bytes toward the relay stay raw, because the session ends its side last.
export const MAX_FRAME_BYTES = 64 * 1024
const HEADER_BYTES = 4
export const END_FRAME: Uint8Array = new Uint8Array(HEADER_BYTES)
export type FrameStep = {ok: true; payloads: Uint8Array[]; pending: Uint8Array; ended: boolean} | {ok: false; reason: string}

const frameOf = (payload: Uint8Array): Uint8Array => {
  const frame = new Uint8Array(HEADER_BYTES + payload.length)
  new DataView(frame.buffer).setUint32(0, payload.length)
  frame.set(payload, HEADER_BYTES)
  return frame
}

export const encodeFrames = (bytes: Uint8Array): Uint8Array[] =>
  Array.from({length: Math.ceil(bytes.length / MAX_FRAME_BYTES)}, (_, index) => frameOf(bytes.subarray(index * MAX_FRAME_BYTES, (index + 1) * MAX_FRAME_BYTES)))

const joined = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length === 0) return right
  const out = new Uint8Array(left.length + right.length)
  out.set(left, 0)
  out.set(right, left.length)
  return out
}

// A loop, not recursion: one pipe read can hold thousands of small frames.
function decodeFrom(buffer: Uint8Array): FrameStep {
  const payloads: Uint8Array[] = []
  for (let offset = 0; ; ) {
    if (buffer.length - offset < HEADER_BYTES) return {ok: true, payloads, pending: buffer.slice(offset), ended: false}
    const length = new DataView(buffer.buffer, buffer.byteOffset + offset, HEADER_BYTES).getUint32(0)
    if (length === 0) return {ok: true, payloads, pending: new Uint8Array(), ended: true}
    if (length > MAX_FRAME_BYTES) return {ok: false, reason: `a frame of ${length} bytes is over the ${MAX_FRAME_BYTES}-byte limit`}
    const end = offset + HEADER_BYTES + length
    if (buffer.length < end) return {ok: true, payloads, pending: buffer.slice(offset), ended: false}
    payloads.push(buffer.slice(offset + HEADER_BYTES, end))
    offset = end
  }
}

export const decodeFrames = (pending: Uint8Array, chunk: Uint8Array): FrameStep => decodeFrom(joined(pending, chunk))
