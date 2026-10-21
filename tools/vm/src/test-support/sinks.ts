import {Writable} from 'node:stream'

export function collectingSink(delayMs = 0) {
  const chunks: Buffer[] = []
  const sink = new Writable({
    highWaterMark: 16 * 1024,
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk)
      if (delayMs === 0) done()
      else setTimeout(done, delayMs)
    }
  })
  return {sink, text: () => Buffer.concat(chunks).toString(), bytes: () => chunks.reduce((total, chunk) => total + chunk.length, 0)}
}

export function brokenPipeSink() {
  return new Writable({
    write(_chunk, _encoding, done) {
      done(Object.assign(new Error('EPIPE: broken pipe, write'), {code: 'EPIPE'}))
    }
  })
}
