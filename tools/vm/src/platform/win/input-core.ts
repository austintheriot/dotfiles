import {z} from 'zod'
import type {OsAction} from '../../vm-types'
import {dragPath} from '../../../video/core'

type Point = Extract<OsAction, {kind: 'move'}>['point']

// Sizes are physical pixels, the frame of the guest screenshots: the guest service is per-monitor DPI aware.
export type Screen = {width: number; height: number}
export type MouseFlag = 'move' | 'absolute' | 'left-down' | 'left-up' | 'right-down' | 'right-up'
// Mouse x and y are SendInput absolute coordinates, from 0 to 65535 across the primary screen.
export type InputEvent =
  | {kind: 'mouse'; x: number; y: number; flags: readonly MouseFlag[]}
  | {kind: 'key'; virtualKey: number; up: boolean}
  | {kind: 'unicode'; codeUnit: number; up: boolean}
// A pause splits the events into separate SendInput calls, so the OS sees time pass between them.
export type PauseEvent = {kind: 'pause'; ms: number}
export type SendInputEvent = InputEvent | PauseEvent

// Windows enters its window-move loop some time after the press. A drag that ends sooner moves nothing (measured on PR 65642).
export const DRAG_HOLD_MS = 150
export const DRAG_STEP_MS = 16
const MAX_PAUSE_MS = 10_000

const ABSOLUTE_MAX = 65535
const VK_CONTROL = 0x11
const VK_RETURN = 0x0d
const VK_A = 0x41

// The modifier and key names are the mac ones (video/os-input.ts), so one QA step drives both platforms.
const MODIFIERS: Readonly<Record<string, number>> = {
  Meta: 0x5b,
  ControlOrMeta: VK_CONTROL,
  Control: VK_CONTROL,
  Alt: 0x12,
  Shift: 0x10
}

const NAMED_KEYS: Readonly<Record<string, number>> = {
  Enter: VK_RETURN,
  Escape: 0x1b,
  Tab: 0x09,
  Backspace: 0x08,
  Delete: 0x2e,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  PageUp: 0x21,
  PageDown: 0x22,
  Home: 0x24,
  End: 0x23,
  Space: 0x20,
  ' ': 0x20
}

// US layout keys, so a chord such as Control+= presses the key that carries the character there.
const PUNCTUATION_KEYS: Readonly<Record<string, number>> = {
  ';': 0xba,
  '=': 0xbb,
  ',': 0xbc,
  '-': 0xbd,
  '.': 0xbe,
  '/': 0xbf,
  '`': 0xc0,
  '[': 0xdb,
  '\\': 0xdc,
  ']': 0xdd,
  "'": 0xde
}

// Mac TYPEABLE (video/os-input.ts) refuses every ASCII control character except a newline, which presses Return.
// A parity test holds the two rules equal over ASCII. Mac also refuses non-ASCII text, which Windows types as unicode.
const ASCII_CONTROL_EXCEPT_NEWLINE = /[\x00-\x09\x0B-\x1F\x7F]/

export const hasUntypeableControl = (text: string): boolean => ASCII_CONTROL_EXCEPT_NEWLINE.test(text)

// The tables are plain objects, so a lookup must skip inherited names such as constructor or toString.
const lookup = (table: Readonly<Record<string, number>>, key: string): number | undefined => (Object.hasOwn(table, key) ? table[key] : undefined)

const F1 = 0x70
const F_KEY = /^F([1-9]|1[0-6])$/

// Without the extended flag, Windows reads these as the number pad keys of the same scan code.
const EXTENDED_KEYS: ReadonlySet<number> = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2d, 0x2e, 0x5b])

const press = (virtualKey: number): SendInputEvent[] => [
  {kind: 'key', virtualKey, up: false},
  {kind: 'key', virtualKey, up: true}
]

const typeCodeUnits = (text: string): SendInputEvent[] =>
  Array.from({length: text.length}, (_, index) => text.charCodeAt(index)).flatMap((codeUnit): SendInputEvent[] => [
    {kind: 'unicode', codeUnit, up: false},
    {kind: 'unicode', codeUnit, up: true}
  ])

const holding = (keys: readonly number[], inner: SendInputEvent[]): SendInputEvent[] => [
  ...keys.map((virtualKey): SendInputEvent => ({kind: 'key', virtualKey, up: false})),
  ...inner,
  ...[...keys].reverse().map((virtualKey): SendInputEvent => ({kind: 'key', virtualKey, up: true}))
]

function heldDown(modifiers: readonly string[], inner: SendInputEvent[]): SendInputEvent[] | undefined {
  const keys = modifiers.map(modifier => lookup(MODIFIERS, modifier))
  const known = keys.filter((key): key is number => key !== undefined)
  return known.length === keys.length ? holding(known, inner) : undefined
}

function chordKey(character: string): number | undefined {
  const named = character === '\n' ? VK_RETURN : lookup(NAMED_KEYS, character)
  if (named !== undefined) return named
  const fKey = F_KEY.exec(character)
  if (fKey !== null) return F1 + Number(fKey[1]) - 1
  if (/^[A-Za-z0-9]$/.test(character)) return character.toUpperCase().charCodeAt(0)
  return lookup(PUNCTUATION_KEYS, character)
}

function keyEvents(key: string): SendInputEvent[] | undefined {
  const parts = key.split(/\+(?!$)/)
  const last = parts.at(-1) ?? ''
  const modifiers = parts.slice(0, -1)
  if (hasUntypeableControl(last)) return undefined
  if (modifiers.length === 0 && lookup(NAMED_KEYS, last) === undefined && last !== '\n' && [...last].length === 1) return typeCodeUnits(last)
  const virtualKey = chordKey(last)
  return virtualKey === undefined ? undefined : heldDown(modifiers, press(virtualKey))
}

const typing = (text: string): SendInputEvent[] => text.split('\n').flatMap((line, index) => [...(index > 0 ? press(VK_RETURN) : []), ...typeCodeUnits(line)])

// Pixel 0 maps to 0 and the last pixel, size - 1, maps to 65535, the lower-right corner in the MOUSEINPUT docs.
const toAbsolute = (value: number, size: number): number => Math.min(ABSOLUTE_MAX, Math.max(0, Math.floor((value * ABSOLUTE_MAX) / Math.max(1, size - 1))))

function absolutePoint(point: Point, screen: Screen): {x: number; y: number} | undefined {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return undefined
  return {x: toAbsolute(point.x, screen.width), y: toAbsolute(point.y, screen.height)}
}

function clickAt(point: Point, screen: Screen, button: 'left' | 'right', count: number): SendInputEvent[] | undefined {
  const at = absolutePoint(point, screen)
  if (at === undefined) return undefined
  const down: MouseFlag = button === 'left' ? 'left-down' : 'right-down'
  const up: MouseFlag = button === 'left' ? 'left-up' : 'right-up'
  const pair: SendInputEvent[] = [
    {kind: 'mouse', ...at, flags: [down, 'absolute']},
    {kind: 'mouse', ...at, flags: [up, 'absolute']}
  ]
  return [{kind: 'mouse', ...at, flags: ['move', 'absolute']}, ...Array.from({length: count}, () => pair).flat()]
}

// mac selects the field's text after the click too, so the typed text replaces it.
function selectAllAt(field: Point, screen: Screen): SendInputEvent[] | undefined {
  const click = clickAt(field, screen, 'left', 1)
  return click && [...click, ...holding([VK_CONTROL], press(VK_A))]
}

function dragEvents(from: Point, to: Point, steps: number, screen: Screen): SendInputEvent[] | undefined {
  const start = absolutePoint(from, screen)
  const points = dragPath(from, to, steps).map(point => absolutePoint(point, screen))
  const end = points.at(-1)
  if (start === undefined || end === undefined || points.includes(undefined)) return undefined
  const moves = points.flatMap((point): SendInputEvent[] => (point === undefined ? [] : [{kind: 'mouse', ...point, flags: ['move', 'absolute']}, {kind: 'pause', ms: DRAG_STEP_MS}]))
  return [
    {kind: 'mouse', ...start, flags: ['move', 'absolute']},
    {kind: 'mouse', ...start, flags: ['left-down', 'absolute']},
    {kind: 'pause', ms: DRAG_HOLD_MS},
    ...moves,
    {kind: 'mouse', ...end, flags: ['left-up', 'absolute']}
  ]
}

// Returns undefined for an action the guest cannot send, as mac cliclickPlan does, so the caller reports it before any input.
export function sendInputEvents(action: OsAction, screen: Screen): SendInputEvent[] | undefined {
  switch (action.kind) {
    case 'move': {
      const at = absolutePoint(action.point, screen)
      return at && [{kind: 'mouse', ...at, flags: ['move', 'absolute']}]
    }
    case 'click': {
      const click = clickAt(action.point, screen, action.button, action.double ? 2 : 1)
      if (click === undefined) return undefined
      const [move, ...presses] = click
      const held = heldDown(action.modifiers, presses)
      return move && held && [move, ...held]
    }
    case 'key':
      return keyEvents(action.key)
    case 'drag':
      return dragEvents(action.from, action.to, action.steps, screen)
    case 'type': {
      if (hasUntypeableControl(action.text)) return undefined
      const selectField = action.field === undefined ? [] : selectAllAt(action.field, screen)
      return selectField && [...selectField, ...typing(action.text), ...(action.submit ? press(VK_RETURN) : [])]
    }
  }
}

const RELEASES: Readonly<Partial<Record<MouseFlag, MouseFlag>>> = {'left-down': 'left-up', 'right-down': 'right-up'}

type Held = {id: string; release: InputEvent}

function heldAfter(held: readonly Held[], event: InputEvent): Held[] {
  if (event.kind === 'mouse') {
    const pressed = event.flags.flatMap((flag): Held[] => {
      const up = RELEASES[flag]
      return up === undefined ? [] : [{id: `mouse:${up}`, release: {kind: 'mouse', x: event.x, y: event.y, flags: [up, 'absolute']}}]
    })
    const released = new Set(event.flags.map(flag => `mouse:${flag}`))
    return [...held.filter(entry => !released.has(entry.id)), ...pressed]
  }
  const id = event.kind === 'key' ? `key:${event.virtualKey}` : `unicode:${event.codeUnit}`
  const rest = held.filter(entry => entry.id !== id)
  return event.up ? rest : [...rest, {id, release: {...event, up: true}}]
}

// When SendInput inserts only part of a batch, a modifier or button can stay down for the next input, human or automated.
// Returns the events that release, in reverse order, everything the inserted prefix pressed and did not release.
export function releaseHeld(events: readonly InputEvent[], inserted: number): InputEvent[] {
  const held = events.slice(0, inserted).reduce<Held[]>(heldAfter, [])
  return held.map(entry => entry.release).reverse()
}

export const isInput = (event: SendInputEvent): event is InputEvent => event.kind !== 'pause'

export type PacedSystem = {send: (events: readonly InputEvent[]) => number; sleep: (ms: number) => void}

// Sends each run of input events in one SendInput call and sleeps on each pause. Stops at the first short call.
// Returns how many input events SendInput inserted, in order.
export function sendPaced(system: PacedSystem, events: readonly SendInputEvent[]): number {
  const segments = events.reduce<(InputEvent[] | PauseEvent)[]>((runs, event) => {
    const last = runs.at(-1)
    if (!isInput(event)) return [...runs, event]
    return Array.isArray(last) ? [...runs.slice(0, -1), [...last, event]] : [...runs, [event]]
  }, [])
  return sendSegments(system, segments)
}

function sendSegments(system: PacedSystem, segments: readonly (InputEvent[] | PauseEvent)[]): number {
  const [segment, ...rest] = segments
  if (segment === undefined) return 0
  if (!Array.isArray(segment)) {
    system.sleep(segment.ms)
    return sendSegments(system, rest)
  }
  const inserted = system.send(segment)
  return inserted < segment.length ? inserted : inserted + sendSegments(system, rest)
}

// The x64 INPUT layout: a 4-byte type, 4 bytes of padding, then the union at offset 8. MOUSEINPUT (32 bytes) sizes the union.
export const INPUT_BYTES = 40
const INPUT_MOUSE = 0
const INPUT_KEYBOARD = 1
const UNION_OFFSET = 8
const MOUSE_FLAG_BITS: Readonly<Record<MouseFlag, number>> = {move: 0x1, 'left-down': 0x2, 'left-up': 0x4, 'right-down': 0x8, 'right-up': 0x10, absolute: 0x8000}
const KEYEVENTF_EXTENDEDKEY = 0x1
const KEYEVENTF_KEYUP = 0x2
const KEYEVENTF_UNICODE = 0x4

function packOne(view: DataView, base: number, event: InputEvent): void {
  const union = base + UNION_OFFSET
  const up = event.kind !== 'mouse' && event.up ? KEYEVENTF_KEYUP : 0
  switch (event.kind) {
    case 'mouse':
      view.setUint32(base, INPUT_MOUSE, true)
      view.setInt32(union, event.x, true)
      view.setInt32(union + 4, event.y, true)
      view.setUint32(union + 12, event.flags.reduce((bits, flag) => bits | MOUSE_FLAG_BITS[flag], 0), true)
      return
    case 'key':
      view.setUint32(base, INPUT_KEYBOARD, true)
      view.setUint16(union, event.virtualKey, true)
      view.setUint32(union + 4, up | (EXTENDED_KEYS.has(event.virtualKey) ? KEYEVENTF_EXTENDEDKEY : 0), true)
      return
    case 'unicode':
      view.setUint32(base, INPUT_KEYBOARD, true)
      view.setUint16(union + 2, event.codeUnit, true)
      view.setUint32(union + 4, up | KEYEVENTF_UNICODE, true)
      return
  }
}

export function packInputs(events: readonly InputEvent[]): Uint8Array {
  const bytes = new Uint8Array(events.length * INPUT_BYTES)
  const view = new DataView(bytes.buffer)
  events.forEach((event, index) => packOne(view, index * INPUT_BYTES, event))
  return bytes
}

// One JSON object per line each way: the guest's hello with its screen, the host's events, and the guest's reply.
// A guest that cannot act sends {error} in place of the hello or the reply.
type Parsed<Value> = ({ok: true} & Value) | {ok: false; reason: string}

const wholePositive = z.number().int().positive()
const helloSchema = z.union([z.object({screen: z.object({width: wholePositive, height: wholePositive})}), z.object({error: z.string()})])
const absolute = z.number().int().min(0).max(ABSOLUTE_MAX)
const eventSchema = z.discriminatedUnion('kind', [
  // A mouse event without the absolute flag is a relative move of up to 65535 pixels, so the guest refuses it.
  z.object({
    kind: z.literal('mouse'),
    x: absolute,
    y: absolute,
    flags: z.array(z.enum(['move', 'absolute', 'left-down', 'left-up', 'right-down', 'right-up'])).refine(flags => flags.includes('absolute'), 'a mouse event needs the absolute flag')
  }),
  z.object({kind: z.literal('key'), virtualKey: z.number().int().min(1).max(0xfe), up: z.boolean()}),
  z.object({kind: z.literal('unicode'), codeUnit: z.number().int().min(0).max(0xffff), up: z.boolean()}),
  z.object({kind: z.literal('pause'), ms: z.number().int().min(1).max(MAX_PAUSE_MS)})
])
const eventsSchema = z.object({events: z.array(eventSchema)})
const replySchema = z.union([z.object({actedAt: z.number().finite()}), z.object({error: z.string()})])

function parseLine<Schema extends z.ZodTypeAny>(schema: Schema, line: string, what: string): {ok: true; value: z.infer<Schema>} | {ok: false; reason: string} {
  const shown = line.length > 200 ? `${line.slice(0, 200)}...` : line
  try {
    const parsed = schema.safeParse(JSON.parse(line))
    return parsed.success ? {ok: true, value: parsed.data} : {ok: false, reason: `malformed ${what}: ${shown}`}
  } catch {
    return {ok: false, reason: `malformed ${what}: ${shown}`}
  }
}

export const helloLine = (screen: Screen): string => `${JSON.stringify({screen})}\n`

export function parseHello(line: string): Parsed<{screen: Screen}> {
  const parsed = parseLine(helloSchema, line, 'input hello')
  if (!parsed.ok) return parsed
  return 'screen' in parsed.value ? {ok: true, screen: parsed.value.screen} : {ok: false, reason: parsed.value.error}
}

export const eventsLine = (events: readonly SendInputEvent[]): string => `${JSON.stringify({events})}\n`

export function parseEventsLine(line: string): Parsed<{events: SendInputEvent[]}> {
  const parsed = parseLine(eventsSchema, line, 'input events')
  return parsed.ok ? {ok: true, events: parsed.value.events} : parsed
}

export const actedLine = (actedAt: number): string => `${JSON.stringify({actedAt})}\n`
export const failedLine = (reason: string): string => `${JSON.stringify({error: reason})}\n`

export function parseReply(line: string): Parsed<{actedAt: number}> {
  const parsed = parseLine(replySchema, line, 'input reply')
  if (!parsed.ok) return parsed
  return 'actedAt' in parsed.value ? {ok: true, actedAt: parsed.value.actedAt} : {ok: false, reason: parsed.value.error}
}
