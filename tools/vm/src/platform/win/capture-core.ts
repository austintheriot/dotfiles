import {z} from 'zod'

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
const RECORD_FPS = 30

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
export const KEPT_SOURCE_NAME = /^(recording\.json|timeline\.jsonl|segment-[1-9]\d*\.mkv)$/

const Size = z.object({width: z.number().int().positive(), height: z.number().int().positive()})
const Stats = Size.extend({litFraction: z.number().min(0).max(1)})

export const RecorderRequest = z.discriminatedUnion('command', [
  z.object({command: z.literal('probe')}),
  z.object({command: z.literal('start'), step: z.string(), caption: z.string(), expected: Size}),
  z.object({command: z.literal('stop')}),
  z.object({command: z.literal('pause'), reason: z.string()}),
  z.object({command: z.literal('resume')}),
  z.object({command: z.literal('mark'), kind: z.enum(['key', 'note']), text: z.string()}),
  z.object({command: z.literal('discard'), files: z.array(z.string())})
])
export type RecorderRequest = z.infer<typeof RecorderRequest>

// probed and unsettled carry guestMs, the guest clock just before the reply write. The share stamps the host clock on that
// write, so the reply's modification time gives the clock offset without a round trip.
export const RecorderReply = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('probed'), guestMs: z.number(), stats: Stats, source: z.enum(CAPTURE_SOURCES)}),
  z.object({kind: z.literal('unsettled'), guestMs: z.number(), stats: Stats}),
  z.object({kind: z.literal('done'), message: z.string()}),
  z.object({
    kind: z.literal('stopped'),
    message: z.string(),
    files: z.array(z.object({name: z.string().regex(KEPT_SOURCE_NAME), bytes: z.number().int().nonnegative()})),
    guestFiles: z.array(z.string())
  }),
  z.object({kind: z.literal('refused'), message: z.string()}),
  z.object({kind: z.literal('failed'), message: z.string()})
])
export type RecorderReply = z.infer<typeof RecorderReply>
