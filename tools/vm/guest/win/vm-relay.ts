import {connect, type Socket} from 'node:net'
import {EXIT} from '../../src/config'
import {parseRelayArgv, pipePath, RELAY_CONNECT_DEADLINE_MS} from '../../src/platform/win/relay-core'

const RETRY_MS = 200

// The session starts windowless in parallel with this relay, so the pipe can appear a moment after the relay runs.
function connectWithin(path: string, deadline: number): Promise<Socket | undefined> {
  return new Promise(resolve => {
    const socket = connect(path)
    socket.once('connect', () => resolve(socket))
    socket.once('error', error => {
      socket.destroy()
      if (performance.now() >= deadline) {
        process.stderr.write(`vm-relay: cannot connect to ${path}: ${error.message}\n`)
        resolve(undefined)
        return
      }
      setTimeout(() => void connectWithin(path, deadline).then(resolve), RETRY_MS)
    })
  })
}

// stdout carries only the session's bytes: the host reads it as the relay stream, so every message goes to stderr.
function carry(socket: Socket): Promise<number> {
  return new Promise(resolve => {
    process.stdin.pipe(socket)
    socket.pipe(process.stdout, {end: false})
    socket.once('end', () => process.stdout.end(() => resolve(0)))
    socket.once('error', error => {
      process.stderr.write(`vm-relay: ${error.message}\n`)
      resolve(EXIT.unavailable)
    })
  })
}

async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseRelayArgv(argv)
  if (!parsed.ok) {
    process.stderr.write(`${parsed.reason}\n`)
    return EXIT.usage
  }
  const socket = await connectWithin(pipePath(parsed.pipe), performance.now() + RELAY_CONNECT_DEADLINE_MS)
  return socket === undefined ? EXIT.unavailable : carry(socket)
}

process.exit(await main(process.argv.slice(2)))
