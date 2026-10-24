import {createServer, type Socket} from 'node:net'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {realPrlctl} from './prlctl'
import {CALL_TIMEOUT_MS} from '../../../guest/cdp-session'
import {openRelay, RELAY_CLOSE_TIMEOUT_MS, RELAY_OPEN_BOUND_MS, type Relay, type RelayService} from './relay'
import {isPort} from './relay-core'

// Runs on the host, as a child of vm, so WinGuest.injectSession can stay synchronous (Bun.spawnSync).
// Usage: cdp-forward.ts <uuid> <guest-port> <cdp-session action and arguments, without --port>
const CDP_FORWARD_PATH = import.meta.path
const TOOL_ROOT = join(import.meta.dir, '..', '..', '..')
const CDP_SESSION_PATH = join(TOOL_ROOT, 'guest', 'cdp-session.ts')
// The caller's working directory is often a PR worktree. Bun reads bunfig.toml (preload scripts) and .env from the working
// directory, so each child runs in the tool root with vm's own config and no .env, as bin/vm runs vm itself.
const bunArgv = (script: string, args: readonly string[]): string[] => [process.execPath, `--config=${join(TOOL_ROOT, 'bunfig.toml')}`, '--no-env-file', script, ...args]

export {CALL_TIMEOUT_MS as CDP_SESSION_CALL_TIMEOUT_MS} from '../../../guest/cdp-session'

// cdp-session import opens two host connections in turn: the /json/list fetch, then the page WebSocket. Each one costs at most
// one relay open and one relay close. CALL_TIMEOUT_MS bounds the one CDP call. cdp-session's fetch and WebSocket connect have no
// bound of their own, so this bound is the only one on them. The margin covers the Bun start of both children.
const CDP_IMPORT_CONNECTIONS = 2
const INJECT_SESSION_MARGIN_MS = 15_000
export const INJECT_SESSION_TIMEOUT_MS = CDP_IMPORT_CONNECTIONS * (RELAY_OPEN_BOUND_MS + RELAY_CLOSE_TIMEOUT_MS) + CALL_TIMEOUT_MS + INJECT_SESSION_MARGIN_MS

export type ForwardOutcome = {kind: 'exited'; code: number; stderr: string} | {kind: 'timed-out'; afterMs: number}

export type ForwardRequest = {uuid: string; guestPort: number; session: readonly string[]}
export type ForwardArgv = {ok: true; request: ForwardRequest} | {ok: false; reason: string}
export type HostForward = {port: number; stop(): Promise<void>}
export type ForwardDeps = {openRelay: (service: RelayService) => Promise<Relay>; runSession: (args: readonly string[]) => Promise<number>; warn: (line: string) => void}

const UUID_PATTERN = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i
const PORT_TEXT = /^[1-9][0-9]{0,4}$/

const refused = (reason: string): ForwardArgv => ({ok: false, reason: `cdp-forward: ${reason}`})

export function parseForwardArgv(argv: readonly string[]): ForwardArgv {
  const [uuid = '', portText = '', ...session] = argv
  if (!UUID_PATTERN.test(uuid)) return refused(`${JSON.stringify(uuid)} is not a VM uuid`)
  const guestPort = PORT_TEXT.test(portText) ? Number(portText) : Number.NaN
  if (!isPort(guestPort)) return refused(`the guest port must be from 1 to 65535, got ${JSON.stringify(portText)}`)
  if (session.length === 0) return refused('names no cdp-session action')
  if (session.includes('--port')) return refused('sets --port for cdp-session itself, so the session arguments must not hold one')
  return {ok: true, request: {uuid, guestPort, session}}
}

const socketSink = (socket: Socket): WritableStream<Uint8Array> =>
  new WritableStream({write: chunk => new Promise<void>(resolve => void socket.write(chunk, () => resolve()))})

// One relay session carries one TCP connection, because the guest session connects once to the Chrome port.
// The reply is read from the moment the relay opens, since close() drains an unread reply into nothing.
// The end and close listeners go on before the open, which takes seconds: a socket that closes during the open must still
// release its relay, or stop() waits for it forever.
async function carryConnection(socket: Socket, open: () => Promise<Relay>, warn: (line: string) => void): Promise<void> {
  const hostDone = new Promise<void>(resolve => {
    socket.once('end', resolve)
    socket.once('close', resolve)
  })
  socket.on('error', error => warn(`cdp-forward: a host connection failed: ${error.message}`))
  const relay = await open().catch((error: unknown) => {
    warn(`cdp-forward: the cdp relay did not open: ${errorText(error)}`)
    socket.destroy()
    return undefined
  })
  if (relay === undefined) return
  const replied = relay.readable.pipeTo(socketSink(socket)).finally(() => socket.end())
  // The socket reads its next chunk only after the relay has taken this one, so a fast host cannot fill vm's memory.
  socket.on('data', (chunk: Buffer) => {
    socket.pause()
    relay.write(new Uint8Array(chunk)).then(
      () => socket.resume(),
      (error: unknown) => {
        warn(`cdp-forward: the cdp relay refused host bytes: ${errorText(error)}`)
        socket.destroy()
      }
    )
  })
  socket.resume()
  await hostDone
  const outcomes = await Promise.allSettled([relay.close(), replied])
  for (const outcome of outcomes) if (outcome.status === 'rejected') warn(`cdp-forward: ${errorText(outcome.reason)}`)
}

// Binds only 127.0.0.1, so nothing off the host reaches the guest Chrome through this port.
export async function listenThroughRelay(open: () => Promise<Relay>, warn: (line: string) => void = line => void process.stderr.write(`${line}\n`)): Promise<HostForward> {
  const sockets = new Set<Socket>()
  const carries = new Set<Promise<void>>()
  const server = createServer({pauseOnConnect: true, allowHalfOpen: true}, socket => {
    sockets.add(socket)
    const carry = carryConnection(socket, open, warn).finally(() => {
      sockets.delete(socket)
      carries.delete(carry)
    })
    carries.add(carry)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new VmError('cdp-forward: the host listener has no TCP address', EXIT.software)
  return {
    port: address.port,
    stop: async () => {
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await Promise.all([closed, ...carries])
    }
  }
}

export async function forwardCdp(request: ForwardRequest, deps: ForwardDeps): Promise<number> {
  const forward = await listenThroughRelay(() => deps.openRelay({kind: 'cdp', port: request.guestPort}), deps.warn)
  try {
    const [action = '', ...rest] = request.session
    return await deps.runSession([action, '--port', `${forward.port}`, ...rest])
  } finally {
    await forward.stop()
  }
}

async function runCdpSession(args: readonly string[]): Promise<number> {
  const child = Bun.spawn(bunArgv(CDP_SESSION_PATH, args), {cwd: TOOL_ROOT, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit'})
  return child.exited
}

// WinGuest.injectSession's runCdpForward in production. stdin carries the cookie JSON, so cookie values never reach argv.
export function spawnCdpForwardSync(args: readonly string[], stdin: Uint8Array): ForwardOutcome {
  const child = Bun.spawnSync(bunArgv(CDP_FORWARD_PATH, args), {cwd: TOOL_ROOT, stdin, stdout: 'ignore', stderr: 'pipe', timeout: INJECT_SESSION_TIMEOUT_MS})
  if (child.exitedDueToTimeout === true) return {kind: 'timed-out', afterMs: INJECT_SESSION_TIMEOUT_MS}
  return {kind: 'exited', code: child.exitCode ?? EXIT.software, stderr: child.stderr.toString()}
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseForwardArgv(argv)
  const warn = (line: string) => void process.stderr.write(`${line}\n`)
  if (!parsed.ok) {
    warn(parsed.reason)
    return EXIT.usage
  }
  try {
    return await forwardCdp(parsed.request, {openRelay: service => openRelay(realPrlctl, parsed.request.uuid, service), runSession: runCdpSession, warn})
  } catch (error) {
    warn(`cdp-forward: ${errorText(error)}`)
    return error instanceof VmError ? error.exitCode : EXIT.software
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
