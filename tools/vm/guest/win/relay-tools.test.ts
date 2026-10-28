import {expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer, type Server, type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../src/config'
import {actedLine, DRAG_HOLD_MS, DRAG_STEP_MS, eventsLine, failedLine, helloLine, parseHello, parseReply, sendInputEvents, type SendInputEvent} from '../../src/platform/win/input-core'
import {parsePipeName, pipePath} from '../../src/platform/win/relay-core'
import {serveInput, type InputSystem} from './input-service'
import type {TimelineEvent} from '../../video/core'
import type {McpLog} from './mcp-tap'
import {NO_RECORDER, serveBrowser} from './vm-session'

// The tools name the pipe \\.\pipe\<name>. On macOS that path is a relative Unix socket file name, so each test runs both
// tools in its own temp directory, and the socket stands in for the Windows named pipe. Windows itself is Task 20's contract suite.
const SESSION_TOOL = join(import.meta.dir, 'vm-session.ts')
const RELAY_TOOL = join(import.meta.dir, 'vm-relay.ts')
const PIPE = `vm-${'5a'.repeat(16)}`
const MIB = 1024 * 1024
const TOOL_TIMEOUT_MS = 20_000

const patterned = (size: number, step: number) => Uint8Array.from({length: size}, (_, index) => (index * step) % 256)

type PortBehavior = (socket: Socket, received: Uint8Array[]) => void

// The port stands in for Chrome on 127.0.0.1:<port>.
async function listenOnPort(behavior: PortBehavior): Promise<{server: Server; port: number; received: Uint8Array[]}> {
  const received: Uint8Array[] = []
  const server = createServer(socket => {
    socket.on('data', (chunk: Buffer) => received.push(new Uint8Array(chunk)))
    behavior(socket, received)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || address === null) throw new Error('the port server has no address')
  return {server, port: address.port, received}
}

const concat = (chunks: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(chunks))

async function startTools(behavior: PortBehavior) {
  const dir = mkdtempSync(join(tmpdir(), 'vm-relay-tools-'))
  const port = await listenOnPort(behavior)
  const session = Bun.spawn([process.execPath, SESSION_TOOL, PIPE, 'cdp', `${port.port}`], {cwd: dir, stdout: 'ignore', stderr: 'pipe'})
  const relay = Bun.spawn([process.execPath, RELAY_TOOL, PIPE], {cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
  const hostReads = new Response(relay.stdout).arrayBuffer().then(buffer => new Uint8Array(buffer))
  const finished = (async () => {
    const timer = setTimeout(() => {
      session.kill()
      relay.kill()
    }, TOOL_TIMEOUT_MS)
    const [sessionCode, relayCode, hostRead, sessionErr, relayErr] = await Promise.all([
      session.exited,
      relay.exited,
      hostReads,
      new Response(session.stderr).text(),
      new Response(relay.stderr).text()
    ])
    clearTimeout(timer)
    port.server.close()
    rmSync(dir, {recursive: true, force: true})
    return {sessionCode, relayCode, hostRead, stderr: `${sessionErr}${relayErr}`, portReceived: concat(port.received)}
  })()
  return {relay, finished}
}

test('the port answers 1 MB and closes first, and the host reads all of it', async () => {
  const reply = patterned(MIB, 7)
  const tools = await startTools(socket => socket.end(reply))

  const result = await tools.finished

  expect(result.hostRead.length).toBe(reply.length)
  expect(result.hostRead).toEqual(reply)
  expect([result.sessionCode, result.relayCode, result.stderr]).toEqual([0, 0, ''])
}, 30_000)

test('host EOF ends both tools with exit 0', async () => {
  const tools = await startTools(socket => socket.on('end', () => socket.end()))

  tools.relay.stdin.end()
  const result = await tools.finished

  expect([result.sessionCode, result.relayCode, result.stderr]).toEqual([0, 0, ''])
  expect(result.hostRead.length).toBe(0)
}, 30_000)

test('1 MB goes each way unchanged', async () => {
  const toPort = patterned(MIB, 13)
  const toHost = patterned(MIB, 251)
  const tools = await startTools(socket => {
    socket.write(toHost)
    socket.on('end', () => socket.end())
  })

  tools.relay.stdin.write(toPort)
  await tools.relay.stdin.flush()
  tools.relay.stdin.end()
  const result = await tools.finished

  expect(result.portReceived).toEqual(toPort)
  expect(result.hostRead).toEqual(toHost)
  expect([result.sessionCode, result.relayCode, result.stderr]).toEqual([0, 0, ''])
}, 30_000)

// The browser service runs in-process here, so the test can hand it a fake Chrome and a fake MCP server in place of the Windows paths.
type BrowserWorld = {port: number; dir: string; relay: ReturnType<typeof Bun.spawn<'pipe', 'pipe', 'pipe'>>; served: Promise<number>; hostRead: Promise<string>}

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  await new Promise<void>(resolve => probe.close(() => resolve()))
  if (typeof address !== 'object' || address === null) throw new Error('the probe server has no address')
  return address.port
}

const CHROME_PID_FILE = 'chrome.pid'

// Each fake Chrome writes its pid into the world's folder, so hostSession can stop it and the test can see that it started.
const fakeChrome = (port: number) => (dir: string) => [
  process.execPath,
  '-e',
  `require('node:fs').writeFileSync(${JSON.stringify(join(dir, CHROME_PID_FILE))}, String(process.pid)); Bun.serve({hostname: '127.0.0.1', port: ${port}, fetch: () => Response.json({Browser: 'fake'})})`
]
const recordingChrome = (dir: string) => [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(join(dir, CHROME_PID_FILE))}, String(process.pid))`]

function stopFakeChrome(dir: string): boolean {
  const pidFile = join(dir, CHROME_PID_FILE)
  if (!existsSync(pidFile)) return false
  try {
    process.kill(Number(readFileSync(pidFile, 'utf8')))
  } catch {
    // The recording Chrome has already exited.
  }
  return true
}

// The fake server reports whether CDP answered when it started, then answers each line in upper case, and exits 7 at stdin EOF.
const FAKE_MCP = `const answered = await fetch(process.argv.at(-1) ?? '').then(response => response.ok, () => false)
process.stdout.write(JSON.stringify({cdp: answered}) + '\\n')
for await (const chunk of process.stdin) process.stdout.write(String(chunk).toUpperCase())
process.exit(7)`

type BrowserSetup = {port: number; chrome: (dir: string) => string[]; server?: (cdpVersionUrl: string) => string[]; recorder?: McpLog}

async function startBrowserService(setup: BrowserSetup): Promise<BrowserWorld> {
  const pipe = parsePipeName(PIPE)
  if (pipe === undefined) throw new Error(`${PIPE} is not a pipe name`)
  const dir = mkdtempSync(join(tmpdir(), 'vm-browser-service-'))
  const cdpVersionUrl = `http://127.0.0.1:${setup.port}/json/version`
  const listener = createServer({pauseOnConnect: true, allowHalfOpen: true})
  await new Promise<void>(resolve => listener.listen(join(dir, pipePath(pipe)), resolve))
  const served = new Promise<number>(resolve =>
    listener.once('connection', client => {
      listener.close()
      resolve(
        serveBrowser(
          client,
          {cdpVersionUrl, chrome: setup.chrome(dir), server: setup.server?.(cdpVersionUrl) ?? [process.execPath, '-e', FAKE_MCP, cdpVersionUrl], chromeDeadlineMs: 10_000, serverLog: undefined, serverCwd: undefined},
          setup.recorder ?? NO_RECORDER
        )
      )
    })
  )
  const relay = Bun.spawn([process.execPath, RELAY_TOOL, PIPE], {cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
  return {port: setup.port, dir, relay, served, hostRead: new Response(relay.stdout).text()}
}

async function hostSession(world: BrowserWorld, lines: string): Promise<{served: number; relayCode: number; hostRead: string; chromeStarted: boolean}> {
  world.relay.stdin.write(lines)
  await world.relay.stdin.flush()
  world.relay.stdin.end()
  const [served, relayCode, hostRead] = await Promise.all([world.served, world.relay.exited, world.hostRead])
  const chromeStarted = stopFakeChrome(world.dir)
  rmSync(world.dir, {recursive: true, force: true})
  return {served, relayCode, hostRead, chromeStarted}
}

test('the browser service starts Chrome when CDP does not answer, carries the server stdio, and host EOF ends the server', async () => {
  const port = await freePort()
  const world = await startBrowserService({port, chrome: fakeChrome(port)})

  const result = await hostSession(world, 'tools/list\n')

  expect(result.hostRead).toBe(`${JSON.stringify({cdp: true})}\nTOOLS/LIST\n`)
  expect([result.served, result.relayCode, result.chromeStarted]).toEqual([7, 0, true])
}, 30_000)

test('the browser service leaves a Chrome that already answers alone', async () => {
  const port = await freePort()
  const running = Bun.serve({hostname: '127.0.0.1', port, fetch: () => Response.json({Browser: 'running'})})
  const world = await startBrowserService({port, chrome: recordingChrome})

  const result = await hostSession(world, 'ping\n')
  running.stop(true)

  expect(result.hostRead).toBe(`${JSON.stringify({cdp: true})}\nPING\n`)
  expect(result.chromeStarted).toBe(false)
}, 30_000)

// The fake Playwright MCP server answers each JSON-RPC line: a probe gets a measured button, and any other tool gets "done".
const FAKE_PLAYWRIGHT = `const probe = {x: 10, y: 20, width: 30, height: 40, screenX: 0, screenY: 0, outerWidth: 800, outerHeight: 600, innerWidth: 800, innerHeight: 560, fieldType: 'button', autocomplete: '', name: 'Save', inFrame: false, visible: true}
for await (const line of console) {
  if (line.trim() === '') continue
  const message = JSON.parse(line)
  const tool = message.params?.name
  const text = tool === 'browser_evaluate' ? '### Result\\n' + JSON.stringify(probe) + '\\n' : 'done ' + tool
  process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: message.id, result: {content: [{type: 'text', text}]}}) + '\\n')
}
process.exit(0)`

test('the browser service marks a click on the recording timeline, and the probe never reaches the host', async () => {
  const port = await freePort()
  const running = Bun.serve({hostname: '127.0.0.1', port, fetch: () => Response.json({Browser: 'running'})})
  const marks: TimelineEvent[] = []
  const recorder: McpLog = {recording: () => true, now: () => 1761200000 + marks.length, mark: async event => void marks.push(event)}
  const world = await startBrowserService({port, chrome: recordingChrome, server: () => [process.execPath, '-e', FAKE_PLAYWRIGHT], recorder})
  const click = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'browser_click', arguments: {target: 'button'}}})

  const result = await hostSession(world, `${click}\n`)
  running.stop(true)

  expect(result.hostRead).toBe(`${JSON.stringify({jsonrpc: '2.0', id: 1, result: {content: [{type: 'text', text: 'done browser_click'}]}})}\n`)
  expect(result.served).toBe(0)
  expect(marks).toEqual([expect.objectContaining({kind: 'click', text: 'Save', synthetic: true, at: 1761200000})])
}, 30_000)

// The input service runs in-process, so the test hands it a fake user32 in place of SendInput and GetSystemMetrics.
type InputWorld = {relay: ReturnType<typeof Bun.spawn<'pipe', 'pipe', 'pipe'>>; served: Promise<number>; hostRead: Promise<string>; sent: SendInputEvent[]; timeline: string[]; dir: string}
type FakeUser32 = {inserted?: (events: readonly SendInputEvent[], call: number) => number; fails?: string}

const INPUT_SCREEN = {width: 2560, height: 1600}
const ACTED_AT = 1761200000.5

async function startInputService(user32: FakeUser32 = {}): Promise<InputWorld> {
  const pipe = parsePipeName(PIPE)
  if (pipe === undefined) throw new Error(`${PIPE} is not a pipe name`)
  const dir = mkdtempSync(join(tmpdir(), 'vm-input-service-'))
  const sent: SendInputEvent[] = []
  const timeline: string[] = []
  const calls = {count: 0}
  const system = (): InputSystem => {
    if (user32.fails !== undefined) throw new Error(user32.fails)
    return {
      screen: () => INPUT_SCREEN,
      send: events => {
        sent.push(...events)
        timeline.push(`send ${events.length}`)
        calls.count += 1
        return user32.inserted?.(events, calls.count) ?? events.length
      },
      sleep: ms => timeline.push(`sleep ${ms}`),
      now: () => ACTED_AT
    }
  }
  const listener = createServer({pauseOnConnect: true, allowHalfOpen: true})
  await new Promise<void>(resolve => listener.listen(join(dir, pipePath(pipe)), resolve))
  const served = new Promise<number>(resolve =>
    listener.once('connection', client => {
      listener.close()
      resolve(serveInput(client, system))
    })
  )
  const relay = Bun.spawn([process.execPath, RELAY_TOOL, PIPE], {cwd: dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe'})
  return {relay, served, hostRead: new Response(relay.stdout).text(), sent, timeline, dir}
}

async function inputSession(world: InputWorld, hostBytes: string): Promise<{served: number; relayCode: number; hostRead: string}> {
  world.relay.stdin.write(hostBytes)
  await world.relay.stdin.flush()
  world.relay.stdin.end()
  const [served, relayCode, hostRead] = await Promise.all([world.served, world.relay.exited, world.hostRead])
  rmSync(world.dir, {recursive: true, force: true})
  return {served, relayCode, hostRead}
}

const CLICK_EVENTS = sendInputEvents({kind: 'click', point: {x: 1280, y: 800}, button: 'left', double: false, modifiers: []}, INPUT_SCREEN) ?? []

test('the input service says hello with its screen, sends the host events, and replies with the time it acted', async () => {
  const world = await startInputService()

  const result = await inputSession(world, eventsLine(CLICK_EVENTS))

  expect(result.hostRead).toBe(`${helloLine(INPUT_SCREEN)}${actedLine(ACTED_AT)}`)
  expect(world.sent).toEqual(CLICK_EVENTS)
  expect([result.served, result.relayCode]).toEqual([0, 0])
}, 30_000)

test('the input service refuses a malformed events line and sends no input', async () => {
  const world = await startInputService()

  const result = await inputSession(world, '{"events":[{"kind":"wheel"}]}\n')

  const reply = parseReply(result.hostRead.split('\n')[1] ?? '')
  expect(reply).toEqual({ok: false, reason: expect.stringContaining('malformed input events')})
  expect(world.sent).toEqual([])
  expect(result.served).toBe(EXIT.dataErr)
}, 30_000)

test('the input service reports SendInput inserting fewer events than it was given', async () => {
  const world = await startInputService({inserted: () => 0})

  const result = await inputSession(world, eventsLine(CLICK_EVENTS))

  expect(result.hostRead).toBe(`${helloLine(INPUT_SCREEN)}${failedLine(`SendInput inserted 0 of ${CLICK_EVENTS.length} events, so the guest released 0 held keys and buttons`)}`)
  expect(result.served).toBe(EXIT.unavailable)
}, 30_000)

test('host EOF before any events ends the input service with no input', async () => {
  const world = await startInputService()

  const result = await inputSession(world, '')

  expect(result.hostRead).toBe(helloLine(INPUT_SCREEN))
  expect(world.sent).toEqual([])
  expect([result.served, result.relayCode]).toEqual([0, 0])
}, 30_000)

test('an input service that cannot load user32 sends the reason in place of the hello', async () => {
  const world = await startInputService({fails: 'cannot load user32.dll'})

  const result = await inputSession(world, eventsLine(CLICK_EVENTS))

  expect(parseHello(result.hostRead.split('\n')[0] ?? '')).toEqual({ok: false, reason: 'the guest cannot start input: cannot load user32.dll'})
  expect(result.served).toBe(EXIT.unavailable)
}, 30_000)

test('a partial SendInput releases the modifier the inserted events left down, then reports the short count', async () => {
  const world = await startInputService({inserted: (events, call) => (call === 1 ? 4 : events.length)})
  const ctrlClick = sendInputEvents({kind: 'click', point: {x: 1280, y: 800}, button: 'left', double: false, modifiers: ['Control']}, INPUT_SCREEN) ?? []

  const result = await inputSession(world, eventsLine(ctrlClick))

  expect(world.sent).toEqual([...ctrlClick, {kind: 'key', virtualKey: 0x11, up: true}])
  expect(result.hostRead).toBe(`${helloLine(INPUT_SCREEN)}${failedLine(`SendInput inserted 4 of ${ctrlClick.length} events, so the guest released 1 held keys and buttons`)}`)
  expect(result.served).toBe(EXIT.unavailable)
}, 30_000)

const DRAG_EVENTS = sendInputEvents({kind: 'drag', from: {x: 100, y: 10}, to: {x: 300, y: 10}, steps: 2}, INPUT_SCREEN) ?? []
const inputsOf = (events: readonly SendInputEvent[]) => events.filter(event => event.kind !== 'pause')

test('the input service sends a drag in timed segments, so the OS sees a held button move', async () => {
  const world = await startInputService()

  const result = await inputSession(world, eventsLine(DRAG_EVENTS))

  expect(world.timeline).toEqual(['send 2', `sleep ${DRAG_HOLD_MS}`, 'send 1', `sleep ${DRAG_STEP_MS}`, 'send 1', `sleep ${DRAG_STEP_MS}`, 'send 1'])
  expect(world.sent).toEqual(inputsOf(DRAG_EVENTS))
  expect(result.hostRead).toBe(`${helloLine(INPUT_SCREEN)}${actedLine(ACTED_AT)}`)
  expect(result.served).toBe(0)
}, 30_000)

test('a short segment stops the drag, releases the held button, and counts only input events', async () => {
  const world = await startInputService({inserted: (events, call) => (call === 2 ? 0 : events.length)})

  const result = await inputSession(world, eventsLine(DRAG_EVENTS))

  expect(world.timeline).toEqual(['send 2', `sleep ${DRAG_HOLD_MS}`, 'send 1', 'send 1'])
  expect(world.sent.at(-1)).toEqual(expect.objectContaining({kind: 'mouse', flags: ['left-up', 'absolute']}))
  expect(result.hostRead).toBe(`${helloLine(INPUT_SCREEN)}${failedLine(`SendInput inserted 2 of ${inputsOf(DRAG_EVENTS).length} events, so the guest released 1 held keys and buttons`)}`)
  expect(result.served).toBe(EXIT.unavailable)
}, 30_000)
