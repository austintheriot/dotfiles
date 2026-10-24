import {expect, test} from 'bun:test'
import {connect} from 'node:net'
import {EXIT} from '../../config'
import {forwardCdp, listenThroughRelay, parseForwardArgv, spawnCdpForwardSync} from './cdp-forward'
import {fakePrlctl, fakeVm, memoryGuest, type GuestProgram, type GuestServer} from './fake-prlctl'
import {openRelay, RELAY_TOOL_PATH, SESSION_TOOL_PATH, type RelayService} from './relay'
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

type GuestConnection = {service: RelayService; received: Uint8Array[]}

// Each relay session stands in for one TCP connection to Chrome in the guest. Chrome answers once the whole request is in,
// and keeps the connection open until the host side ends, as Chrome does with a keep-alive request.
function cdpWorld() {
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
    const connection: GuestConnection = {service, received: []}
    connections.push(connection)
    const exited = Promise.withResolvers<number>()
    const output = input.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          const before = concat(connection.received).length
          connection.received.push(chunk)
          if (before < REQUEST.length && before + chunk.length >= REQUEST.length) controller.enqueue(REPLY)
        },
        flush: () => exited.resolve(0)
      })
    )
    return {output, exited: exited.promise}
  }
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {[SESSION_TOOL_PATH]: startSession}, servers: {[RELAY_TOOL_PATH]: chrome}})})
  const deps = {randomBytes: counting(), closeTimeoutMs: 1000}
  return {connections, open: (service: RelayService) => openRelay(prlctl, UUID, service, deps)}
}

// Bun ends both directions of a client socket on end(), so the client closes once the reply is in, as cdp-session does when it exits.
async function exchange(port: number, request: Uint8Array): Promise<Uint8Array> {
  const socket = connect({host: '127.0.0.1', port})
  const chunks: Uint8Array[] = []
  await new Promise<void>((resolve, reject) => {
    socket.on('data', (chunk: Buffer) => {
      chunks.push(new Uint8Array(chunk))
      if (concat(chunks).length >= REPLY.length) socket.destroy()
    })
    socket.once('connect', () => socket.write(request))
    socket.once('close', () => resolve())
    socket.once('error', reject)
  })
  return concat(chunks)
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

  expect(result.code).toBe(EXIT.usage)
  expect(result.stderr).toContain('"--help" is not a VM uuid')
})
