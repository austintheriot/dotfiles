import {describe, expect, test} from 'bun:test'
import {cliclickPlan} from '../../../video/os-input'
import type {OsAction} from '../../vm-types'
import {
  actedLine,
  DRAG_HOLD_MS,
  DRAG_STEP_MS,
  eventsLine,
  failedLine,
  helloLine,
  INPUT_BYTES,
  packInputs,
  parseEventsLine,
  parseHello,
  parseReply,
  releaseHeld,
  sendInputEvents,
  isInput,
  type InputEvent
} from './input-core'

const SCREEN = {width: 1920, height: 1080}
// The middle of pixels 0 to 1919 and 0 to 1079.
const CENTER = {x: 959.5, y: 539.5}
const VK = {shift: 0x10, control: 0x11, alt: 0x12, windows: 0x5b, enter: 0x0d, a: 0x41, left: 0x25, f5: 0x74} as const

const click = (overrides: Partial<Extract<OsAction, {kind: 'click'}>> = {}): OsAction => ({kind: 'click', point: CENTER, button: 'left', double: false, modifiers: [], ...overrides})
const keyPress = (virtualKey: number): InputEvent[] => [
  {kind: 'key', virtualKey, up: false},
  {kind: 'key', virtualKey, up: true}
]
const unicodePress = (codeUnit: number): InputEvent[] => [
  {kind: 'unicode', codeUnit, up: false},
  {kind: 'unicode', codeUnit, up: true}
]
const moveTo = (x: number, y: number): InputEvent => ({kind: 'mouse', x, y, flags: ['move', 'absolute']})
const button = (x: number, y: number, flag: 'left-down' | 'left-up' | 'right-down' | 'right-up'): InputEvent => ({kind: 'mouse', x, y, flags: [flag, 'absolute']})

describe('sendInputEvents for the pointer', () => {
  test('a click at the screen center maps to 32767', () => {
    expect(sendInputEvents(click(), SCREEN)?.[0]).toEqual(moveTo(32767, 32767))
  })

  test('a click moves to the point, then presses and releases the left button there', () => {
    expect(sendInputEvents(click(), SCREEN)).toEqual([moveTo(32767, 32767), button(32767, 32767, 'left-down'), button(32767, 32767, 'left-up')])
  })

  test('a right click uses the right button', () => {
    expect(sendInputEvents(click({button: 'right'}), SCREEN)?.slice(1)).toEqual([button(32767, 32767, 'right-down'), button(32767, 32767, 'right-up')])
  })

  test('a double click is two down-up pairs', () => {
    const pair = [button(32767, 32767, 'left-down'), button(32767, 32767, 'left-up')]
    expect(sendInputEvents(click({double: true}), SCREEN)?.slice(1)).toEqual([...pair, ...pair])
  })

  test('ctrl+click releases ctrl last', () => {
    const events = sendInputEvents(click({modifiers: ['Control', 'Shift']}), SCREEN) ?? []
    expect(events.filter(event => event.kind === 'key')).toEqual([
      {kind: 'key', virtualKey: VK.control, up: false},
      {kind: 'key', virtualKey: VK.shift, up: false},
      {kind: 'key', virtualKey: VK.shift, up: true},
      {kind: 'key', virtualKey: VK.control, up: true}
    ])
    expect(events.at(-1)).toEqual({kind: 'key', virtualKey: VK.control, up: true})
    expect(events[1]).toEqual({kind: 'key', virtualKey: VK.control, up: false})
  })

  test('ControlOrMeta holds Control, and Meta holds the Windows key', () => {
    expect(sendInputEvents(click({modifiers: ['ControlOrMeta']}), SCREEN)?.[1]).toEqual({kind: 'key', virtualKey: VK.control, up: false})
    expect(sendInputEvents(click({modifiers: ['Meta']}), SCREEN)?.[1]).toEqual({kind: 'key', virtualKey: VK.windows, up: false})
  })

  test('a click with a modifier the guest cannot hold is refused, as on mac', () => {
    expect(sendInputEvents(click({modifiers: ['Hyper']}), SCREEN)).toBeUndefined()
  })

  test('the first pixel maps to 0 and the last pixel, width - 1 and height - 1, maps to 65535', () => {
    expect(sendInputEvents({kind: 'move', point: {x: 0, y: 0}}, SCREEN)).toEqual([moveTo(0, 0)])
    expect(sendInputEvents({kind: 'move', point: {x: 1919, y: 1079}}, SCREEN)).toEqual([moveTo(65535, 65535)])
  })

  test('a point outside the screen clamps to the edges', () => {
    expect(sendInputEvents({kind: 'move', point: {x: -5, y: 5000}}, SCREEN)).toEqual([moveTo(0, 65535)])
  })

  test('a point that is not a finite number is refused', () => {
    expect(sendInputEvents({kind: 'move', point: {x: Number.NaN, y: 1}}, SCREEN)).toBeUndefined()
  })

  test('a move is one absolute move', () => {
    expect(sendInputEvents({kind: 'move', point: {x: 1919 / 4, y: 1079 / 4}}, SCREEN)).toEqual([moveTo(16383, 16383)])
  })
})

describe('sendInputEvents for a drag', () => {
  test('a drag presses at the start, holds, moves in even paced steps, and releases at the end', () => {
    const drag: OsAction = {kind: 'drag', from: {x: 0, y: 0}, to: {x: 1919, y: 1079}, steps: 2}
    expect(sendInputEvents(drag, SCREEN)).toEqual([
      moveTo(0, 0),
      button(0, 0, 'left-down'),
      {kind: 'pause', ms: DRAG_HOLD_MS},
      moveTo(32767, 32767),
      {kind: 'pause', ms: DRAG_STEP_MS},
      moveTo(65535, 65535),
      {kind: 'pause', ms: DRAG_STEP_MS},
      button(65535, 65535, 'left-up')
    ])
  })

  test('a drag to a point that is not a finite number sends nothing', () => {
    expect(sendInputEvents({kind: 'drag', from: CENTER, to: {x: Number.NaN, y: 1}, steps: 4}, SCREEN)).toBeUndefined()
  })
})

describe('sendInputEvents for keys', () => {
  test('maps the mac key names to Windows virtual keys', () => {
    expect(sendInputEvents({kind: 'key', key: 'Enter'}, SCREEN)).toEqual(keyPress(VK.enter))
    expect(sendInputEvents({kind: 'key', key: 'ArrowLeft'}, SCREEN)).toEqual(keyPress(VK.left))
    expect(sendInputEvents({kind: 'key', key: 'F5'}, SCREEN)).toEqual(keyPress(VK.f5))
    expect(sendInputEvents({kind: 'key', key: ' '}, SCREEN)).toEqual(keyPress(0x20))
    expect(sendInputEvents({kind: 'key', key: 'Backspace'}, SCREEN)).toEqual(keyPress(0x08))
    expect(sendInputEvents({kind: 'key', key: 'Delete'}, SCREEN)).toEqual(keyPress(0x2e))
  })

  test('holds modifiers around the key and releases them in reverse order', () => {
    expect(sendInputEvents({kind: 'key', key: 'Control+Shift+a'}, SCREEN)).toEqual([
      {kind: 'key', virtualKey: VK.control, up: false},
      {kind: 'key', virtualKey: VK.shift, up: false},
      ...keyPress(VK.a),
      {kind: 'key', virtualKey: VK.shift, up: true},
      {kind: 'key', virtualKey: VK.control, up: true}
    ])
  })

  test('a chord with punctuation uses the US layout key', () => {
    expect(sendInputEvents({kind: 'key', key: 'Control+='}, SCREEN)?.slice(1, 3)).toEqual(keyPress(0xbb))
    expect(sendInputEvents({kind: 'key', key: 'Control++'}, SCREEN)).toBeUndefined()
  })

  test('a single character with no modifier types that exact character', () => {
    expect(sendInputEvents({kind: 'key', key: 'A'}, SCREEN)).toEqual(unicodePress(0x41))
    expect(sendInputEvents({kind: 'key', key: '+'}, SCREEN)).toEqual(unicodePress(0x2b))
  })

  test('a key name that is only an Object prototype property is unknown', () => {
    for (const key of ['constructor', 'toString', 'Control+hasOwnProperty', 'valueOf+a', '__proto__']) {
      expect(sendInputEvents({kind: 'key', key}, SCREEN)).toBeUndefined()
    }
    expect(sendInputEvents(click({modifiers: ['constructor']}), SCREEN)).toBeUndefined()
  })

  test('refuses a key name it cannot send, as on mac', () => {
    expect(sendInputEvents({kind: 'key', key: 'MediaTrackNext'}, SCREEN)).toBeUndefined()
    expect(sendInputEvents({kind: 'key', key: 'Meta+'}, SCREEN)).toBeUndefined()
    expect(sendInputEvents({kind: 'key', key: 'Hyper+a'}, SCREEN)).toBeUndefined()
    expect(sendInputEvents({kind: 'key', key: 'Control+é'}, SCREEN)).toBeUndefined()
  })
})

describe('sendInputEvents for text', () => {
  test('typing an emoji emits two unicode pairs', () => {
    expect(sendInputEvents({kind: 'type', text: '😀', submit: false}, SCREEN)).toEqual([...unicodePress(0xd83d), ...unicodePress(0xde00)])
  })

  test('types each UTF-16 code unit, and a newline presses Enter', () => {
    expect(sendInputEvents({kind: 'type', text: 'é\nb', submit: false}, SCREEN)).toEqual([...unicodePress(0xe9), ...keyPress(VK.enter), ...unicodePress(0x62)])
  })

  test('text with a tab or carriage return is refused, as on mac', () => {
    for (const text of ['a\tb', 'a\r\nb', 'a\rb']) {
      expect(sendInputEvents({kind: 'type', text, submit: false}, SCREEN)).toBeUndefined()
    }
  })

  test('a tab or carriage return sent as a key is refused, and a newline key presses Enter, as on mac', () => {
    expect(sendInputEvents({kind: 'key', key: '\t'}, SCREEN)).toBeUndefined()
    expect(sendInputEvents({kind: 'key', key: '\r'}, SCREEN)).toBeUndefined()
    expect(sendInputEvents({kind: 'key', key: '\n'}, SCREEN)).toEqual(keyPress(VK.enter))
  })

  test('every ASCII character is refused in typed text exactly when mac refuses it', () => {
    const codes = Array.from({length: 0x80}, (_, code) => code)
    const refused = (plan: unknown) => plan === undefined
    const windows = codes.map(code => refused(sendInputEvents({kind: 'type', text: `a${String.fromCharCode(code)}b`, submit: false}, SCREEN)))
    const mac = codes.map(code => refused(cliclickPlan({kind: 'type', text: `a${String.fromCharCode(code)}b`, submit: false})))
    expect(windows).toEqual(mac)
  })

  test('submit presses Enter after the text', () => {
    expect(sendInputEvents({kind: 'type', text: 'a', submit: true}, SCREEN)).toEqual([...unicodePress(0x61), ...keyPress(VK.enter)])
    expect(sendInputEvents({kind: 'type', text: '', submit: true}, SCREEN)).toEqual(keyPress(VK.enter))
  })

  test('a field is clicked and its text selected first, so the typed text replaces it, as on mac', () => {
    expect(sendInputEvents({kind: 'type', text: 'a', submit: false, field: CENTER}, SCREEN)).toEqual([
      moveTo(32767, 32767),
      button(32767, 32767, 'left-down'),
      button(32767, 32767, 'left-up'),
      {kind: 'key', virtualKey: VK.control, up: false},
      ...keyPress(VK.a),
      {kind: 'key', virtualKey: VK.control, up: true},
      ...unicodePress(0x61)
    ])
  })
})

describe('packInputs', () => {
  const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  test('packs one 40-byte INPUT per event', () => {
    expect(INPUT_BYTES).toBe(40)
    expect(packInputs([moveTo(1, 2), ...keyPress(VK.a)]).length).toBe(3 * 40)
  })

  test('a mouse INPUT has type 0, then dx, dy, mouseData, and dwFlags in the union at offset 8', () => {
    const packed = view(packInputs([moveTo(32767, 1000), button(5, 6, 'right-up')]))
    expect([packed.getUint32(0, true), packed.getInt32(8, true), packed.getInt32(12, true), packed.getUint32(16, true), packed.getUint32(20, true)]).toEqual([0, 32767, 1000, 0, 0x8001])
    expect([packed.getUint32(40, true), packed.getInt32(48, true), packed.getInt32(52, true), packed.getUint32(60, true)]).toEqual([0, 5, 6, 0x8010])
  })

  test('the mouse flags each set their own bit', () => {
    const flags = (event: InputEvent) => view(packInputs([event])).getUint32(20, true)
    expect([button(0, 0, 'left-down'), button(0, 0, 'left-up'), button(0, 0, 'right-down')].map(flags)).toEqual([0x8002, 0x8004, 0x8008])
  })

  test('a key INPUT has type 1, then wVk, wScan, and dwFlags in the union', () => {
    const packed = view(packInputs([{kind: 'key', virtualKey: VK.a, up: false}, {kind: 'key', virtualKey: VK.a, up: true}]))
    expect([packed.getUint32(0, true), packed.getUint16(8, true), packed.getUint16(10, true), packed.getUint32(12, true)]).toEqual([1, VK.a, 0, 0])
    expect(packed.getUint32(52, true)).toBe(0x2)
  })

  test('an arrow key and the Windows key carry the extended-key flag', () => {
    const flags = (virtualKey: number, up: boolean) => view(packInputs([{kind: 'key', virtualKey, up}])).getUint32(12, true)
    expect([flags(VK.left, false), flags(VK.left, true), flags(VK.windows, false), flags(VK.enter, false)]).toEqual([0x1, 0x3, 0x1, 0x0])
  })

  test('a unicode INPUT has no virtual key, the code unit as its scan code, and the unicode flag', () => {
    const packed = view(packInputs([{kind: 'unicode', codeUnit: 0xd83d, up: true}]))
    expect([packed.getUint32(0, true), packed.getUint16(8, true), packed.getUint16(10, true), packed.getUint32(12, true)]).toEqual([1, 0, 0xd83d, 0x6])
  })

  test('time and dwExtraInfo stay zero', () => {
    const packed = packInputs([moveTo(65535, 65535), {kind: 'unicode', codeUnit: 0xffff, up: true}])
    expect([...packed.subarray(24, 40), ...packed.subarray(56, 80)].every(byte => byte === 0)).toBe(true)
  })
})

describe('the input line protocol', () => {
  test('the hello line carries the screen size', () => {
    expect(parseHello(helloLine(SCREEN))).toEqual({ok: true, screen: SCREEN})
  })

  test('a hello without a positive whole screen size is refused', () => {
    for (const line of ['', 'not json', '{"screen":{"width":0,"height":1080}}', '{"screen":{"width":1.5,"height":1080}}', '{"width":1920}']) {
      expect(parseHello(line).ok).toBe(false)
    }
  })

  test('a guest that cannot start input sends its reason in place of the hello', () => {
    expect(parseHello(failedLine('cannot load user32.dll'))).toEqual({ok: false, reason: 'cannot load user32.dll'})
  })

  test('the events line round-trips', () => {
    const events = [moveTo(1, 2), {kind: 'pause', ms: 150} as const, ...keyPress(VK.a), ...unicodePress(0xd83d)]
    expect(parseEventsLine(eventsLine(events))).toEqual({ok: true, events})
  })

  test('an events line with a value outside its Windows range is refused', () => {
    for (const event of [
      {kind: 'mouse', x: 65536, y: 0, flags: ['move', 'absolute']},
      {kind: 'mouse', x: 0, y: 0, flags: ['wheel']},
      {kind: 'mouse', x: 10, y: 10, flags: ['move']},
      {kind: 'key', virtualKey: 0, up: false},
      {kind: 'unicode', codeUnit: 0x10000, up: false},
      {kind: 'pause', ms: 0},
      {kind: 'pause', ms: 1.5},
      {kind: 'pause', ms: 10_001}
    ]) {
      expect(parseEventsLine(JSON.stringify({events: [event]})).ok).toBe(false)
    }
  })

  test('the reply is the time the guest acted, or the reason it did not', () => {
    expect(parseReply(actedLine(1761200000.25))).toEqual({ok: true, actedAt: 1761200000.25})
    expect(parseReply(failedLine('SendInput inserted 0 of 2 events'))).toEqual({ok: false, reason: 'SendInput inserted 0 of 2 events'})
  })

  test('a reply that is neither is malformed', () => {
    expect(parseReply('{"actedAt":"soon"}')).toEqual({ok: false, reason: expect.stringContaining('malformed')})
    expect(parseReply('garbage')).toEqual({ok: false, reason: expect.stringContaining('malformed')})
  })

  test('each line ends with exactly one newline', () => {
    expect([helloLine(SCREEN), eventsLine([]), actedLine(1), failedLine('x')].map(line => line.split('\n').length)).toEqual([2, 2, 2, 2])
  })
})

describe('releaseHeld', () => {
  test('releases, in reverse order, each key and button the inserted events pressed and did not release', () => {
    const events = sendInputEvents(click({modifiers: ['Control', 'Shift']}), SCREEN)?.filter(isInput) ?? []

    expect(releaseHeld(events, 4)).toEqual([
      button(32767, 32767, 'left-up'),
      {kind: 'key', virtualKey: VK.shift, up: true},
      {kind: 'key', virtualKey: VK.control, up: true}
    ])
  })

  test('releases a held unicode key and a held right button', () => {
    const events: InputEvent[] = [button(5, 6, 'right-down'), {kind: 'unicode', codeUnit: 0x61, up: false}]

    expect(releaseHeld(events, 2)).toEqual([{kind: 'unicode', codeUnit: 0x61, up: true}, button(5, 6, 'right-up')])
  })

  test('releases nothing when every press was released or nothing was inserted', () => {
    const events = sendInputEvents(click({modifiers: ['Control']}), SCREEN)?.filter(isInput) ?? []

    expect([releaseHeld(events, events.length), releaseHeld(events, 0)]).toEqual([[], []])
  })
})
