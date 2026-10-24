import {connect, type Socket} from 'node:net'
import {EXIT} from '../../src/config'
import {encodeFrames, END_FRAME, parseRelayArgv, pipePath, RELAY_CONNECT_DEADLINE_MS} from '../../src/platform/win/relay-core'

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

function sendHostBytes(socket: Socket): void {
  process.stdin.on('data', (chunk: Buffer) => {
    const flowing = encodeFrames(new Uint8Array(chunk)).map(frame => socket.write(frame)).every(Boolean)
    if (flowing) return
    process.stdin.pause()
    socket.once('drain', () => process.stdin.resume())
  })
  process.stdin.once('end', () => socket.write(END_FRAME))
}

// stdout carries only the session's bytes: the host reads it as the relay stream, so every message goes to stderr.
// Every exit path ends stdout first, so the bytes already read from the pipe reach the host.
function carry(socket: Socket): Promise<number> {
  return new Promise(resolve => {
    const state = {finished: false}
    const finish = (code: number) => {
      if (state.finished) return
      state.finished = true
      process.stdout.end(() => resolve(code))
    }
    sendHostBytes(socket)
    socket.pipe(process.stdout, {end: false})
    socket.once('end', () => finish(0))
    socket.once('close', hadError => finish(hadError ? EXIT.unavailable : 0))
    socket.once('error', error => {
      process.stderr.write(`vm-relay: ${error.message}\n`)
      finish(EXIT.unavailable)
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
