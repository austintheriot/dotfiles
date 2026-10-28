import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import type {OsAction} from '../../vm-types'
import {eventsLine, hasUntypeableControl, parseHello, parseReply, sendInputEvents} from './input-core'
import type {Relay} from './relay'
import {RELAY_CONNECT_DEADLINE_MS} from './relay-core'

export type InputTimeouts = {helloMs: number; replyMs: number}

// The guest says hello once the relay connects to it, which the relay may retry for its whole connect deadline.
// SendInput only queues the events, so the reply bound covers the trip, not the target app.
export const INPUT_TIMEOUTS: InputTimeouts = {helloMs: RELAY_CONNECT_DEADLINE_MS + 5000, replyMs: 10_000}

// The guest writes one short line at a time, so a longer run without a newline is a broken service, not a slow one.
const MAX_LINE_CHARS = 64 * 1024

type LineSource = {reader: ReadableStreamDefaultReader<Uint8Array>; decoder: TextDecoder; buffered: {text: string}}

async function nextLine(source: LineSource): Promise<string | undefined> {
  for (;;) {
    const newline = source.buffered.text.indexOf('\n')
    if (newline >= 0) {
      const line = source.buffered.text.slice(0, newline)
      source.buffered.text = source.buffered.text.slice(newline + 1)
      return line
    }
    if (source.buffered.text.length > MAX_LINE_CHARS) throw new Error(`the guest input service sent over ${MAX_LINE_CHARS} characters without a newline`)
    const {value, done} = await source.reader.read()
    if (done) return undefined
    source.buffered.text += source.decoder.decode(value, {stream: true})
  }
}

async function lineWithin(source: LineSource, timeoutMs: number, what: 'hello' | 'reply'): Promise<string> {
  const timer = Promise.withResolvers<never>()
  const handle = setTimeout(() => timer.reject(new Error(`the guest input service sent no ${what} within ${timeoutMs} ms`)), timeoutMs)
  try {
    const line = await Promise.race([nextLine(source), timer.promise])
    if (line === undefined) throw new Error(`the guest input service ended without a ${what}`)
    return line
  } finally {
    clearTimeout(handle)
  }
}

function unsendable(action: OsAction): string {
  switch (action.kind) {
    case 'key':
      return `Windows input has no key ${JSON.stringify(action.key)}`
    case 'click':
      return `Windows input cannot hold the modifiers ${JSON.stringify(action.modifiers)} or reach the point`
    case 'type':
      if (hasUntypeableControl(action.text)) return 'the text has an ASCII control character other than a newline, such as a tab or a carriage return, which mac also refuses'
      return 'the point is not a finite number'
    case 'move':
    case 'drag':
      return 'the point is not a finite number'
  }
}

async function converse(relay: Relay, source: LineSource, action: OsAction, timeouts: InputTimeouts): Promise<number> {
  const hello = parseHello(await lineWithin(source, timeouts.helloMs, 'hello'))
  if (!hello.ok) throw new Error(hello.reason)
  const events = sendInputEvents(action, hello.screen)
  if (events === undefined) throw new Error(unsendable(action))
  await relay.write(new TextEncoder().encode(eventsLine(events)))
  const reply = parseReply(await lineWithin(source, timeouts.replyMs, 'reply'))
  if (!reply.ok) throw new Error(reply.reason)
  return reply.actedAt
}

function failureFor(vm: string, action: OsAction, error: unknown, closeError: unknown): VmError {
  const message = `could not perform ${action.kind} input in ${vm}: ${errorText(error)}`
  if (closeError === undefined) return new VmError(message, EXIT.unavailable, {cause: error})
  return new VmError(`${message} (closing the relay also failed: ${errorText(closeError)})`, EXIT.unavailable, {cause: error})
}

// Typed text travels only inside the events line, never in prlctl argv. Returns the guest time, in seconds, when it acted.
export async function performInput(vm: string, open: () => Promise<Relay>, action: OsAction, warn: (line: string) => void, timeouts: InputTimeouts = INPUT_TIMEOUTS): Promise<number> {
  const relay = await open()
  const source: LineSource = {reader: relay.readable.getReader(), decoder: new TextDecoder(), buffered: {text: ''}}
  const outcome = await converse(relay, source, action, timeouts).then(
    actedAt => ({ok: true as const, actedAt}),
    (error: unknown) => ({ok: false as const, error})
  )
  // After a good reply the input has happened, so a close failure must not invite a caller fallback that acts twice.
  if (outcome.ok) {
    source.reader.releaseLock()
    await relay.close().catch((error: unknown) => warn(`vm: the ${action.kind} input in ${vm} happened, but closing the relay failed: ${errorText(error)}`))
    return outcome.actedAt
  }
  await source.reader.cancel().catch(() => undefined)
  const closeError = await relay.close().then(
    () => undefined,
    (error: unknown) => error
  )
  throw failureFor(vm, action, outcome.error, closeError)
}
