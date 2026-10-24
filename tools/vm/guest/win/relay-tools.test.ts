import {expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {createServer, type Server, type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parsePipeName, pipePath} from '../../src/platform/win/relay-core'
import {serveBrowser} from './vm-session'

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

async function startBrowserService(setup: {port: number; chrome: (dir: string) => string[]}): Promise<BrowserWorld> {
  const pipe = parsePipeName(PIPE)
  if (pipe === undefined) throw new Error(`${PIPE} is not a pipe name`)
  const dir = mkdtempSync(join(tmpdir(), 'vm-browser-service-'))
  const cdpVersionUrl = `http://127.0.0.1:${setup.port}/json/version`
  const listener = createServer({pauseOnConnect: true, allowHalfOpen: true})
  await new Promise<void>(resolve => listener.listen(join(dir, pipePath(pipe)), resolve))
  const served = new Promise<number>(resolve =>
    listener.once('connection', client => {
      listener.close()
      resolve(serveBrowser(client, {cdpVersionUrl, chrome: setup.chrome(dir), server: [process.execPath, '-e', FAKE_MCP, cdpVersionUrl], chromeDeadlineMs: 10_000, serverLog: undefined}))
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
