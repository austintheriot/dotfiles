import {connect, createServer, type Socket} from 'node:net'
import {EXIT} from '../../src/config'
import {parseSessionArgv, pipePath, SESSION_ACCEPT_DEADLINE_MS, type RelayService} from '../../src/platform/win/relay-core'

// Bun names pipes through libuv, which creates the first instance with FILE_FLAG_FIRST_PIPE_INSTANCE and the default
// descriptor. A second session for the same name fails to listen, which is what makes the host's start retry safe.
function acceptOneClient(path: string, deadlineMs: number): Promise<Socket | undefined> {
  return new Promise(resolve => {
    const server = createServer({pauseOnConnect: true})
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

// After the client's EOF, the port gets this long to flush its last bytes and close, so a half-open port cannot keep the session alive.
const CLIENT_EOF_GRACE_MS = 2000

function carryToPort(client: Socket, port: number): Promise<number> {
  return new Promise(resolve => {
    const upstream = connect({host: '127.0.0.1', port})
    const finish = (code: number) => {
      client.destroy()
      upstream.destroy()
      resolve(code)
    }
    upstream.once('connect', () => {
      client.pipe(upstream)
      upstream.pipe(client)
      client.resume()
    })
    client.once('end', () => setTimeout(() => finish(0), CLIENT_EOF_GRACE_MS))
    upstream.once('close', hadError => finish(hadError ? EXIT.unavailable : 0))
    upstream.once('error', error => process.stderr.write(`vm-session: 127.0.0.1:${port}: ${error.message}\n`))
    client.once('error', () => finish(EXIT.unavailable))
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
