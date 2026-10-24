import {connect, createServer, type Socket} from 'node:net'
import {EXIT} from '../../src/config'
import {decodeFrames, parseSessionArgv, pipePath, SESSION_ACCEPT_DEADLINE_MS, type RelayService} from '../../src/platform/win/relay-core'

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

// The session ends the pipe and never destroys it on a clean close: a destroy drops the bytes still queued for the relay.
// It exits once the pipe is closed, which happens when the relay has read everything and exited.
function carryToPort(client: Socket, port: number): Promise<number> {
  return new Promise(resolve => {
    const upstream = connect({host: '127.0.0.1', port})
    const state: {pending: Uint8Array<ArrayBufferLike>; hostEnded: boolean} = {pending: new Uint8Array(), hostEnded: false}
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
    const fromHost = (chunk: Uint8Array) => {
      if (state.hostEnded) return
      const step = decodeFrames(state.pending, chunk)
      if (!step.ok) return fail(step.reason)
      state.pending = step.pending
      const flowing = step.payloads.map(payload => upstream.write(payload)).every(Boolean)
      if (step.ended) return endUpstream()
      if (!flowing) {
        client.pause()
        upstream.once('drain', () => client.resume())
      }
    }
    upstream.once('connect', () => {
      upstream.pipe(client)
      client.on('data', fromHost)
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

// Task 13 fills browser and Task 14 fills input. Until then the session refuses the client and writes nothing to it,
// so a caller reads an empty stream instead of bytes it cannot parse.
async function refuse(client: Socket, kind: string): Promise<number> {
  process.stderr.write(`vm-session: the ${kind} service is not built yet\n`)
  client.destroy()
  return EXIT.unavailable
}

function serve(client: Socket, service: RelayService): Promise<number> {
  switch (service.kind) {
    case 'cdp':
      return carryToPort(client, service.port)
    case 'browser':
    case 'input':
      return refuse(client, service.kind)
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

process.exit(await main(process.argv.slice(2)))
