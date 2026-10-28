import {describe, expect, test} from 'bun:test'
import {createTailer, createTerminalTailer} from './tail'

type Tailer = {feed(chunk: Uint8Array): Uint8Array; end(): Uint8Array}

const seededRandom = (seed: number) => {
  let state = seed >>> 0
  return (limit: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
}

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const runChunked = (makeTailer: () => Tailer, bytes: Uint8Array, nextSize: () => number): Uint8Array => {
  const tailer = makeTailer()
  const parts: Uint8Array[] = []
  let offset = 0
  while (offset < bytes.length) {
    const size = nextSize()
    parts.push(tailer.feed(bytes.subarray(offset, offset + size)))
    offset += size
  }
  parts.push(tailer.end())
  return concat(parts)
}

const SAMPLES = ['a', 'é', '€', '\u{1F600}', '\r\n', '\n', '\t', '\0', '\u001b[31m', '\u0085', '\u009f', ' ', 'Ā', 'plain text']

const randomText = (random: (limit: number) => number): string => {
  const count = random(40)
  let text = ''
  for (let i = 0; i < count; i++) text += SAMPLES[random(SAMPLES.length)]
  return text
}

const isValidUtf8 = (bytes: Uint8Array): boolean => {
  try {
    new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    return true
  } catch {
    return false
  }
}

const REMOVED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0080-\u009f]/g

describe('the binary tailer', () => {
  test('for any chunking, binary output equals the file', () => {
    const random = seededRandom(7)
    for (let round = 0; round < 500; round++) {
      const text = randomText(random)
      const raw = new Uint8Array(random(20))
      for (let i = 0; i < raw.length; i++) raw[i] = random(256)
      const file = concat([new TextEncoder().encode(text), raw])
      const output = runChunked(createTailer, file, () => 1 + random(64))
      expect(Array.from(output)).toEqual(Array.from(file))
    }
  })

  test('a CRLF split across chunks arrives unchanged', () => {
    const tailer = createTailer()
    const parts = [tailer.feed(Uint8Array.of(0x61, 0x0d)), tailer.feed(Uint8Array.of(0x0a, 0x62)), tailer.end()]
    expect(Array.from(concat(parts))).toEqual([0x61, 0x0d, 0x0a, 0x62])
  })
})

describe('the terminal tailer', () => {
  test('never emits half a UTF-8 character and drops ESC and C1 code points', () => {
    const random = seededRandom(11)
    for (let round = 0; round < 500; round++) {
      const text = randomText(random)
      const file = new TextEncoder().encode(text)
      const expected = new TextEncoder().encode(text.replace(REMOVED, ''))
      const tailer = createTerminalTailer()
      const parts: Uint8Array[] = []
      let offset = 0
      while (offset < file.length) {
        const size = 1 + random(8)
        const part = tailer.feed(file.subarray(offset, offset + size))
        expect(isValidUtf8(part)).toBe(true)
        parts.push(part)
        offset += size
      }
      parts.push(tailer.end())
      expect(Array.from(concat(parts))).toEqual(Array.from(expected))
    }
  })

  test('holds an incomplete trailing sequence until the next chunk completes it', () => {
    const tailer = createTerminalTailer()
    const euro = new TextEncoder().encode('€')
    expect(tailer.feed(euro.subarray(0, 2)).length).toBe(0)
    expect(Array.from(tailer.feed(euro.subarray(2)))).toEqual(Array.from(euro))
    expect(tailer.end().length).toBe(0)
  })

  test('replaces a sequence cut off at the end of the file with U+FFFD', () => {
    const tailer = createTerminalTailer()
    const euro = new TextEncoder().encode('€')
    tailer.feed(euro.subarray(0, 2))
    expect(new TextDecoder().decode(tailer.end())).toBe('�')
  })

  test('replaces invalid bytes so the output stays valid UTF-8', () => {
    const tailer = createTerminalTailer()
    const output = concat([tailer.feed(Uint8Array.of(0x61, 0xff, 0x80, 0xe2, 0x41, 0xc0, 0xaf)), tailer.end()])
    expect(isValidUtf8(output)).toBe(true)
    expect(new TextDecoder().decode(output).startsWith('a')).toBe(true)
  })

  test('keeps tab, newline, and carriage return and drops other C0 bytes and DEL', () => {
    const tailer = createTerminalTailer()
    const output = concat([tailer.feed(Uint8Array.of(0x09, 0x0a, 0x0d, 0x00, 0x07, 0x08, 0x1b, 0x7f)), tailer.end()])
    expect(Array.from(output)).toEqual([0x09, 0x0a, 0x0d])
  })
})
