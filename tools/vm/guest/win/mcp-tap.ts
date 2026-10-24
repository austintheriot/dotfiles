import {z} from 'zod'
import type {TimelineEvent} from '../../video/core'
import {eventFor, parseProbe, probeTargets, PROBE_FUNCTION, type Probe} from '../../video/timeline'

// The Windows twin of the logging half of video/proxy.ts. It sits between the MCP client and Playwright MCP in the guest,
// reads the guest clock, and marks each browser input on the recorder's timeline. Every input here goes through CDP, so
// click, type, and key marks carry synthetic, as the mac proxy flags CDP input.

// now reads the clock that the recorder stamps its segments with, in seconds. mark returns undefined when the recorder kept
// the event, or the reason it did not.
export type McpLog = {
  recording: () => boolean
  now: () => number
  mark: (event: TimelineEvent) => Promise<string | undefined>
}

export type McpTapDeps = {
  log: McpLog
  toServer: (line: string) => void
  sleep: (ms: number) => Promise<void>
  warn: (line: string) => void
  // Part of every probe id, so a client cannot send an id that a probe reply would answer.
  probeNonce: string
}

// fromServer returns the line for the client, or undefined for a probe reply that only the tap reads.
export type McpTap = {
  fromClient: (line: string) => Promise<void>
  fromServer: (line: string) => string | undefined
  drained: () => Promise<void>
}

export const PROBE_ID_PREFIX = 'qa-video-probe-'
export const MAX_PENDING_INPUTS = 256
const PROBE_TIMEOUT_MS = 5000
const CDP_INPUT_KINDS: ReadonlySet<TimelineEvent['kind']> = new Set(['click', 'type', 'key'])

const RequestId = z.union([z.string(), z.number()])
const Message = z.object({id: RequestId.optional(), method: z.string().optional(), params: z.object({name: z.unknown(), arguments: z.unknown()}).partial().optional(), result: z.unknown()}).passthrough()
type Message = z.infer<typeof Message>
const ToolResult = z.object({content: z.array(z.object({text: z.unknown()}).passthrough()).optional(), isError: z.boolean().optional()}).passthrough()
const Args = z.record(z.unknown())

type ToolCall = {id: string | number; tool: string; args: Record<string, unknown>}
type PendingInput = {tool: string; args: Record<string, unknown>; probes: Array<Probe | undefined>; at: number}

function parseMessage(line: string): Message | undefined {
  try {
    const parsed = Message.safeParse(JSON.parse(line))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function toolCallOf(message: Message): ToolCall | undefined {
  const args = Args.safeParse(message.params?.arguments)
  const tool = message.params?.name
  if (message.method !== 'tools/call' || message.id === undefined || typeof tool !== 'string' || !args.success) return undefined
  return {id: message.id, tool, args: args.data}
}

function resultText(message: Message): string | undefined {
  const result = ToolResult.safeParse(message.result)
  if (!result.success || result.data.isError === true) return undefined
  const text = result.data.content?.[0]?.text
  return typeof text === 'string' ? text : undefined
}

export function createMcpTap(deps: McpTapDeps): McpTap {
  const probeReplies = new Map<string, (message: Message | undefined) => void>()
  const pendingInputs = new Map<string | number, PendingInput>()
  const counter = {probes: 0}
  const marks: {tail: Promise<void>} = {tail: Promise.resolve()}

  const probe = async (target: string): Promise<Probe | undefined> => {
    counter.probes += 1
    const id = `${PROBE_ID_PREFIX}${deps.probeNonce}-${counter.probes}`
    const reply = new Promise<Message | undefined>(resolve => {
      probeReplies.set(id, resolve)
      void deps.sleep(PROBE_TIMEOUT_MS).then(() => resolve(undefined))
    })
    deps.toServer(JSON.stringify({jsonrpc: '2.0', id, method: 'tools/call', params: {name: 'browser_evaluate', arguments: {target, function: PROBE_FUNCTION}}}))
    const message = await reply
    probeReplies.delete(id)
    const text = message === undefined ? undefined : resultText(message)
    return text === undefined ? undefined : parseProbe(text)
  }

  const measure = async (call: ToolCall): Promise<Array<Probe | undefined>> => {
    const probes: Array<Probe | undefined> = []
    for (const target of probeTargets(call.tool, call.args)) probes.push(await probe(target))
    return probes
  }

  const warnMark = (tool: string, reason: unknown) => deps.warn(`vm-session: could not mark ${tool}: ${String(reason)}`)

  // A probe reply is page data, so an event that cannot be built from it leaves the call unmarked and never ends the tap.
  const eventOf = (pending: PendingInput, endAt: number): TimelineEvent | undefined => {
    try {
      return eventFor(pending.tool, pending.args, pending.probes, {at: pending.at, endAt})
    } catch (error) {
      warnMark(pending.tool, error)
      return undefined
    }
  }

  const remember = (id: string | number, pending: PendingInput) => {
    pendingInputs.set(id, pending)
    if (pendingInputs.size <= MAX_PENDING_INPUTS) return
    const [oldest] = pendingInputs.keys()
    if (oldest === undefined) return
    pendingInputs.delete(oldest)
    deps.warn(`vm-session: no reply to ${MAX_PENDING_INPUTS} browser calls, so the call with id ${oldest} will not be marked`)
  }

  const mark = (pending: PendingInput, endAt: number) => {
    const event = eventOf(pending, endAt)
    if (event === undefined) return
    const marked = CDP_INPUT_KINDS.has(event.kind) ? {...event, synthetic: true} : event
    marks.tail = marks.tail
      .then(() => deps.log.mark(marked))
      .then(
        reason => (reason === undefined ? undefined : warnMark(pending.tool, reason)),
        (error: unknown) => warnMark(pending.tool, error)
      )
  }

  return {
    async fromClient(line) {
      const message = parseMessage(line)
      const call = message === undefined ? undefined : toolCallOf(message)
      if (call !== undefined && deps.log.recording()) {
        try {
          remember(call.id, {tool: call.tool, args: call.args, probes: await measure(call), at: deps.log.now()})
        } catch (error) {
          deps.warn(`vm-session: could not measure the target of ${call.tool}, so it is not marked: ${String(error)}`)
        }
      }
      deps.toServer(line)
    },
    fromServer(line) {
      const message = parseMessage(line)
      const id = message?.id
      const probeReply = typeof id === 'string' ? probeReplies.get(id) : undefined
      if (probeReply !== undefined) {
        probeReply(message)
        return undefined
      }
      const pending = id === undefined ? undefined : pendingInputs.get(id)
      if (id !== undefined && pending !== undefined) {
        pendingInputs.delete(id)
        mark(pending, deps.log.now())
      }
      return line
    },
    drained: () => marks.tail
  }
}
