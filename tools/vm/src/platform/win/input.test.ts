import {expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {OsAction} from '../../vm-types'
import {actedLine, failedLine, helloLine, parseEventsLine, sendInputEvents} from './input-core'
import {INPUT_TIMEOUTS, performInput, type InputTimeouts} from './input'
import type {Relay} from './relay'
import {RELAY_CONNECT_DEADLINE_MS} from './relay-core'

const VM = 'pr-qa-1-win'
const SCREEN = {width: 2560, height: 1600}
const CLICK: OsAction = {kind: 'click', point: {x: 1280, y: 800}, button: 'left', double: false, modifiers: ['Control']}
const SHORT: InputTimeouts = {helloMs: 100, replyMs: 100}

// The guest's bytes arrive one chunk per read. After the last chunk the stream ends, stays open, or fails as a dead relay does.
type GuestOutput = {chunks: readonly string[]; then: 'end' | 'hang' | VmError}

function fakeRelay(output: GuestOutput, closeError?: VmError) {
  const state = {written: '', closes: 0, cancelled: false}
  const queue = [...output.chunks]
  const readable = new ReadableStream<Uint8Array>({
    pull: controller => {
      const chunk = queue.shift()
      if (chunk !== undefined) return controller.enqueue(new TextEncoder().encode(chunk))
      if (output.then === 'end') return controller.close()
      if (output.then instanceof VmError) return controller.error(output.then)
      return new Promise<void>(() => undefined)
    },
    cancel: () => {
      state.cancelled = true
    }
  })
  const relay: Relay = {
    write: async bytes => {
      state.written += new TextDecoder().decode(bytes)
    },
    readable,
    close: async () => {
      state.closes += 1
      if (closeError !== undefined) throw closeError
    }
  }
  return {relay, state, writtenEvents: () => parseEventsLine(state.written.replace(/\n$/, ''))}
}

async function rejection(promise: Promise<unknown>): Promise<VmError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error
  )
  if (caught instanceof VmError) return caught
  throw new Error(`expected a VmError, got ${String(caught)}`)
}

const perform = (relay: Relay, action: OsAction = CLICK, warn: (line: string) => void = () => undefined) => performInput(VM, async () => relay, action, warn, SHORT)

test('the host maps the action against the screen in the hello, sends it as one line, and returns the time the guest acted', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN), actedLine(1761200000.5)], then: 'end'})

  const actedAt = await perform(guest.relay)

  expect(actedAt).toBe(1761200000.5)
  expect(guest.state.written.endsWith('\n')).toBe(true)
  expect(guest.state.written.split('\n').length).toBe(2)
  expect(guest.writtenEvents()).toEqual({ok: true, events: sendInputEvents(CLICK, SCREEN) ?? []})
  expect(guest.state.closes).toBe(1)
})

test('lines split across reads still parse', async () => {
  const hello = helloLine(SCREEN)
  const reply = actedLine(7)
  const guest = fakeRelay({chunks: [hello.slice(0, 5), hello.slice(5) + reply.slice(0, 3), reply.slice(3)], then: 'end'})

  expect(await perform(guest.relay)).toBe(7)
})

test('a guest that could not act fails with exit 69 and its reason', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN), failedLine('SendInput inserted 0 of 5 events')], then: 'end'})

  const error = await rejection(perform(guest.relay))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`could not perform click input in ${VM}: SendInput inserted 0 of 5 events`)
  expect(guest.state.closes).toBe(1)
})

test('a malformed hello fails with exit 69 and sends nothing', async () => {
  const guest = fakeRelay({chunks: ['{"screen":"big"}\n'], then: 'end'})

  const error = await rejection(perform(guest.relay))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toContain('malformed input hello')
  expect(guest.state.written).toBe('')
  expect(guest.state.closes).toBe(1)
})

test('a malformed reply fails with exit 69', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN), 'done\n'], then: 'end'})

  const error = await rejection(perform(guest.relay))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toContain('malformed input reply')
})

test('a guest that ends before it replies fails with exit 69', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN)], then: 'end'})

  const error = await rejection(perform(guest.relay))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`could not perform click input in ${VM}: the guest input service ended without a reply`)
})

test('a guest that never says hello fails after the hello bound and stops reading', async () => {
  const guest = fakeRelay({chunks: [], then: 'hang'})

  const error = await rejection(perform(guest.relay))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`could not perform click input in ${VM}: the guest input service sent no hello within 100 ms`)
  expect([guest.state.cancelled, guest.state.closes, guest.state.written]).toEqual([true, 1, ''])
})

test('a guest that never replies fails after the reply bound', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN)], then: 'hang'})

  const error = await rejection(perform(guest.relay))

  expect(error.message).toBe(`could not perform click input in ${VM}: the guest input service sent no reply within 100 ms`)
  expect(guest.state.closes).toBe(1)
})

test('a key the guest cannot send fails with exit 69 before any input, as on mac', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN)], then: 'hang'})

  const error = await rejection(perform(guest.relay, {kind: 'key', key: 'MediaTrackNext'}))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`could not perform key input in ${VM}: Windows input has no key "MediaTrackNext"`)
  expect([guest.state.written, guest.state.closes]).toEqual(['', 1])
})

test('text with a tab fails with exit 69 before any input, as on mac', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN)], then: 'hang'})

  const error = await rejection(perform(guest.relay, {kind: 'type', text: 'a\tb', submit: false}))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`could not perform type input in ${VM}: the text has an ASCII control character other than a newline, such as a tab or a carriage return, which mac also refuses`)
  expect(guest.state.written).toBe('')
})

test('a relay that dies mid-reply surfaces its own error', async () => {
  const died = new VmError('vm-relay exited with exit 69: vm-relay: the pipe failed', EXIT.unavailable)
  const guest = fakeRelay({chunks: [helloLine(SCREEN)], then: died})

  const error = await rejection(perform(guest.relay))

  expect(error.message).toBe(`could not perform click input in ${VM}: vm-relay exited with exit 69: vm-relay: the pipe failed`)
})

test('a close failure after a failed input is reported with the first failure', async () => {
  const guest = fakeRelay({chunks: ['nope\n'], then: 'end'}, new VmError('vm-relay exited with exit 1', EXIT.unavailable))

  const error = await rejection(perform(guest.relay))

  expect(error.message).toContain('malformed input hello')
  expect(error.message).toContain('vm-relay exited with exit 1')
})

test('a close failure after a good reply is a warning, because the input already happened', async () => {
  const guest = fakeRelay({chunks: [helloLine(SCREEN), actedLine(3)], then: 'end'}, new VmError('vm-relay exited with exit 1', EXIT.unavailable))
  const warnings: string[] = []

  const actedAt = await perform(guest.relay, CLICK, line => void warnings.push(line))

  expect(actedAt).toBe(3)
  expect(warnings).toEqual([`vm: the click input in ${VM} happened, but closing the relay failed: vm-relay exited with exit 1`])
})

test('the hello bound covers the relay connect deadline', () => {
  expect(INPUT_TIMEOUTS.helloMs).toBeGreaterThan(RELAY_CONNECT_DEADLINE_MS)
})
