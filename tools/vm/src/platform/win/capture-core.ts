import {z} from 'zod'
import type {TimelineEvent} from '../../../video/core'

// Task 17 installs the pinned ffmpeg here. The build needs ddagrab (ffmpeg 6.0 or later), gdigrab, libx264, matroska, and pgm.
export const GUEST_FFMPEG_PATH = 'C:\\ProgramData\\vm\\ffmpeg.exe'

export const CAPTURE_SOURCES = ['ddagrab', 'gdigrab'] as const
export type CaptureSource = (typeof CAPTURE_SOURCES)[number]
export type CaptureAttempt = {source: CaptureSource; firstFrame: boolean; error?: string}
export type GiveUp = {kind: 'give-up'; reason: string}

// A source that failed once is not tried again, so a recorder that walks this list always ends.
export function nextCaptureSource(attempts: readonly CaptureAttempt[]): CaptureSource | GiveUp {
  const last = attempts.at(-1)
  if (last?.firstFrame === true) return last.source
  const failed = new Set(attempts.filter(attempt => !attempt.firstFrame).map(attempt => attempt.source))
  const untried = CAPTURE_SOURCES.find(source => !failed.has(source))
  if (untried !== undefined) return untried
  const reasons = attempts.filter(attempt => !attempt.firstFrame).map(attempt => `${attempt.source}: ${attempt.error ?? 'no first frame'}`)
  return {kind: 'give-up', reason: `no capture source gave a first frame (${reasons.join('; ')})`}
}

export const MAX_CLOCK_OFFSET_MS = 1000

export type CaptureStart = {kind: 'start'} | {kind: 'wake-first'} | {kind: 'refuse'; reason: string}

// The guest stamps every timeline mark with its own clock, so a clock far off the host moves marks off the video.
export function captureStart(input: {displayAwake: boolean; clockOffsetMs: number}): CaptureStart {
  if (!(Math.abs(input.clockOffsetMs) <= MAX_CLOCK_OFFSET_MS)) {
    return {kind: 'refuse', reason: `the guest clock is ${Math.round(input.clockOffsetMs)} ms off the host, and a recording needs it within ${MAX_CLOCK_OFFSET_MS} ms, so the input marks would miss the video`}
  }
  return input.displayAwake ? {kind: 'start'} : {kind: 'wake-first'}
}

export type FrameStats = {width: number; height: number; litFraction: number}
export type FrameSample = FrameStats & {atMs: number}

// 16 is black in limited-range video. Task 2 saw an almost fully black capture about 21 s after a resume.
export const BLACK_LUMA = 16
export const LIT_FRACTION_MIN = 0.02

export const isLit = (stats: FrameStats): boolean => stats.litFraction >= LIT_FRACTION_MIN
export const sameSize = (left: {width: number; height: number}, right: {width: number; height: number}): boolean => left.width === right.width && left.height === right.height
const sizeText = (stats: FrameStats) => `${stats.width}x${stats.height}`
const litPercent = (stats: FrameStats) => Math.round(stats.litFraction * 1000) / 10

export type DisplayState = {kind: 'settled'; width: number; height: number} | {kind: 'dark'; reason: string} | {kind: 'settling'; reason: string}

// Task 2 saw the display change mode after a resume (1280x960, then 2548x2726), so one lit frame proves nothing:
// the capture size must hold, and every frame must stay lit, for settleMs.
export function displayState(samples: readonly FrameSample[], settleMs: number): DisplayState {
  const last = samples.at(-1)
  if (last === undefined) return {kind: 'settling', reason: 'no capture yet'}
  if (!isLit(last)) return {kind: 'dark', reason: `the capture is black (${litPercent(last)} % of pixels lit)`}
  const breaksFromEnd = [...samples].reverse().findIndex(sample => !isLit(sample) || !sameSize(sample, last))
  const runStart = breaksFromEnd === -1 ? 0 : samples.length - breaksFromEnd
  const first = samples[runStart] ?? last
  const heldMs = last.atMs - first.atMs
  if (samples.length - runStart >= 2 && heldMs >= settleMs) return {kind: 'settled', width: last.width, height: last.height}
  const before = samples[runStart - 1]
  if (before === undefined) return {kind: 'settling', reason: `the capture has been ${sizeText(last)} for ${heldMs} ms`}
  if (!isLit(before)) return {kind: 'settling', reason: `the display lit up ${heldMs} ms ago`}
  return {kind: 'settling', reason: `the capture size changed from ${sizeText(before)} to ${sizeText(last)}`}
}

// The wake is one left Shift press. Windows offers Sticky Keys after five quick Shift presses, so the wakes stay few and spaced.
export type StartPolicy = {settleMs: number; deadlineMs: number; maxWakes: number; wakeGapMs: number}
export const START_POLICY: StartPolicy = {settleMs: 3000, deadlineMs: 60_000, maxWakes: 3, wakeGapMs: 5000}

export type StartFacts = {samples: readonly FrameSample[]; clockOffsetMs: number; startedAtMs: number; nowMs: number; wakesAtMs: readonly number[]}
export type StartStep = {kind: 'start'; width: number; height: number} | {kind: 'wake'} | {kind: 'wait'; reason: string} | {kind: 'refuse'; reason: string}

export function startStep(facts: StartFacts, policy: StartPolicy = START_POLICY): StartStep {
  const display = displayState(facts.samples, policy.settleMs)
  const decision = captureStart({displayAwake: display.kind !== 'dark', clockOffsetMs: facts.clockOffsetMs})
  if (decision.kind === 'refuse') return decision
  if (display.kind === 'settled') return {kind: 'start', width: display.width, height: display.height}
  if (facts.nowMs - facts.startedAtMs >= policy.deadlineMs) return {kind: 'refuse', reason: `the display did not settle within ${policy.deadlineMs / 1000} s: ${display.reason}`}
  const lastWake = facts.wakesAtMs.at(-1)
  const mayWake = facts.wakesAtMs.length < policy.maxWakes && (lastWake === undefined || facts.nowMs - lastWake >= policy.wakeGapMs)
  if (decision.kind === 'wake-first' && mayWake) return {kind: 'wake'}
  return {kind: 'wait', reason: display.reason}
}

const ASCII_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c])

type HeaderScan = {tokens: string[]; dataAt: number}

function scanPgmHeader(bytes: Uint8Array): HeaderScan | undefined {
  const tokens: string[] = []
  for (let i = 0; i < bytes.length && tokens.length < 4; ) {
    const byte = bytes[i] ?? 0
    if (ASCII_SPACE.has(byte)) {
      i += 1
      continue
    }
    const start = i
    while (i < bytes.length && !ASCII_SPACE.has(bytes[i] ?? 0)) i += 1
    tokens.push(new TextDecoder().decode(bytes.subarray(start, i)))
    if (tokens.length === 4) return {tokens, dataAt: i + 1}
  }
  return undefined
}

const POSITIVE_INTEGER = /^[1-9]\d{0,5}$/

export type PgmResult = {ok: true; stats: FrameStats} | {ok: false; reason: string}

// ffmpeg writes the probe frame as a binary 8-bit PGM: "P5", width, height, maxval, one whitespace byte, then the pixels.
export function pgmStats(bytes: Uint8Array): PgmResult {
  const header = scanPgmHeader(bytes)
  const [magic, widthText = '', heightText = '', maxText = ''] = header?.tokens ?? []
  if (header === undefined || magic !== 'P5' || !POSITIVE_INTEGER.test(widthText) || !POSITIVE_INTEGER.test(heightText) || !POSITIVE_INTEGER.test(maxText)) {
    return {ok: false, reason: 'the frame is not a PGM image'}
  }
  const width = Number(widthText)
  const height = Number(heightText)
  const maxValue = Number(maxText)
  if (maxValue > 255) return {ok: false, reason: 'the frame has 16-bit pixels'}
  const pixels = bytes.subarray(header.dataAt, header.dataAt + width * height)
  if (pixels.length < width * height) return {ok: false, reason: `the ${width}x${height} frame has ${pixels.length} of ${width * height} pixel bytes`}
  const blackLevel = (BLACK_LUMA * maxValue) / 255
  const lit = pixels.reduce((count, pixel) => (pixel > blackLevel ? count + 1 : count), 0)
  return {ok: true, stats: {width, height, litFraction: lit / (width * height)}}
}

const FRAME_LINE = /^frame=(\d+)\s*$/gm

// ffmpeg -progress writes key=value lines in blocks. frame= counts the frames written so far.
export const progressFrames = (text: string): number => Math.max(0, ...[...text.matchAll(FRAME_LINE)].map(match => Number(match[1])))

const QUIET = ['-nostats', '-hide_banner', '-loglevel', 'warning', '-y']
const PROBE_FPS = 5
// The mac screencapture has no rate setting. The spike measured ddagrab at 14.6 fps with 15 requested.
export const RECORD_FPS = 15

const sourceInput = (source: CaptureSource, fps: number): string[] =>
  source === 'ddagrab' ? ['-f', 'lavfi', '-i', `ddagrab=framerate=${fps},hwdownload,format=bgra`] : ['-f', 'gdigrab', '-framerate', `${fps}`, '-i', 'desktop']

// The first frames of a fresh capture can predate the first desktop image, so the probe keeps the third frame.
export const probeArgv = (source: CaptureSource): string[] => [...QUIET, ...sourceInput(source, PROBE_FPS), '-vf', 'trim=start_frame=2,format=gray', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'pgm', 'pipe:1']

// Short clusters and a flush per packet keep a segment playable up to its last second when the recorder dies.
// The frame counts on stdout tell the recorder when the first frame is in the file.
export const recordArgv = (source: CaptureSource, movie: string): string[] => [
  ...QUIET,
  '-progress',
  'pipe:1',
  '-stats_period',
  '0.25',
  ...sourceInput(source, RECORD_FPS),
  '-vf',
  'pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p',
  '-c:v',
  'libx264',
  '-preset',
  'ultrafast',
  '-tune',
  'zerolatency',
  '-g',
  `${RECORD_FPS}`,
  '-flush_packets',
  '1',
  '-cluster_time_limit',
  '1000',
  '-f',
  'matroska',
  movie
]

export const segmentName = (index: number): string => `segment-${index}.mkv`
// The mac recorder saves the log of each capture stop it did not ask for under this name.
export const stopLogName = (index: number): string => `stop-${index}.log`
export const KEPT_SOURCE_NAME = /^(recording\.json|timeline\.jsonl|segment-[1-9]\d*\.mkv|stop-[1-9]\d*\.log)$/

export type GuestTimeouts = {
  probeMs: number
  firstFrameMs: number
  stopMs: number
  killGraceMs: number
  ownerConnectMs: number
  restartFirstMs: number
  restartMaxMs: number
}
// firstFrameMs matches the mac recorder's FIRST_FRAME_TIMEOUT_MS. stopMs gives ffmpeg time to finish the Matroska file after q.
export const GUEST_TIMEOUTS: GuestTimeouts = {probeMs: 10_000, firstFrameMs: 20_000, stopMs: 30_000, killGraceMs: 5000, ownerConnectMs: 10_000, restartFirstMs: 1000, restartMaxMs: 30_000}
export const BOUND_MARGIN_MS = 5000
const MIN_COPY_BYTES_PER_MS = 10_000

export type BoundsByRequest = {probe: number; start: number; stop: number; owner: number; discard: number; collect: (bytes: number) => number}
export type RecorderBounds = {
  probeWorkMs: number
  beginMs: number
  endMs: number
  startWorkMs: number
  ownerReplyMs: number
  ownerIdleMs: number
  client: BoundsByRequest
  host: BoundsByRequest
}

// Every outer bound is the sum of the inner bounds plus a margin, so an inner timeout always reports before an outer one.
// The owner serves one request at a time, so a request can wait behind one capture step (a restart or a resume) before its own.
export function recorderBounds(timeouts: GuestTimeouts, launchMs: number): RecorderBounds {
  const sources = CAPTURE_SOURCES.length
  const probeWorkMs = sources * (timeouts.probeMs + timeouts.killGraceMs)
  const beginMs = sources * (timeouts.firstFrameMs + timeouts.killGraceMs)
  const endMs = timeouts.stopMs + timeouts.killGraceMs
  const startWorkMs = probeWorkMs + beginMs + BOUND_MARGIN_MS
  const ownerReplyMs = 2 * Math.max(beginMs, endMs) + BOUND_MARGIN_MS
  const collect = (bytes: number) => BOUND_MARGIN_MS + Math.ceil(bytes / MIN_COPY_BYTES_PER_MS)
  const client: BoundsByRequest = {
    probe: probeWorkMs + BOUND_MARGIN_MS,
    start: timeouts.ownerConnectMs + startWorkMs + BOUND_MARGIN_MS,
    stop: timeouts.ownerConnectMs + ownerReplyMs + endMs + BOUND_MARGIN_MS,
    owner: timeouts.ownerConnectMs + ownerReplyMs + BOUND_MARGIN_MS,
    discard: BOUND_MARGIN_MS,
    collect
  }
  const hosted = (ms: number) => ms + launchMs + BOUND_MARGIN_MS
  const host: BoundsByRequest = {
    probe: hosted(client.probe),
    start: hosted(client.start),
    stop: hosted(client.stop),
    owner: hosted(client.owner),
    discard: hosted(client.discard),
    collect: bytes => hosted(collect(bytes))
  }
  return {probeWorkMs, beginMs, endMs, startWorkMs, ownerReplyMs, ownerIdleMs: launchMs + timeouts.ownerConnectMs + BOUND_MARGIN_MS, client, host}
}

export const restartDelayMs = (attempt: number, timeouts: GuestTimeouts): number => Math.min(timeouts.restartFirstMs * 2 ** attempt, timeouts.restartMaxMs)

export type CaptureEnd = {movie: string; endedAt: number; code: number | null; restartedAt?: number}

export function restartSummary(ends: readonly CaptureEnd[], stoppedAt: number): string {
  if (ends.length === 0) return ''
  const restarts = ends.filter(end => end.restartedAt !== undefined).length
  const gaps = ends.map(end => (end.restartedAt === undefined ? `${(stoppedAt - end.endedAt).toFixed(1)} s until stop` : `${(end.restartedAt - end.endedAt).toFixed(1)} s`))
  return `ffmpeg stopped the capture ${ends.length} time(s) without a request; the recorder restarted it ${restarts} time(s). Capture gaps: ${gaps.join(', ')}`
}

const Size = z.object({width: z.number().int().positive(), height: z.number().int().positive()})
const Stats = Size.extend({litFraction: z.number().min(0).max(1)})

const EVENT_TEXT_MAX = 200
const Finite = z.number().finite()
const TimelineEventShape = z
  .object({
    kind: z.enum(['click', 'type', 'key', 'navigate', 'note', 'pause']),
    at: Finite,
    endAt: Finite,
    label: z.string().max(EVENT_TEXT_MAX),
    text: z.string().max(EVENT_TEXT_MAX).optional(),
    keys: z.array(z.string().max(EVENT_TEXT_MAX)).max(16).optional(),
    point: z.object({x: Finite, y: Finite}).strict().optional(),
    synthetic: z.boolean().optional()
  })
  .strict()
  .refine(event => event.endAt >= event.at, {message: 'endAt is before at'})

// The event type video/proxy.ts appends on mac, so a Windows logging proxy can add click and type chips the same way.
export const TimelineEventSchema: z.ZodType<TimelineEvent, z.ZodTypeDef, unknown> = TimelineEventShape.transform((event): TimelineEvent => {
  const {text, keys, point, synthetic, ...required} = event
  return {...required, ...(text === undefined ? {} : {text}), ...(keys === undefined ? {} : {keys}), ...(point === undefined ? {} : {point}), ...(synthetic === undefined ? {} : {synthetic})}
})

const MarkRequest = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('key'), key: z.string()}),
  z.object({kind: z.literal('note'), text: z.string()}),
  z.object({kind: z.literal('event'), event: TimelineEventSchema})
])
export type MarkRequest = z.infer<typeof MarkRequest>

// A stop names its step when the host must not end another step's recording, as after a lost start reply.
// Each request reaches vm-recorder as JSON on stdin, so no step, caption, or mark text is ever in a command line.
export const RecorderRequest = z.discriminatedUnion('command', [
  z.object({command: z.literal('probe'), clockStamp: z.string()}),
  z.object({command: z.literal('start'), step: z.string(), caption: z.string(), expected: Size}),
  z.object({command: z.literal('stop'), step: z.string().optional()}),
  z.object({command: z.literal('collect'), outDir: z.string()}),
  z.object({command: z.literal('pause'), reason: z.string()}),
  z.object({command: z.literal('resume')}),
  z.object({command: z.literal('mark'), mark: MarkRequest}),
  z.object({command: z.literal('discard'), files: z.array(z.string())})
])
export type RecorderRequest = z.infer<typeof RecorderRequest>

const SourceFile = z.object({name: z.string().regex(KEPT_SOURCE_NAME), bytes: z.number().int().nonnegative()})
export type SourceFile = z.infer<typeof SourceFile>

// A stop refusal names its reason, so the host can tell what a cleanup stop found without reading the message text.
export const StopRefusal = z.enum(['no-recording', 'no-movie', 'paused', 'other-step'])
export type StopRefusal = z.infer<typeof StopRefusal>
export const RefusedReply = z.object({kind: z.literal('refused'), message: z.string(), reason: StopRefusal.optional()})

// probed carries guestMs, the guest clock just before vm-recorder writes the clock stamp file. The share stamps the host
// clock on that write, so the stamp's modification time gives the clock offset without a round trip.
export const RecorderReply = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('probed'), guestMs: z.number(), stats: Stats, source: z.enum(CAPTURE_SOURCES)}),
  z.object({kind: z.literal('unsettled'), stats: Stats}),
  z.object({kind: z.literal('done'), message: z.string()}),
  z.object({kind: z.literal('stopped'), message: z.string(), files: z.array(SourceFile), guestFiles: z.array(z.string())}),
  z.object({kind: z.literal('collected'), files: z.array(SourceFile)}),
  RefusedReply,
  z.object({kind: z.literal('failed'), message: z.string()})
])
export type RecorderReply = z.infer<typeof RecorderReply>
