import {expect, test} from 'bun:test'
import {connect} from 'node:net'
import {EXIT} from '../../config'
import {CDP_SESSION_CALL_TIMEOUT_MS, forwardCdp, INJECT_SESSION_TIMEOUT_MS, listenThroughRelay, parseForwardArgv, spawnCdpForwardSync} from './cdp-forward'
import {parseInvocation} from '../../../guest/cdp-session'
import {WIN_CHROME_PORT} from './chrome-policy'
import {CHROME_PORT} from '../mac/constants'
import {fakePrlctl, fakeVm, memoryGuest, type GuestProgram, type GuestServer} from './fake-prlctl'
import {openRelay, RELAY_CLOSE_TIMEOUT_MS, RELAY_OPEN_BOUND_MS, RELAY_TOOL_PATH, SESSION_TOOL_PATH, type Relay, type RelayService} from './relay'
import {parseRelayArgv, parseSessionArgv} from './relay-core'

const UUID = 'b0000000-0000-4000-8000-000000000013'
const REQUEST = new Uint8Array([...new TextEncoder().encode('GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'), 0x00, 0xff, 0xc3, 0x28])
const REPLY = new Uint8Array([...new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n'), 0xef, 0xbb, 0xbf, 0x80])

function counting(): (count: number) => Uint8Array {
  const next = {start: 0}
  return count => {
    const bytes = Uint8Array.from({length: count}, (_, index) => (next.start + index) % 256)
    next.start += count
    return bytes
  }
}

const concat = (chunks: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(chunks))

type GuestConnection = {service: RelayService; received: Uint8Array[]; ended: boolean}
// reply answers REQUEST with REPLY, as Chrome answers an HTTP request. echo sends every byte back, as a stand-in for large CDP traffic.
type ChromeModel = 'reply' | 'echo'

// Each relay session stands in for one TCP connection to Chrome in the guest. Chrome answers once the whole request is in,
// and keeps the connection open until the host side ends, as Chrome does with a keep-alive request.
function cdpWorld(model: ChromeModel = 'reply') {
  const vm = fakeVm({name: 'pr-qa-1-win', uuid: UUID, state: 'running'})
  const services = new Map<string, RelayService>()
  const connections: GuestConnection[] = []
  const startSession: GuestProgram = ({argv}) => {
    const parsed = parseSessionArgv(argv.slice(1))
    if (!parsed.ok) return {code: EXIT.usage, stderr: parsed.reason}
    services.set(parsed.pipe, parsed.service)
    return {code: 0}
  }
  const chrome: GuestServer = (input, argv) => {
    const parsed = parseRelayArgv(argv.slice(1))
    const service = parsed.ok ? services.get(parsed.pipe) : undefined
    if (service === undefined) return {output: new ReadableStream({start: controller => controller.close()}), exited: Promise.resolve(EXIT.unavailable)}
    const connection: GuestConnection = {service, received: [], ended: false}
    connections.push(connection)
    const exited = Promise.withResolvers<number>()
    const count = {bytes: 0}
    const output = input.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          const before = count.bytes
          count.bytes += chunk.length
          connection.received.push(chunk)
          if (model === 'echo') controller.enqueue(chunk)
          else if (before < REQUEST.length && count.bytes >= REQUEST.length) controller.enqueue(REPLY)
        },
        flush: () => {
          connection.ended = true
          exited.resolve(0)
        }
      })
    )
    return {output, exited: exited.promise}
  }
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {[SESSION_TOOL_PATH]: startSession}, servers: {[RELAY_TOOL_PATH]: chrome}})})
  const deps = {randomBytes: counting(), closeTimeoutMs: 1000}
  return {connections, open: (service: RelayService) => openRelay(prlctl, UUID, service, deps)}
}

// Bun ends both directions of a client socket on end(), so the client closes once the reply is in, as cdp-session does when it exits.
// request goes out in pieces of chunkBytes, each in its own write.
async function exchange(port: number, request: Uint8Array, replyBytes = REPLY.length, chunkBytes = request.length): Promise<Uint8Array> {
  const socket = connect({host: '127.0.0.1', port})
  const chunks: Uint8Array[] = []
  const count = {bytes: 0}
  await new Promise<void>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => {
      chunks.push(new Uint8Array(chunk))
      count.bytes += chunk.length
      if (count.bytes >= replyBytes) socket.destroy()
    })
    socket.once('connect', () => {
      for (let offset = 0; offset < request.length; offset += chunkBytes) socket.write(request.subarray(offset, offset + chunkBytes))
    })
    socket.once('close', () => resolve())
    socket.once('error', reject)
  })
  return concat(chunks)
}

const within = <Value>(promise: Promise<Value>, ms: number): Promise<Value | 'timed out'> =>
  Promise.race([promise, Bun.sleep(ms).then(() => 'timed out' as const)])

function connectAndClose(port: number): Promise<void> {
  return new Promise(resolve => {
    const socket = connect({host: '127.0.0.1', port})
    socket.once('connect', () => socket.destroy())
    socket.once('close', () => resolve())
  })
}

const refusesConnections = (port: number): Promise<boolean> =>
  new Promise(resolve => {
    const socket = connect({host: '127.0.0.1', port})
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })

test('cdp-forward carries a CDP request and its reply through the cdp relay service byte-exact', async () => {
  const world = cdpWorld()
  const forward = await listenThroughRelay(() => world.open({kind: 'cdp', port: 9333}))

  const reply = await exchange(forward.port, REQUEST)
  await forward.stop()

  expect(reply).toEqual(REPLY)
  expect(world.connections.map(connection => ({service: connection.service, received: concat(connection.received)}))).toEqual([{service: {kind: 'cdp', port: 9333}, received: REQUEST}])
})

test('each host connection gets its own cdp relay session', async () => {
  const world = cdpWorld()
  const forward = await listenThroughRelay(() => world.open({kind: 'cdp', port: 9333}))

  const replies = await Promise.all([exchange(forward.port, REQUEST), exchange(forward.port, REQUEST)])
  await forward.stop()

  expect(replies).toEqual([REPLY, REPLY])
  expect(world.connections).toHaveLength(2)
})

test('forwardCdp runs the session against the host port, exits with its code, and then refuses connections', async () => {
  const world = cdpWorld()
  const seen: {args: readonly string[]; reply: Uint8Array; port: number} = {args: [], reply: new Uint8Array(), port: 0}
  const warnings: string[] = []

  const code = await forwardCdp(
    {uuid: UUID, guestPort: 9333, session: ['import', '--url', 'example.com']},
    {
      openRelay: service => world.open(service),
      runSession: async args => {
        const port = Number(args[args.indexOf('--port') + 1])
        Object.assign(seen, {args, port, reply: await exchange(port, REQUEST)})
        return EXIT.noInput
      },
      warn: line => void warnings.push(line)
    }
  )

  expect(code).toBe(EXIT.noInput)
  expect(seen.args).toEqual(['import', '--port', `${seen.port}`, '--url', 'example.com'])
  expect(seen.reply).toEqual(REPLY)
  expect(await refusesConnections(seen.port)).toBe(true)
  expect(warnings).toEqual([])
})

test('parseForwardArgv takes a VM uuid, a guest port, and a cdp-session action', () => {
  expect(parseForwardArgv([UUID, '9333', 'probe'])).toEqual({ok: true, request: {uuid: UUID, guestPort: 9333, session: ['probe']}})
})

test('parseForwardArgv refuses a bad port, a flag in place of the uuid, a missing action, and a session --port', () => {
  const refused = [
    [UUID, '0', 'probe'],
    [UUID, '65536', 'probe'],
    [UUID, '9333x', 'probe'],
    ['--help', '9333', 'probe'],
    [UUID, '9333'],
    [UUID, '9333', 'export', '--port', '1']
  ].map(argv => ({argv, ok: parseForwardArgv(argv).ok}))

  expect(refused.filter(row => row.ok)).toEqual([])
})

test('spawnCdpForwardSync runs cdp-forward.ts as a child and returns its usage exit and reason', () => {
  const result = spawnCdpForwardSync(['--help', '9333', 'probe'], new Uint8Array())

  expect(result).toEqual({kind: 'exited', code: EXIT.usage, stderr: expect.stringContaining('"--help" is not a VM uuid')})
})

// A relay whose open waits for release, and which counts its closes. Its readable ends only at close, as a live relay's does.
function slowRelay() {
  const opening = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const closes = {count: 0}
  const open = async (): Promise<Relay> => {
    opening.resolve()
    await release.promise
    const output = new TransformStream<Uint8Array, Uint8Array>()
    return {
      write: async () => undefined,
      readable: output.readable,
      close: async () => {
        closes.count += 1
        await output.writable.close()
      }
    }
  }
  return {open, opening: opening.promise, release: () => release.resolve(), closes: () => closes.count}
}

test('stop settles and closes the relay when a host connection closes while its relay is still opening', async () => {
  const relay = slowRelay()
  const forward = await listenThroughRelay(relay.open, () => undefined)

  await connectAndClose(forward.port)
  await relay.opening
  await Bun.sleep(20)
  relay.release()
  const stopped = await within(forward.stop(), 3000)

  expect(stopped).toBeUndefined()
  expect(relay.closes()).toBe(1)
})

test('stop called during a relay open settles once the open ends, and closes that relay', async () => {
  const relay = slowRelay()
  const forward = await listenThroughRelay(relay.open, () => undefined)
  const client = connect({host: '127.0.0.1', port: forward.port})
  client.on('error', () => undefined)
  await relay.opening

  const stopping = forward.stop()
  await Bun.sleep(20)
  relay.release()
  const stopped = await within(stopping, 3000)

  expect(stopped).toBeUndefined()
  expect(relay.closes()).toBe(1)
})

test('1 MiB written in 1 KiB pieces crosses carryConnection both ways unchanged', async () => {
  const world = cdpWorld('echo')
  const forward = await listenThroughRelay(() => world.open({kind: 'cdp', port: 9333}))
  const payload = Uint8Array.from({length: 1024 * 1024}, (_, index) => (index * 31) % 256)

  const echoed = await exchange(forward.port, payload, payload.length, 1024)
  await forward.stop()

  expect(echoed).toEqual(payload)
  expect(concat(world.connections[0]?.received ?? [])).toEqual(payload)
})

test('carryConnection reads no more host bytes until the relay has taken the last write', async () => {
  const writes: Uint8Array[] = []
  const flushed = Promise.withResolvers<void>()
  const output = new TransformStream<Uint8Array, Uint8Array>()
  const relay: Relay = {
    write: bytes => {
      writes.push(bytes)
      return writes.length === 1 ? flushed.promise : Promise.resolve()
    },
    readable: output.readable,
    close: async () => void (await output.writable.close())
  }
  const forward = await listenThroughRelay(async () => relay, () => undefined)
  const client = connect({host: '127.0.0.1', port: forward.port})
  await new Promise<void>(resolve => client.once('connect', () => resolve()))

  client.write('first')
  while (writes.length === 0) await Bun.sleep(5)
  client.write('second')
  await Bun.sleep(50)
  const beforeFlush = writes.length
  flushed.resolve()
  while (writes.length < 2) await Bun.sleep(5)
  client.destroy()
  await forward.stop()

  expect(beforeFlush).toBe(1)
  expect(new TextDecoder().decode(concat(writes))).toBe('firstsecond')
})

test('forwardCdp returns the session exit code and warns when the cdp relay cannot open', async () => {
  const warnings: string[] = []

  const code = await forwardCdp(
    {uuid: UUID, guestPort: 9333, session: ['probe']},
    {
      openRelay: async () => {
        throw new Error('vm-session did not start')
      },
      runSession: async args => {
        const reply = await exchange(Number(args[args.indexOf('--port') + 1]), REQUEST)
        return reply.length === 0 ? EXIT.unavailable : 0
      },
      warn: line => void warnings.push(line)
    }
  )

  expect(code).toBe(EXIT.unavailable)
  expect(warnings).toEqual([expect.stringContaining('vm-session did not start')])
})

test('forwardCdp stops its listener when the session throws, and passes the error on', async () => {
  const world = cdpWorld()
  const seen = {port: 0}

  const outcome = await forwardCdp(
    {uuid: UUID, guestPort: 9333, session: ['probe']},
    {
      openRelay: service => world.open(service),
      runSession: async args => {
        seen.port = Number(args[args.indexOf('--port') + 1])
        throw new Error('cdp-session could not start')
      },
      warn: () => undefined
    }
  ).then(
    () => 'returned',
    (error: unknown) => (error instanceof Error ? error.message : String(error))
  )

  expect(outcome).toBe('cdp-session could not start')
  expect(await refusesConnections(seen.port)).toBe(true)
})

test('the injectSession timeout covers two relay opens and closes, one CDP call, and a margin', () => {
  expect(INJECT_SESSION_TIMEOUT_MS).toBeGreaterThan(2 * (RELAY_OPEN_BOUND_MS + RELAY_CLOSE_TIMEOUT_MS) + CDP_SESSION_CALL_TIMEOUT_MS)
})

test('the Windows CDP port matches the mac port and the cdp-session default', () => {
  const invocation = parseInvocation(['probe'])

  expect(WIN_CHROME_PORT).toBe(CHROME_PORT)
  expect(typeof invocation === 'string' ? invocation : invocation.port).toBe(WIN_CHROME_PORT)
})
