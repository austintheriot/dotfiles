import {expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {fakePrlctl, fakeVm, memoryGuest, type ExecFlake, type GuestProgram, type GuestServer} from './fake-prlctl'
import type {IPrlctl, PrlState, PrlUser} from './prlctl'
import {openRelay, RELAY_TOOL_PATH, SESSION_TOOL_PATH, type RelayService} from './relay'
import {parseRelayArgv, parseSessionArgv} from './relay-core'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const encode = (text: string) => encoder.encode(text)

const countingBytes = (count: number) => Uint8Array.from({length: count}, (_, index) => index)
// Each call starts where the last one ended, so every run id differs and the first one is PIPE.
function countingSource(): (count: number) => Uint8Array {
  const next = {start: 0}
  return count => {
    const bytes = Uint8Array.from({length: count}, (_, index) => (next.start + index) % 256)
    next.start += count
    return bytes
  }
}
const PIPE = `vm-${Array.from(countingBytes(16), byte => byte.toString(16).padStart(2, '0')).join('')}`

type SessionModel = 'json-rpc-echo' | 'raw-reply' | 'never-exits' | 'not-listening' | 'large-reply'
type GuestSession = {service: RelayService; received: Uint8Array[]; ended: boolean}

const RAW_REPLY = Uint8Array.from([0xff, 0x00, 0x0d, 0x0a, 0xc3, 0x28, 0x7b, 0x0a, 0x80])

function deferred<Value>() {
  const box: {resolve: (value: Value) => void} = {resolve: () => undefined}
  const promise = new Promise<Value>(resolve => {
    box.resolve = resolve
  })
  return {promise, resolve: (value: Value) => box.resolve(value)}
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  chunks.reduce((offset, chunk) => {
    out.set(chunk, offset)
    return offset + chunk.length
  }, 0)
  return out
}

const readAll = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer())

async function readLine(reader: ReadableStreamDefaultReader<Uint8Array>, pending: Uint8Array[] = []): Promise<string> {
  const joined = concat(pending)
  const newline = joined.indexOf(0x0a)
  if (newline >= 0) return decoder.decode(joined.subarray(0, newline))
  const {value, done} = await reader.read()
  if (done) throw new Error(`the relay ended before a full line: ${JSON.stringify(decoder.decode(joined))}`)
  return readLine(reader, [joined, value])
}

const echoReply = (line: string): string => {
  const request: unknown = JSON.parse(line)
  if (typeof request !== 'object' || request === null || !('id' in request) || !('params' in request)) throw new Error(`not a JSON-RPC request: ${line}`)
  return `${JSON.stringify({jsonrpc: '2.0', id: request.id, result: request.params})}\n`
}

// Like a real relay, this one cannot exit until its stdout is read: it hands out each piece of the reply only on demand.
function largeReplyServer(session: GuestSession, input: ReadableStream<Uint8Array>): ReturnType<GuestServer> {
  const exited = deferred<number>()
  const inputDone = (async () => {
    for await (const chunk of input) session.received.push(chunk)
    session.ended = true
  })()
  const pieces = {left: 64}
  const output = new ReadableStream<Uint8Array>(
    {
      pull: async controller => {
        if (pieces.left === 0) {
          await inputDone
          controller.close()
          exited.resolve(0)
          return
        }
        pieces.left -= 1
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x7a))
      }
    },
    {highWaterMark: 0}
  )
  return {output, exited: exited.promise}
}

// The fake session answers each request line, as the input and browser services do, or replies with raw bytes, as Chrome does on the cdp port.
function sessionServer(model: SessionModel, session: GuestSession, input: ReadableStream<Uint8Array>): ReturnType<GuestServer> {
  const exited = deferred<number>()
  const lineBuffer = {text: ''}
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start: controller => {
      if (model === 'raw-reply') controller.enqueue(RAW_REPLY)
    },
    transform: (chunk, controller) => {
      session.received.push(chunk)
      if (model !== 'json-rpc-echo') return
      lineBuffer.text += decoder.decode(chunk, {stream: true})
      const lines = lineBuffer.text.split('\n')
      lineBuffer.text = lines.pop() ?? ''
      for (const line of lines) controller.enqueue(encode(echoReply(line)))
    },
    flush: () => {
      session.ended = true
      exited.resolve(0)
    }
  })
  return {output: input.pipeThrough(transform), exited: model === 'never-exits' ? new Promise<number>(() => undefined) : exited.promise}
}

type WorldSetup = {model?: SessionModel; execFlake?: (call: number) => ExecFlake | undefined; state?: PrlState; closeTimeoutMs?: number; relayStderr?: string; uuid?: string}

function relayWorld(setup: WorldSetup = {}) {
  const vm = fakeVm({name: 'pr-qa-1-win', state: setup.state ?? 'running'})
  const sessionStarts: {user: PrlUser; argv: readonly string[]}[] = []
  const relayStarts: (readonly string[])[] = []
  const sessions = new Map<string, GuestSession>()
  const startSession: GuestProgram = ({user, argv}) => {
    sessionStarts.push({user, argv})
    const parsed = parseSessionArgv(argv.slice(1))
    if (!parsed.ok) return {code: EXIT.usage, stderr: parsed.reason}
    if (setup.model !== 'not-listening') sessions.set(parsed.pipe, {service: parsed.service, received: [], ended: false})
    return {code: 0}
  }
  const relay: GuestServer = (input, argv) => {
    relayStarts.push(argv)
    const parsed = parseRelayArgv(argv.slice(1))
    const session = parsed.ok ? sessions.get(parsed.pipe) : undefined
    if (session === undefined) return {output: new ReadableStream({start: controller => controller.close()}), exited: Promise.resolve(EXIT.unavailable), stderr: Promise.resolve(setup.relayStderr ?? `vm-relay: cannot connect to ${argv[1] ?? ''}\n`)}
    return setup.model === 'large-reply' ? largeReplyServer(session, input) : sessionServer(setup.model ?? 'json-rpc-echo', session, input)
  }
  const guest = memoryGuest({programs: {[SESSION_TOOL_PATH]: startSession}, servers: {[RELAY_TOOL_PATH]: relay}})
  const fake = fakePrlctl([vm], {guest, ...(setup.execFlake === undefined ? {} : {execFlake: setup.execFlake})})
  const execCalls = {count: 0}
  const prlctl: IPrlctl = {
    ...fake,
    exec: (...args) => {
      execCalls.count += 1
      return fake.exec(...args)
    }
  }
  const deps = {randomBytes: countingSource(), closeTimeoutMs: setup.closeTimeoutMs ?? 1000}
  return {
    sessionStarts,
    relayStarts,
    session: (pipe: string) => sessions.get(pipe),
    execCalls: () => execCalls.count,
    open: (service: RelayService) => openRelay(prlctl, setup.uuid ?? vm.uuid, service, deps)
  }
}

test('a JSON-RPC line and its reply round trip', async () => {
  const world = relayWorld()
  const relay = await world.open({kind: 'input'})
  const reader = relay.readable.getReader()

  relay.write(encode(`${JSON.stringify({jsonrpc: '2.0', id: 7, method: 'click', params: {x: 10, y: 20}})}\n`))

  expect(JSON.parse(await readLine(reader))).toEqual({jsonrpc: '2.0', id: 7, result: {x: 10, y: 20}})
  reader.releaseLock()
  await relay.close()
})

test('close ends the guest server', async () => {
  const world = relayWorld()
  const relay = await world.open({kind: 'browser'})

  await Promise.all([relay.close(), relay.close()])

  expect(world.session(PIPE)?.ended).toBe(true)
  expect(relay.readable.locked).toBe(true)
})

test('a 200 KB message arrives intact', async () => {
  const world = relayWorld()
  const relay = await world.open({kind: 'browser'})
  const reader = relay.readable.getReader()
  const text = Array.from({length: 200 * 1024}, (_, index) => String.fromCharCode(0x21 + (index % 90))).join('')
  const request = `${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'type', params: {text}})}\n`

  relay.write(encode(request))

  expect(JSON.parse(await readLine(reader))).toEqual({jsonrpc: '2.0', id: 1, result: {text}})
  expect(concat(world.session(PIPE)?.received ?? [])).toEqual(encode(request))
  expect(world.session(PIPE)?.received.length ?? 0).toBeGreaterThan(1)
  reader.releaseLock()
  await relay.close()
})

test('the cdp service carries raw bytes both ways unchanged', async () => {
  const world = relayWorld({model: 'raw-reply'})
  const relay = await world.open({kind: 'cdp', port: 9222})
  const sent = [Uint8Array.from({length: 256}, (_, index) => index), Uint8Array.from([0x0d, 0x0a, 0x00, 0xc3, 0x28, 0xef, 0xbb, 0xbf])]

  const reply = readAll(relay.readable)

  for (const chunk of sent) relay.write(chunk)
  await relay.close()

  expect(world.session(PIPE)?.service).toEqual({kind: 'cdp', port: 9222})
  expect(concat(world.session(PIPE)?.received ?? [])).toEqual(concat(sent))
  expect(await reply).toEqual(RAW_REPLY)
})

test('the session starts as the desktop user and the relay as system, with only fixed argv', async () => {
  const world = relayWorld()
  const relay = await world.open({kind: 'cdp', port: 9222})
  await relay.close()

  expect(world.sessionStarts).toEqual([{user: 'desktop', argv: [SESSION_TOOL_PATH, PIPE, 'cdp', '9222']}])
  expect(world.relayStarts).toEqual([[RELAY_TOOL_PATH, PIPE]])
})

test('a port outside 1 to 65535 is refused before prlctl runs', async () => {
  const world = relayWorld()
  for (const port of [0, -1, 65536, 1.5, Number.NaN]) {
    const error = await world.open({kind: 'cdp', port}).then(
      () => undefined,
      (rejection: unknown) => rejection
    )
    expect(error instanceof VmError ? error.exitCode : error).toBe(EXIT.usage)
  }
  expect(world.sessionStarts).toEqual([])
  expect(world.relayStarts).toEqual([])
})

test('a session start that flaked before the guest ran is retried', async () => {
  const world = relayWorld({execFlake: call => (call === 1 ? 'before-guest' : undefined)})
  const relay = await world.open({kind: 'input'})
  const reader = relay.readable.getReader()

  relay.write(encode('{"jsonrpc":"2.0","id":1,"params":"ok"}\n'))

  expect(JSON.parse(await readLine(reader))).toEqual({jsonrpc: '2.0', id: 1, result: 'ok'})
  expect(world.sessionStarts.length).toBe(1)
  reader.releaseLock()
  await relay.close()
})

test('a retried session start uses a fresh pipe name, and the relay joins the second one', async () => {
  const world = relayWorld({execFlake: call => (call === 1 ? 'after-guest' : undefined)})
  const relay = await world.open({kind: 'input'})

  const pipes = world.sessionStarts.map(start => start.argv[1])
  expect(pipes.length).toBe(2)
  expect(pipes[0]).toBe(PIPE)
  expect(pipes[1]).not.toBe(pipes[0])
  expect(world.relayStarts).toEqual([[RELAY_TOOL_PATH, pipes[1] ?? '']])
  await relay.close()
})

test('a session that cannot start is unavailable, and no relay starts', async () => {
  const world = relayWorld({state: 'stopped'})

  const error = await world.open({kind: 'input'}).then(
    () => undefined,
    (rejection: unknown) => rejection
  )

  expect(error instanceof VmError ? error.exitCode : error).toBe(EXIT.unavailable)
  expect(error instanceof VmError ? error.message : '').toContain('vm-session')
  expect(error instanceof VmError ? error.message : '').toContain('stopped')
  expect(world.execCalls()).toBe(1)
  expect(world.relayStarts).toEqual([])
})

test('a VM that is not registered fails after one session start', async () => {
  const world = relayWorld({uuid: '00000000-0000-4000-8000-00000000dead'})

  const error = await world.open({kind: 'input'}).then(
    () => undefined,
    (rejection: unknown) => rejection
  )

  expect(error instanceof VmError ? error.exitCode : error).toBe(EXIT.unavailable)
  expect(error instanceof VmError ? error.message : '').toContain('not registered')
  expect(world.execCalls()).toBe(1)
})

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (rejection: unknown) => rejection
  )

test('close rejects with the relay exit code and its stderr when the relay fails', async () => {
  const world = relayWorld({model: 'not-listening'})
  const relay = await world.open({kind: 'input'})

  const error = await rejectionOf(relay.close())

  expect(error instanceof VmError ? error.exitCode : error).toBe(EXIT.unavailable)
  expect(error instanceof VmError ? error.message : '').toContain(`exit ${EXIT.unavailable}`)
  expect(error instanceof VmError ? error.message : '').toContain(`vm-relay: cannot connect to ${PIPE}`)
})

test('readable errors with the same VmError when the relay exits nonzero before close', async () => {
  const world = relayWorld({model: 'not-listening'})
  const relay = await world.open({kind: 'input'})

  const readError = await rejectionOf(readAll(relay.readable))
  const closeError = await rejectionOf(relay.close())

  expect(readError).toBeInstanceOf(VmError)
  expect(closeError).toBe(readError)
})

test('the relay stderr in the error is capped to its last 4 KB', async () => {
  const world = relayWorld({model: 'not-listening', relayStderr: `${'x'.repeat(10_000)}LAST LINE\n`})
  const relay = await world.open({kind: 'input'})

  const error = await rejectionOf(relay.close())
  const message = error instanceof VmError ? error.message : ''

  expect(message).toContain('LAST LINE')
  expect(message.length).toBeLessThan(4096 + 300)
})

test('close drains a large reply that the caller never reads, and the relay exits 0', async () => {
  const world = relayWorld({model: 'large-reply', closeTimeoutMs: 200})
  const relay = await world.open({kind: 'browser'})

  relay.write(encode('{"jsonrpc":"2.0","id":1,"method":"snapshot"}\n'))
  const error = await rejectionOf(relay.close())

  expect(error).toBeUndefined()
  expect(world.session(PIPE)?.ended).toBe(true)
})

test('close ends a relay whose guest side never exits', async () => {
  const world = relayWorld({model: 'never-exits', closeTimeoutMs: 20})
  const relay = await world.open({kind: 'input'})

  const started = performance.now()

  const error = await rejectionOf(relay.close())

  expect(performance.now() - started).toBeLessThan(1000)
  expect(error instanceof VmError ? error.message : '').toContain('did not exit within 20 ms')
  expect(world.session(PIPE)?.ended).toBe(true)
})
