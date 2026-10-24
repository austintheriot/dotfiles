import {expect, test} from 'bun:test'
import type {TimelineEvent} from '../../video/core'
import type {Probe} from '../../video/timeline'
import {createMcpTap, MAX_PENDING_INPUTS, PROBE_ID_PREFIX, type McpLog} from './mcp-tap'

const BUTTON: Probe = {
  x: 100,
  y: 200,
  width: 80,
  height: 30,
  screenX: 0,
  screenY: 0,
  outerWidth: 1280,
  outerHeight: 960,
  innerWidth: 1280,
  innerHeight: 880,
  fieldType: 'button',
  autocomplete: '',
  name: 'Save it',
  inFrame: false,
  visible: true
}

const resultLine = (id: unknown, text: string) => JSON.stringify({jsonrpc: '2.0', id, result: {content: [{type: 'text', text}]}})
const callLine = (id: number, name: string, args: object) => JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}})

function jsonOf(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

type WorldOptions = {recording?: boolean; probe?: Probe | Record<string, unknown> | 'silent'; mark?: (event: TimelineEvent) => string | undefined}

// The fake Playwright server answers each probe with the probe result text, as browser_evaluate does, and the clock moves
// one second per server reply, so a span shows when the tap read the clock.
function tapWorld(options: WorldOptions = {}) {
  const clock = {seconds: 1761200000}
  const state = {recording: options.recording ?? true}
  const toServer: string[] = []
  const toClient: string[] = []
  const marks: TimelineEvent[] = []
  const warnings: string[] = []
  const log: McpLog = {
    recording: () => state.recording,
    now: () => clock.seconds,
    mark: async event => {
      marks.push(event)
      return options.mark?.(event)
    }
  }
  const fromServer = (line: string) => {
    clock.seconds += 1
    const forwarded = tap.fromServer(line)
    if (forwarded !== undefined) toClient.push(forwarded)
  }
  const tap = createMcpTap({
    log,
    toServer: line => {
      toServer.push(line)
      const parsed = jsonOf(line)
      const id = typeof parsed === 'object' && parsed !== null && 'id' in parsed ? parsed.id : undefined
      if (line.includes('"browser_evaluate"') && options.probe !== 'silent') queueMicrotask(() => fromServer(resultLine(id, `### Result\n${JSON.stringify(options.probe ?? BUTTON)}\n`)))
    },
    // The probe bound passes at once only for a server that never answers probes, so an answered probe always wins.
    sleep: options.probe === 'silent' ? async () => {} : () => new Promise<void>(() => {}),
    warn: line => void warnings.push(line),
    probeNonce: 'n0nce'
  })
  return {tap, clock, state, toServer, toClient, marks, warnings, fromServer, client: (line: string) => tap.fromClient(line)}
}

test('a click while a step records is measured, forwarded, and marked with the span from the call to its reply', async () => {
  const world = tapWorld()

  await world.client(callLine(4, 'browser_click', {target: 'button', element: 'Save'}))
  world.fromServer(resultLine(4, 'clicked'))
  await world.tap.drained()

  expect(world.toServer.at(-1)).toBe(callLine(4, 'browser_click', {target: 'button', element: 'Save'}))
  expect(world.toClient).toEqual([resultLine(4, 'clicked')])
  expect(world.marks).toEqual([expect.objectContaining({kind: 'click', text: 'Save it', synthetic: true, at: 1761200001, endAt: 1761200002})])
  expect(world.marks[0]?.point).toBeDefined()
})

test('the probe replies never reach the client', async () => {
  const world = tapWorld()

  await world.client(callLine(5, 'browser_type', {target: 'input', text: 'hello'}))
  world.fromServer(resultLine(5, 'typed'))

  expect(world.toServer.filter(line => line.includes(PROBE_ID_PREFIX))).toHaveLength(1)
  expect(world.toClient).toEqual([resultLine(5, 'typed')])
})

test('no step records, so the call goes through unmeasured and nothing is marked', async () => {
  const world = tapWorld({recording: false})

  await world.client(callLine(6, 'browser_click', {target: 'button'}))
  world.fromServer(resultLine(6, 'clicked'))
  await world.tap.drained()

  expect(world.toServer).toEqual([callLine(6, 'browser_click', {target: 'button'})])
  expect(world.marks).toEqual([])
})

test('a probe that never answers still forwards the call after the probe bound, and the mark has no point', async () => {
  const world = tapWorld({probe: 'silent'})

  await world.client(callLine(7, 'browser_click', {target: 'button'}))
  world.fromServer(resultLine(7, 'clicked'))
  await world.tap.drained()

  expect(world.toServer.at(-1)).toBe(callLine(7, 'browser_click', {target: 'button'}))
  expect(world.marks.map(event => [event.kind, event.point])).toEqual([['click', undefined]])
})

test('a line that is not JSON and a notification pass through unchanged both ways', async () => {
  const world = tapWorld()

  await world.client('not json')
  await world.client(JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'}))
  world.fromServer('PLAIN')

  expect(world.toServer).toEqual(['not json', JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})])
  expect(world.toClient).toEqual(['PLAIN'])
})

test('a mark the recorder refuses goes to the warn channel, and the reply still reaches the client', async () => {
  const world = tapWorld({mark: () => 'the recording is paused, so the mark was not logged'})

  await world.client(callLine(8, 'browser_press_key', {key: 'Enter'}))
  world.fromServer(resultLine(8, 'pressed'))
  await world.tap.drained()

  expect(world.toClient).toEqual([resultLine(8, 'pressed')])
  expect(world.warnings).toEqual(['vm-session: could not mark browser_press_key: the recording is paused, so the mark was not logged'])
})

test('a client request whose id looks like a probe id still gets its reply, and no probe reads it', async () => {
  const world = tapWorld()
  const clientId = `${PROBE_ID_PREFIX}1`
  const call = JSON.stringify({jsonrpc: '2.0', id: clientId, method: 'tools/call', params: {name: 'browser_click', arguments: {target: 'button'}}})

  await world.client(call)
  world.fromServer(resultLine(clientId, 'clicked'))
  await world.tap.drained()

  expect(world.toClient).toEqual([resultLine(clientId, 'clicked')])
  expect(world.marks.map(event => [event.kind, event.text])).toEqual([['click', 'Save it']])
})

test('calls the server never answers are dropped oldest first past the cap, with a warning', async () => {
  const world = tapWorld()

  for (const id of Array.from({length: MAX_PENDING_INPUTS + 1}, (_, index) => index + 1)) await world.client(callLine(id, 'browser_press_key', {key: 'Enter'}))
  world.fromServer(resultLine(1, 'late'))
  world.fromServer(resultLine(2, 'pressed'))
  await world.tap.drained()

  expect(world.warnings).toEqual([`vm-session: no reply to ${MAX_PENDING_INPUTS} browser calls, so the call with id 1 will not be marked`])
  expect(world.toClient).toEqual([resultLine(1, 'late'), resultLine(2, 'pressed')])
  expect(world.marks).toHaveLength(1)
})

test('a probe reply without the fields the event needs leaves the call unmarked, with a warning, and the reply still goes to the client', async () => {
  const world = tapWorld({probe: {x: 1, y: 2}})

  await world.client(callLine(9, 'browser_type', {target: 'input', text: 'hello'}))
  world.fromServer(resultLine(9, 'typed'))
  await world.tap.drained()

  expect(world.toClient).toEqual([resultLine(9, 'typed')])
  expect(world.marks).toEqual([])
  expect(world.warnings).toHaveLength(1)
  expect(world.warnings[0]).toStartWith('vm-session: could not mark browser_type: ')
})
