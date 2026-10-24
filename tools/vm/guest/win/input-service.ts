import {dlopen, FFIType} from 'bun:ffi'
import type {Socket} from 'node:net'
import {EXIT} from '../../src/config'
import {actedLine, failedLine, helloLine, INPUT_BYTES, packInputs, parseEventsLine, type Screen, type SendInputEvent} from '../../src/platform/win/input-core'
import {decodeFrames} from '../../src/platform/win/relay-core'

export type InputSystem = {screen: () => Screen; send: (events: readonly SendInputEvent[]) => number; now: () => number}

// A typed paragraph is about 100 bytes of JSON per character, so this bounds a runaway host, not a long text.
const MAX_EVENTS_LINE_CHARS = 16 * 1024 * 1024

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function openedSystem(openSystem: () => InputSystem): {ok: true; system: InputSystem} | {ok: false; reason: string} {
  try {
    return {ok: true, system: openSystem()}
  } catch (error) {
    return {ok: false, reason: `the guest cannot start input: ${errorText(error)}`}
  }
}

function act(system: InputSystem, line: string): {reply: string; code: number} {
  const parsed = parseEventsLine(line)
  if (!parsed.ok) return {reply: failedLine(parsed.reason), code: EXIT.dataErr}
  const actedAt = system.now()
  try {
    const inserted = system.send(parsed.events)
    if (inserted === parsed.events.length) return {reply: actedLine(actedAt), code: 0}
    return {reply: failedLine(`SendInput inserted ${inserted} of ${parsed.events.length} events`), code: EXIT.unavailable}
  } catch (error) {
    return {reply: failedLine(`SendInput failed: ${errorText(error)}`), code: EXIT.unavailable}
  }
}

// Says hello with the screen, acts on the first events line, replies, and ends the pipe. Host bytes arrive framed.
// Every failure after the pipe opens goes to the host in the reply, so the session writes no stderr for it.
export function serveInput(client: Socket, openSystem: () => InputSystem): Promise<number> {
  return new Promise(resolve => {
    const state: {pending: Uint8Array<ArrayBufferLike>; text: string; code: number | undefined} = {pending: new Uint8Array(), text: '', code: undefined}
    const decoder = new TextDecoder()
    const finish = (reply: string | undefined, code: number) => {
      if (state.code !== undefined) return
      state.code = code
      if (reply === undefined) client.end()
      else client.end(reply)
    }
    client.once('close', () => resolve(state.code ?? EXIT.unavailable))
    client.once('error', error => {
      process.stderr.write(`vm-session: the pipe failed: ${error.message}\n`)
      finish(undefined, EXIT.unavailable)
    })
    const opened = openedSystem(openSystem)
    if (!opened.ok) finish(failedLine(opened.reason), EXIT.unavailable)
    else client.write(helloLine(opened.system.screen()))
    // The session keeps reading after it replies, so it sees the relay end the pipe and closes.
    client.on('data', (chunk: Uint8Array) => {
      if (state.code !== undefined || !opened.ok) return
      const step = decodeFrames(state.pending, chunk)
      if (!step.ok) return finish(failedLine(step.reason), EXIT.dataErr)
      state.pending = step.pending
      state.text += step.payloads.map(payload => decoder.decode(payload, {stream: true})).join('')
      const newline = state.text.indexOf('\n')
      if (newline >= 0) {
        const outcome = act(opened.system, state.text.slice(0, newline))
        return finish(outcome.reply, outcome.code)
      }
      if (state.text.length > MAX_EVENTS_LINE_CHARS) return finish(failedLine(`the events line is over ${MAX_EVENTS_LINE_CHARS} characters`), EXIT.dataErr)
      if (step.ended) finish(undefined, 0)
    })
    client.resume()
  })
}

// SetProcessDpiAwarenessContext takes a pseudo-handle. PER_MONITOR_AWARE_V2 is -4, so GetSystemMetrics and SendInput use physical pixels.
const DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
const SM_CXSCREEN = 0
const SM_CYSCREEN = 1

// The only code that reaches user32. bun:ffi exists in the x64 Windows build only, so vm-session ships as bun-windows-x64.
export function windowsInputSystem(): InputSystem {
  const user32 = dlopen('user32.dll', {
    SetProcessDpiAwarenessContext: {args: [FFIType.i64], returns: FFIType.i32},
    GetSystemMetrics: {args: [FFIType.i32], returns: FFIType.i32},
    SendInput: {args: [FFIType.u32, FFIType.ptr, FFIType.i32], returns: FFIType.u32}
  })
  // A process that is already DPI aware also gets a failure here, so the session reports it and carries on.
  if (user32.symbols.SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) === 0) {
    process.stderr.write('vm-session: SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2) failed, so the screen size can be in scaled pixels\n')
  }
  return {
    screen: () => ({width: user32.symbols.GetSystemMetrics(SM_CXSCREEN), height: user32.symbols.GetSystemMetrics(SM_CYSCREEN)}),
    send: events => (events.length === 0 ? 0 : user32.symbols.SendInput(events.length, packInputs(events), INPUT_BYTES)),
    now: () => Date.now() / 1000
  }
}
