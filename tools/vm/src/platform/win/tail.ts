export type Tailer = {feed(chunk: Uint8Array): Uint8Array; end(): Uint8Array}

export const createTailer = (): Tailer => ({
  feed: chunk => chunk,
  end: () => new Uint8Array(0)
})

const TAB = 0x09
const NEWLINE = 0x0a
const CARRIAGE_RETURN = 0x0d
const ESC = 0x1b
const REPLACEMENT = [0xef, 0xbf, 0xbd]

type Sequence = {length: number; secondMin: number; secondMax: number}

const sequenceFor = (lead: number): Sequence | undefined => {
  if (lead >= 0xc2 && lead <= 0xdf) return {length: 2, secondMin: 0x80, secondMax: 0xbf}
  if (lead === 0xe0) return {length: 3, secondMin: 0xa0, secondMax: 0xbf}
  if (lead === 0xed) return {length: 3, secondMin: 0x80, secondMax: 0x9f}
  if (lead >= 0xe1 && lead <= 0xef) return {length: 3, secondMin: 0x80, secondMax: 0xbf}
  if (lead === 0xf0) return {length: 4, secondMin: 0x90, secondMax: 0xbf}
  if (lead >= 0xf1 && lead <= 0xf3) return {length: 4, secondMin: 0x80, secondMax: 0xbf}
  if (lead === 0xf4) return {length: 4, secondMin: 0x80, secondMax: 0x8f}
  return undefined
}

const DEL = 0x7f

const isDroppedAscii = (byte: number): boolean => byte === ESC || byte === DEL || (byte < 0x20 && byte !== TAB && byte !== NEWLINE && byte !== CARRIAGE_RETURN)

const isC1 = (sequence: number[]): boolean => sequence.length === 2 && sequence[0] === 0xc2 && sequence[1] !== undefined && sequence[1] >= 0x80 && sequence[1] <= 0x9f

export const createTerminalTailer = (): Tailer => {
  let pending: number[] = []
  let shape: Sequence | undefined

  const feed = (chunk: Uint8Array): Uint8Array => {
    const out: number[] = []
    const accept = (byte: number): void => {
      if (shape !== undefined) {
        const low = pending.length === 1 ? shape.secondMin : 0x80
        const high = pending.length === 1 ? shape.secondMax : 0xbf
        if (byte >= low && byte <= high) {
          pending.push(byte)
          if (pending.length === shape.length) {
            if (!isC1(pending)) out.push(...pending)
            pending = []
            shape = undefined
          }
          return
        }
        out.push(...REPLACEMENT)
        pending = []
        shape = undefined
      }
      if (byte < 0x80) {
        if (!isDroppedAscii(byte)) out.push(byte)
        return
      }
      const next = sequenceFor(byte)
      if (next === undefined) {
        out.push(...REPLACEMENT)
        return
      }
      pending = [byte]
      shape = next
    }
    for (const byte of chunk) accept(byte)
    return Uint8Array.from(out)
  }

  const end = (): Uint8Array => {
    const truncated = shape !== undefined
    pending = []
    shape = undefined
    return truncated ? Uint8Array.from(REPLACEMENT) : new Uint8Array(0)
  }

  return {feed, end}
}
