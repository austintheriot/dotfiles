import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {closeSync, openSync} from 'node:fs'
import {connect, createServer, type Socket} from 'node:net'
import {Transform, type Writable} from 'node:stream'
import {EXIT} from '../../src/config'
import {BROWSER_LOG_PATH, BROWSER_SERVER_CWD, CDP_VERSION_URL, CHROME_ARGS, CHROME_EXE, mcpServerArgv} from '../../src/platform/win/chrome-policy'
import {BROWSER_SERVER_EXIT_GRACE_MS, decodeFrames, parseSessionArgv, pipePath, SESSION_ACCEPT_DEADLINE_MS, type RelayService} from '../../src/platform/win/relay-core'
import {serveInput, windowsInputSystem} from './input-service'
import {createMcpTap, type McpLog, type McpTap} from './mcp-tap'
import {recorderLog} from './recorder-service'
import {windowsPlan} from './vm-recorder'

// The pipe has the default descriptor, as the brief requires: the SYSTEM relay in session 0 can connect to it.
function acceptOneClient(path: string, deadlineMs: number): Promise<Socket | undefined> {
  return new Promise(resolve => {
    // allowHalfOpen: the session, not the socket, decides when to end the pipe toward the relay.
    const server = createServer({pauseOnConnect: true, allowHalfOpen: true})
    const timer = setTimeout(() => {
      server.close()
      resolve(undefined)
    }, deadlineMs)
    server.once('connection', socket => {
      clearTimeout(timer)
      server.close()
      resolve(socket)
    })
    server.once('error', error => {
      clearTimeout(timer)
      process.stderr.write(`vm-session: cannot listen on ${path}: ${error.message}\n`)
      resolve(undefined)
    })
    server.listen(path)
  })
}

// After the host's end frame, the port gets this long to send its last bytes and close. Then the session stops reading the port
// and ends the pipe, so a half-open port cannot keep the session alive.
const CLIENT_EOF_GRACE_MS = 2000

// Writes each host frame's bytes to sink and calls hostDone once, at the end frame. Bytes after the end frame are dropped.
function forwardHostFrames(client: Socket, sink: Writable, hostDone: () => void, fail: (reason: string) => void): void {
  const state: {pending: Uint8Array<ArrayBufferLike>; ended: boolean} = {pending: new Uint8Array(), ended: false}
  client.on('data', (chunk: Uint8Array) => {
    if (state.ended) return
    const step = decodeFrames(state.pending, chunk)
    if (!step.ok) return fail(step.reason)
    state.pending = step.pending
    const flowing = step.payloads.map(payload => sink.write(payload)).every(Boolean)
    if (step.ended) {
      state.ended = true
      return hostDone()
    }
    if (!flowing) {
      client.pause()
      sink.once('drain', () => client.resume())
    }
  })
}

// The session ends the pipe and never destroys it on a clean close: a destroy drops the bytes still queued for the relay.
// It exits once the pipe is closed, which happens when the relay has read everything and exited.
function carryToPort(client: Socket, port: number): Promise<number> {
  return new Promise(resolve => {
    const upstream = connect({host: '127.0.0.1', port})
    const state = {hostEnded: false}
    const fail = (reason: string) => {
      process.stderr.write(`vm-session: ${reason}\n`)
      client.destroy()
      upstream.destroy()
      resolve(EXIT.unavailable)
    }
    const endUpstream = () => {
      if (state.hostEnded) return
      state.hostEnded = true
      upstream.end()
      setTimeout(() => {
        upstream.destroy()
        client.end()
      }, CLIENT_EOF_GRACE_MS)
    }
    upstream.once('connect', () => {
      upstream.pipe(client)
      forwardHostFrames(client, upstream, endUpstream, fail)
      client.resume()
    })
    // A closed destination unpipes from upstream. The client keeps reading so it sees the relay's EOF and closes.
    upstream.once('close', hadError => (hadError ? fail(`the port 127.0.0.1:${port} failed`) : client.resume()))
    upstream.once('error', error => process.stderr.write(`vm-session: 127.0.0.1:${port}: ${error.message}\n`))
    client.once('end', endUpstream)
    client.once('error', error => fail(`the pipe failed: ${error.message}`))
    client.once('close', () => {
      upstream.destroy()
      resolve(0)
    })
  })
}

// chrome and server are full argv lists, program first. serverLog receives the server's stderr, when the session can open it.
export type BrowserPlan = {cdpVersionUrl: string; chrome: readonly string[]; server: readonly string[]; chromeDeadlineMs: number; serverLog: string | undefined; serverCwd: string | undefined}

// The spike measured CDP up 220 ms after the Chrome start. The bound only ends the wait for a Chrome that never opens the port.
const CHROME_START_DEADLINE_MS = 15_000
const CDP_POLL_MS = 100
const CDP_PROBE_TIMEOUT_MS = 1000

export const BROWSER_PLAN: BrowserPlan = {
  cdpVersionUrl: CDP_VERSION_URL,
  chrome: [CHROME_EXE, ...CHROME_ARGS],
  server: mcpServerArgv(),
  chromeDeadlineMs: CHROME_START_DEADLINE_MS,
  serverLog: BROWSER_LOG_PATH,
  serverCwd: BROWSER_SERVER_CWD
}

const cdpAnswers = (url: string): Promise<boolean> => fetch(url, {signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS)}).then(response => response.ok, () => false)

// Chrome outlives this session: the next vm browser and the cdp service attach to the same Chrome.
function startChrome([program = '', ...args]: readonly string[]): void {
  const chrome = spawn(program, args, {detached: true, stdio: 'ignore'})
  chrome.once('error', error => process.stderr.write(`vm-session: cannot start ${program}: ${error.message}\n`))
  chrome.unref()
}

// A second chrome.exe on the same profile opens one more window in the running Chrome, so the session starts Chrome only when CDP is silent.
// When Chrome never answers, the server still starts: each tool call then reports the CDP failure to the MCP client.
async function ensureChrome(plan: BrowserPlan): Promise<void> {
  if (await cdpAnswers(plan.cdpVersionUrl)) return
  startChrome(plan.chrome)
  const deadline = performance.now() + plan.chromeDeadlineMs
  while (performance.now() < deadline) {
    await Bun.sleep(CDP_POLL_MS)
    if (await cdpAnswers(plan.cdpVersionUrl)) return
  }
  process.stderr.write(`vm-session: nothing answered ${plan.cdpVersionUrl} within ${plan.chromeDeadlineMs} ms after the Chrome start\n`)
}

function openServerLog(path: string | undefined): number | 'ignore' {
  if (path === undefined) return 'ignore'
  try {
    return openSync(path, 'a')
  } catch (error) {
    process.stderr.write(`vm-session: cannot open ${path}, so the server's stderr is dropped: ${error instanceof Error ? error.message : String(error)}\n`)
    return 'ignore'
  }
}

// Without a recorder state folder no step can be recording, so the tap only passes lines through.
export const NO_RECORDER: McpLog = {recording: () => false, now: () => 0, mark: async () => 'no recorder state folder in this session'}

const browserLog = (localAppData: string | undefined): McpLog => (localAppData === undefined ? NO_RECORDER : recorderLog(windowsPlan(localAppData)))

// Hands each whole line to handle and writes the lines handle passes on. A last line with no newline is passed on at the end.
// The transform waits for handle, so the next line waits behind a call the tap is still measuring.
function byLine(handle: (line: string, pass: (line: string) => void) => Promise<void> | void): Transform {
  const decoder = new TextDecoder()
  const state = {partial: ''}
  const transform: Transform = new Transform({
    transform(chunk: Uint8Array, _encoding, done) {
      const lines = `${state.partial}${decoder.decode(chunk, {stream: true})}`.split('\n')
      state.partial = lines.pop() ?? ''
      const pass = (line: string) => void transform.push(`${line}\n`)
      lines
        .reduce<Promise<void>>((previous, line) => previous.then(() => handle(line, pass)), Promise.resolve())
        .then(() => done(), (error: unknown) => done(error instanceof Error ? error : new Error(String(error))))
    },
    flush(done) {
      const rest = `${state.partial}${decoder.decode()}`
      if (rest !== '') transform.push(rest)
      done()
    }
  })
  return transform
}

function tapStreams(log: McpLog): {tap: McpTap; toServer: Transform; toClient: Transform} {
  const sink: {toServer: Transform | undefined} = {toServer: undefined}
  const tap = createMcpTap({
    log,
    toServer: line => void sink.toServer?.push(`${line}\n`),
    sleep: ms => Bun.sleep(ms),
    warn: line => void process.stderr.write(`${line}\n`),
    probeNonce: randomUUID()
  })
  const toServer = byLine(line => tap.fromClient(line))
  sink.toServer = toServer
  const toClient = byLine((line, pass) => {
    const forwarded = tap.fromServer(line)
    if (forwarded !== undefined) pass(forwarded)
  })
  return {tap, toServer, toClient}
}

// The server's stdout ends the pipe toward the relay when the server exits. The session exits with the server's exit code.
// The tap between the client and the server marks browser input on the recording timeline, as video/proxy.ts does on mac.
function carryToServer(client: Socket, plan: BrowserPlan, recorder: McpLog): Promise<number> {
  return new Promise(resolve => {
    const [program = '', ...args] = plan.server
    const log = openServerLog(plan.serverLog)
    const server = spawn(program, args, {stdio: ['pipe', 'pipe', log], windowsHide: true, ...(plan.serverCwd === undefined ? {} : {cwd: plan.serverCwd})})
    if (typeof log === 'number') closeSync(log)
    const exited = new Promise<number>(settle => server.once('close', code => settle(code ?? EXIT.unavailable)))
    const fail = (reason: string) => {
      process.stderr.write(`vm-session: ${reason}\n`)
      client.destroy()
      server.kill()
    }
    const {stdin, stdout} = server
    if (stdin === null || stdout === null) {
      fail(`${program} started with no stdio pipes`)
      return resolve(EXIT.software)
    }
    const {tap, toServer, toClient} = tapStreams(recorder)
    const endServer = () => {
      toServer.end()
      setTimeout(() => server.kill(), BROWSER_SERVER_EXIT_GRACE_MS).unref()
    }
    // A server that never started may never emit close, so the start failure settles the session itself.
    server.once('error', error => {
      fail(`cannot start ${program}: ${error.message}`)
      resolve(EXIT.unavailable)
    })
    stdin.on('error', error => process.stderr.write(`vm-session: the server's stdin failed: ${error.message}\n`))
    toServer.pipe(stdin)
    stdout.pipe(toClient).pipe(client)
    forwardHostFrames(client, toServer, endServer, fail)
    client.once('end', endServer)
    client.once('error', error => fail(`the pipe failed: ${error.message}`))
    client.once('close', () => {
      server.kill()
      void Promise.all([exited, tap.drained()]).then(([code]) => resolve(code))
    })
    client.resume()
  })
}

export async function serveBrowser(client: Socket, plan: BrowserPlan, recorder: McpLog): Promise<number> {
  await ensureChrome(plan)
  return carryToServer(client, plan, recorder)
}

function serve(client: Socket, service: RelayService): Promise<number> {
  switch (service.kind) {
    case 'cdp':
      return carryToPort(client, service.port)
    case 'browser':
      return serveBrowser(client, BROWSER_PLAN, browserLog(process.env['LOCALAPPDATA']))
    case 'input':
      return serveInput(client, windowsInputSystem)
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseSessionArgv(argv)
  if (!parsed.ok) {
    process.stderr.write(`${parsed.reason}\n`)
    return EXIT.usage
  }
  const client = await acceptOneClient(pipePath(parsed.pipe), SESSION_ACCEPT_DEADLINE_MS)
  return client === undefined ? EXIT.unavailable : serve(client, parsed.service)
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
