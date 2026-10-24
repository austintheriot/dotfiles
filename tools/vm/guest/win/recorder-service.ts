import {appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs'
import {createServer, Socket, type Server} from 'node:net'
import {basename, dirname, join, relative} from 'node:path'
import {z} from 'zod'
import {errorCode, errorText} from '../../src/errors'
import {
  isLit,
  nextCaptureSource,
  pgmStats,
  probeArgv,
  progressFrames,
  recordArgv,
  recorderBounds,
  RecorderRequest,
  restartDelayMs,
  restartSummary,
  sameSize,
  segmentName,
  stopLogName,
  type CaptureAttempt,
  RefusedReply,
  type CaptureEnd,
  type CaptureSource,
  type FrameStats,
  type GuestTimeouts,
  type MarkRequest,
  type RecorderBounds,
  type RecorderReply,
  type SourceFile
} from '../../src/platform/win/capture-core'
import type {TimelineEvent} from '../../video/core'
import {keptSegments, markEvent, pauseEvent, pauseReason, recordingActive, REFUSAL, STEP_PATTERN, type RecordingSegment} from '../../video/recording-state'
import type {McpLog} from './mcp-tap'

// ffmpeg is an argv prefix, so a test can run a fake ffmpeg under Bun. killCapture ends a capture an owner left behind.
// launchMs is how long the host can take to start the client that sends the first request to a new owner.
export type RecorderPlan = {
  ffmpeg: readonly string[]
  stateDir: string
  pipe: string
  killCapture: (pid: number) => void
  now: () => number
  timeouts: GuestTimeouts
  limits: {maxSegments: number; quickDeathMs: number}
  launchMs: number
}

const Segment = z.object({movie: z.string(), startedAt: z.number(), resumed: z.literal(true).optional()})
const Recording = z.object({
  step: z.string(),
  caption: z.string(),
  startedAt: z.number(),
  movie: z.string(),
  segments: z.array(Segment),
  screen: z.object({width: z.number(), height: z.number()}),
  stoppedAt: z.number().optional()
})
type Recording = z.infer<typeof Recording>
const Pause = z.object({at: z.number(), reason: z.string()})
const CapturePid = z.object({pid: z.number().int().positive()})
const CaptureEnds = z.array(z.object({movie: z.string(), endedAt: z.number(), code: z.number().nullable(), restartedAt: z.number().optional()}))
const Stats = z.object({width: z.number(), height: z.number(), litFraction: z.number()})

// The owner's answers on its pipe. ended means the owner stopped the recording, and the client lists the sources from disk.
const OwnerReply = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('done'), message: z.string()}),
  RefusedReply,
  z.object({kind: z.literal('failed'), message: z.string()}),
  z.object({kind: z.literal('unsettled'), stats: Stats}),
  z.object({kind: z.literal('ended'), message: z.string()}),
  z.object({kind: z.literal('idle')})
])
type OwnerReply = z.infer<typeof OwnerReply>
type OwnerRequest = Extract<RecorderRequest, {command: 'start' | 'stop' | 'pause' | 'resume' | 'mark'}>

const SEGMENT_FILE = /^segment-\d+\.(mkv|log)$/
const SEGMENT_LOG = /^segment-(\d+)\.log$/
const PROGRESS_TAIL_CHARS = 2000
const ECHO_MAX_CHARS = 200
const CONNECT_RETRY_MS = 100
const DEAD_OWNER = 'the recorder process in the guest is gone. Run stop to keep what it recorded.'
const DEAD_OWNER_RESUME = 'the recorder process in the guest is gone, so vm-recorder ended the pause without a new segment. Run stop to keep what it recorded.'
const OWNER_GONE = 'the recorder process in the guest was gone, so the last segment can end early'
const alreadyStopped = (step: string) => `step ${step} was already stopped, so vm-recorder returns its sources again`

const statePaths = (stateDir: string) => ({
  recording: join(stateDir, 'recording.json'),
  timeline: join(stateDir, 'timeline.jsonl'),
  paused: join(stateDir, 'paused'),
  capture: join(stateDir, 'capture.json'),
  ends: join(stateDir, 'ends.json')
})

const seconds = (plan: RecorderPlan) => plan.now() / 1000
const lastLine = (text: string) => text.trim().split(/\r?\n/).at(-1) ?? ''
const capped = (text: string) => (text.length > ECHO_MAX_CHARS ? `${text.slice(0, ECHO_MAX_CHARS)}...` : text)
const logPathOf = (movie: string) => movie.replace(/\.mkv$/, '.log')
const sizeOf = (path: string): number | undefined => (existsSync(path) ? statSync(path).size : undefined)
const joinMessages = (...parts: string[]) => parts.filter(part => part !== '').join('. ')

function parseJson<Schema extends z.ZodTypeAny>(text: string, schema: Schema): z.infer<Schema> | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

const readJson = <Schema extends z.ZodTypeAny>(path: string, schema: Schema): z.infer<Schema> | undefined =>
  existsSync(path) ? parseJson(readFileSync(path, 'utf8'), schema) : undefined

function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text)
  renameSync(`${path}.tmp`, path)
}

type RecordingRead = {kind: 'none'} | {kind: 'active'; recording: Recording} | {kind: 'stopped'; recording: Recording} | {kind: 'malformed'; reason: string}

// A recording.json that does not parse is never read as "no recording": the next start would delete its segments.
function readRecording(plan: RecorderPlan): RecordingRead {
  const path = statePaths(plan.stateDir).recording
  if (!existsSync(path)) return {kind: 'none'}
  const recording = parseJson(readFileSync(path, 'utf8'), Recording)
  if (recording === undefined) return {kind: 'malformed', reason: `${path} is not a recording, so vm-recorder keeps it and its segments. Delete it to record again.`}
  return recording.stoppedAt === undefined ? {kind: 'active', recording} : {kind: 'stopped', recording}
}

const writeRecording = (plan: RecorderPlan, recording: Recording) => writeAtomic(statePaths(plan.stateDir).recording, JSON.stringify(recording))
const appendEvent = (plan: RecorderPlan, event: TimelineEvent) => appendFileSync(statePaths(plan.stateDir).timeline, `${JSON.stringify(event)}\n`)
const isPaused = (plan: RecorderPlan) => existsSync(statePaths(plan.stateDir).paused)
const readEnds = (plan: RecorderPlan): CaptureEnd[] =>
  (readJson(statePaths(plan.stateDir).ends, CaptureEnds) ?? []).map(({restartedAt, ...end}): CaptureEnd => (restartedAt === undefined ? end : {...end, restartedAt}))
const writeEnds = (plan: RecorderPlan, ends: readonly CaptureEnd[]) => writeAtomic(statePaths(plan.stateDir).ends, JSON.stringify(ends))

type FirstFrame = {ok: true; atMs: number} | {ok: false; error: string}
type Capture = {pid: number; movie: string; firstFrame: Promise<FirstFrame>; exited: Promise<number>; quit(): void; kill(): void}

async function drainProgress(stdout: ReadableStream<Uint8Array>, onFirstFrame: () => void): Promise<void> {
  const decoder = new TextDecoder()
  const seen = {text: '', reported: false}
  for await (const chunk of stdout) {
    if (seen.reported) continue
    seen.text = `${seen.text}${decoder.decode(chunk, {stream: true})}`.slice(-PROGRESS_TAIL_CHARS)
    if (progressFrames(seen.text) < 1) continue
    seen.reported = true
    onFirstFrame()
  }
}

// ffmpeg's stderr goes to the segment's log file, so the reason for a capture that dies mid-step is kept for the stop.
function startCapture(plan: RecorderPlan, source: CaptureSource, movie: string): Capture {
  const logPath = logPathOf(movie)
  const log = openSync(logPath, 'a')
  const child = (() => {
    try {
      return Bun.spawn([...plan.ffmpeg, ...recordArgv(source, movie)], {stdin: 'pipe', stdout: 'pipe', stderr: log, windowsHide: true})
    } finally {
      closeSync(log)
    }
  })()
  const settled = Promise.withResolvers<FirstFrame>()
  const timer = setTimeout(() => settled.resolve({ok: false, error: `no frame within ${plan.timeouts.firstFrameMs / 1000} s`}), plan.timeouts.firstFrameMs)
  void drainProgress(child.stdout, () => settled.resolve({ok: true, atMs: plan.now()}))
  void child.exited.then(code => settled.resolve({ok: false, error: `ffmpeg exited ${code}: ${lastLine(readFileSync(logPath, 'utf8'))}`}))
  const firstFrame = settled.promise.finally(() => clearTimeout(timer))
  return {
    pid: child.pid,
    movie,
    firstFrame,
    exited: child.exited,
    quit: () => {
      try {
        child.stdin.write('q')
        void Promise.resolve(child.stdin.flush()).catch(() => child.kill())
      } catch {
        child.kill()
      }
    },
    kill: () => child.kill('SIGKILL')
  }
}

function exitedWithin(capture: Capture, ms: number): Promise<boolean> {
  const timeout = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => timeout.resolve(false), ms)
  return Promise.race([capture.exited.then(() => true), timeout.promise]).finally(() => clearTimeout(timer))
}

// ffmpeg finishes the Matroska file only when it reads q, so a kill is the fallback that leaves an open-ended segment.
async function endCapture(capture: Capture, timeouts: GuestTimeouts): Promise<void> {
  capture.quit()
  if (await exitedWithin(capture, timeouts.stopMs)) return
  capture.kill()
  if (!(await exitedWithin(capture, timeouts.killGraceMs))) throw new Error(`ffmpeg ${capture.pid} did not exit within ${(timeouts.stopMs + timeouts.killGraceMs) / 1000} s of the stop`)
}

type Begun = {ok: true; capture: Capture; source: CaptureSource; startedAt: number} | {ok: false; reason: string}

// The segment starts at its first frame, not at the ffmpeg launch, as on mac.
async function beginSegment(plan: RecorderPlan, attempts: readonly CaptureAttempt[], index: number): Promise<Begun> {
  const source = nextCaptureSource(attempts)
  if (typeof source !== 'string') return {ok: false, reason: source.reason}
  const movie = join(plan.stateDir, segmentName(index))
  rmSync(movie, {force: true})
  const capture = startCapture(plan, source, movie)
  const first = await capture.firstFrame
  if (first.ok) {
    writeAtomic(statePaths(plan.stateDir).capture, JSON.stringify({pid: capture.pid}))
    return {ok: true, capture, source, startedAt: first.atMs / 1000}
  }
  capture.kill()
  await exitedWithin(capture, plan.timeouts.killGraceMs)
  return beginSegment(plan, [...attempts, {source, firstFrame: false, error: first.error}], index)
}

type Grab = {ok: true; stats: FrameStats} | {ok: false; error: string}

async function grabFrame(plan: RecorderPlan, source: CaptureSource): Promise<Grab> {
  const child = Bun.spawn([...plan.ffmpeg, ...probeArgv(source)], {stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true})
  const expiry = {passed: false}
  const timer = setTimeout(() => {
    expiry.passed = true
    child.kill('SIGKILL')
  }, plan.timeouts.probeMs)
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited])
  clearTimeout(timer)
  if (expiry.passed) return {ok: false, error: `no frame within ${plan.timeouts.probeMs / 1000} s`}
  if (code !== 0) return {ok: false, error: `ffmpeg exited ${code}: ${lastLine(stderr)}`}
  const parsed = pgmStats(new Uint8Array(stdout))
  return parsed.ok ? parsed : {ok: false, error: parsed.reason}
}

type Probe = {ok: true; stats: FrameStats; source: CaptureSource; attempts: CaptureAttempt[]} | {ok: false; reason: string}

async function probeDisplay(plan: RecorderPlan, attempts: readonly CaptureAttempt[] = []): Promise<Probe> {
  const source = nextCaptureSource(attempts)
  if (typeof source !== 'string') return {ok: false, reason: source.reason}
  const grabbed = await grabFrame(plan, source)
  if (grabbed.ok) return {ok: true, stats: grabbed.stats, source, attempts: [...attempts, {source, firstFrame: true}]}
  return probeDisplay(plan, [...attempts, {source, firstFrame: false, error: grabbed.error}])
}

type Finished = {ok: true; message: string} | {ok: false; reason: string}

const notThisStep = (recording: Recording, step: string | undefined): z.infer<typeof RefusedReply> | undefined =>
  step === undefined || recording.step === step ? undefined : {kind: 'refused', message: `step ${recording.step} is recording, not step ${step}`, reason: 'other-step'}

const finishRecording = (plan: RecorderPlan, recording: Recording): Finished => {
  const segments = keptSegments(recording.segments, sizeOf)
  if (segments.length === 0) return {ok: false, reason: REFUSAL.noMovie(recording.movie)}
  const stoppedAt = seconds(plan)
  writeRecording(plan, {...recording, segments, stoppedAt})
  rmSync(statePaths(plan.stateDir).capture, {force: true})
  return {ok: true, message: restartSummary(readEnds(plan), stoppedAt)}
}

function resetState(plan: RecorderPlan): void {
  const paths = statePaths(plan.stateDir)
  writeFileSync(paths.timeline, '')
  for (const path of [paths.paused, paths.capture, paths.ends]) rmSync(path, {force: true})
  for (const name of readdirSync(plan.stateDir).filter(entry => SEGMENT_FILE.test(entry))) rmSync(join(plan.stateDir, name), {force: true})
}

function markedEvent(plan: RecorderPlan, mark: MarkRequest): {ok: true; event: TimelineEvent} | {ok: false; reason: string} {
  if (mark.kind === 'event') return {ok: true, event: mark.event}
  return markEvent(mark.kind === 'key' ? {kind: 'key', key: mark.key} : {kind: 'note', text: mark.text}, seconds(plan))
}

function sleepUnless(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, {once: true})
  })
}

type OwnerState = {recording: Recording; capture: Capture | undefined; source: CaptureSource; stopping: boolean; stopped: boolean; ends: CaptureEnd[]}

// The owner holds ffmpeg's stdin for the whole step, because only that process can send q. Short-lived vm-recorder clients
// reach it over the pipe, and it serves one request at a time.
type Owner = {onConnection: (socket: Socket) => void; attach: (server: Server) => Promise<number>}

// The connection handler exists before the pipe listens, because a client can connect the moment it does.
function createOwner(plan: RecorderPlan, bounds: RecorderBounds): Owner {
  const finished = Promise.withResolvers<number>()
  const halt: {controller: AbortController} = {controller: new AbortController()}
  const phase: {state: OwnerState | undefined; closing: boolean; server: Server | undefined} = {state: undefined, closing: false, server: undefined}
  const queue: {tail: Promise<unknown>} = {tail: Promise.resolve()}
  const enqueue = <Result>(work: () => Promise<Result>): Promise<Result> => {
    const result = queue.tail.then(work)
    queue.tail = result.catch(() => undefined)
    return result
  }

  const close = () => {
    if (phase.closing) return
    phase.closing = true
    halt.controller.abort()
    clearTimeout(idle.timer)
    if (phase.server === undefined) finished.resolve(0)
    else phase.server.close(() => finished.resolve(0))
  }
  const idle: {timer: Timer | undefined} = {timer: undefined}

  const keep = (state: OwnerState, recording: Recording) => {
    state.recording = recording
    writeRecording(plan, recording)
  }

  const adopt = (state: OwnerState, begun: Extract<Begun, {ok: true}>, segment: RecordingSegment) => {
    state.capture = begun.capture
    state.source = begun.source
    keep(state, {...state.recording, segments: [...state.recording.segments, segment]})
    watch(state, begun.capture)
  }

  // A capture that ends on its own gets a new segment, as the mac supervisor does when macOS stops screencapture.
  const watch = (state: OwnerState, capture: Capture) =>
    void capture.exited.then(code => {
      if (state.capture !== capture || state.stopping || isPaused(plan)) return
      state.capture = undefined
      state.ends = [...state.ends, {movie: capture.movie, endedAt: seconds(plan), code}]
      writeEnds(plan, state.ends)
      void restartLoop(state)
    })

  const restartOnce = async (state: OwnerState): Promise<'done' | 'failed'> => {
    if (state.stopping || isPaused(plan) || state.capture !== undefined || state.recording.segments.length >= plan.limits.maxSegments) return 'done'
    const begun = await beginSegment(plan, [{source: state.source, firstFrame: true}], state.recording.segments.length + 1)
    if (!begun.ok) return 'failed'
    adopt(state, begun, {movie: begun.capture.movie, startedAt: begun.startedAt})
    state.ends = state.ends.map((end, index) => (index === state.ends.length - 1 ? {...end, restartedAt: begun.startedAt} : end))
    writeEnds(plan, state.ends)
    return 'done'
  }

  // The waits run outside the queue, so a stop never waits behind a backoff delay, only behind one restart attempt.
  const restartLoop = async (state: OwnerState): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      const last = state.recording.segments.at(-1)
      const sinceStartMs = last === undefined ? plan.limits.quickDeathMs : plan.now() - last.startedAt * 1000
      const waitMs = attempt === 0 ? Math.max(0, plan.limits.quickDeathMs - sinceStartMs) : restartDelayMs(attempt - 1, plan.timeouts)
      if (!(await sleepUnless(waitMs, halt.controller.signal))) return
      if ((await enqueue(() => restartOnce(state))) === 'done') return
    }
  }

  const endCurrent = async (state: OwnerState) => {
    const capture = state.capture
    state.capture = undefined
    if (capture !== undefined) await endCapture(capture, plan.timeouts)
  }

  const start = async (request: Extract<RecorderRequest, {command: 'start'}>): Promise<OwnerReply> => {
    if (!STEP_PATTERN.test(request.step)) return {kind: 'refused', message: REFUSAL.badStep(request.step)}
    const read = readRecording(plan)
    if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
    if (read.kind === 'active') return {kind: 'refused', message: REFUSAL.stillRecording(read.recording.step)}
    const probe = await probeDisplay(plan)
    if (!probe.ok) return {kind: 'refused', message: probe.reason}
    if (!sameSize(probe.stats, request.expected) || !isLit(probe.stats)) return {kind: 'unsettled', stats: probe.stats}
    resetState(plan)
    const begun = await beginSegment(plan, probe.attempts, 1)
    if (!begun.ok) return {kind: 'refused', message: `ffmpeg did not start: ${begun.reason}`}
    const movie = begun.capture.movie
    const recording: Recording = {step: request.step, caption: request.caption.trim(), startedAt: begun.startedAt, movie, segments: [{movie, startedAt: begun.startedAt}], screen: request.expected}
    writeRecording(plan, recording)
    const state: OwnerState = {recording, capture: begun.capture, source: begun.source, stopping: false, stopped: false, ends: []}
    phase.state = state
    watch(state, begun.capture)
    return {kind: 'done', message: `recording step ${request.step}`}
  }

  const handlers = {
    mark: async (mark: MarkRequest): Promise<OwnerReply> => {
      if (isPaused(plan)) return {kind: 'refused', message: REFUSAL.markWhilePaused}
      const marked = markedEvent(plan, mark)
      if (!marked.ok) return {kind: 'refused', message: marked.reason}
      appendEvent(plan, marked.event)
      return {kind: 'done', message: `marked ${marked.event.label}: ${marked.event.text ?? ''}`}
    },
    pause: async (state: OwnerState, text: string): Promise<OwnerReply> => {
      const checked = pauseReason(text)
      if (!checked.ok) return {kind: 'refused', message: checked.reason}
      if (!isPaused(plan)) writeAtomic(statePaths(plan.stateDir).paused, JSON.stringify({at: seconds(plan), reason: checked.reason}))
      await endCurrent(state)
      return {kind: 'done', message: `paused step ${state.recording.step}: ${checked.reason}`}
    },
    resume: async (state: OwnerState): Promise<OwnerReply> => {
      const pending = readJson(statePaths(plan.stateDir).paused, Pause)
      if (pending === undefined) return {kind: 'refused', message: REFUSAL.notPaused(state.recording.step)}
      const begun = await beginSegment(plan, [{source: state.source, firstFrame: true}], state.recording.segments.length + 1)
      if (!begun.ok) return {kind: 'refused', message: `ffmpeg did not start, so the step stays paused: ${begun.reason}`}
      adopt(state, begun, {movie: begun.capture.movie, startedAt: begun.startedAt, resumed: true})
      appendEvent(plan, pauseEvent(pending, begun.startedAt))
      rmSync(statePaths(plan.stateDir).paused, {force: true})
      return {kind: 'done', message: `resumed step ${state.recording.step}`}
    },
    stop: async (state: OwnerState, step: string | undefined): Promise<OwnerReply> => {
      const other = notThisStep(state.recording, step)
      if (other !== undefined) return other
      if (state.stopped) return {kind: 'ended', message: alreadyStopped(state.recording.step)}
      if (isPaused(plan)) return {kind: 'refused', message: REFUSAL.stopWhilePaused, reason: 'paused'}
      state.stopping = true
      halt.controller.abort()
      await endCurrent(state)
      const finishedRecording = finishRecording(plan, state.recording)
      if (!finishedRecording.ok) {
        state.stopping = false
        if (!phase.closing) halt.controller = new AbortController()
        return {kind: 'refused', message: finishedRecording.reason, reason: 'no-movie'}
      }
      state.stopped = true
      return {kind: 'ended', message: finishedRecording.message}
    }
  }

  const serve = async (request: OwnerRequest): Promise<OwnerReply> => {
    const state = phase.state
    if (request.command === 'start') {
      if (state !== undefined) return {kind: 'refused', message: REFUSAL.stillRecording(state.recording.step)}
      clearTimeout(idle.timer)
      return start(request)
    }
    if (state === undefined) return {kind: 'idle'}
    switch (request.command) {
      case 'mark':
        return handlers.mark(request.mark)
      case 'pause':
        return handlers.pause(state, request.reason)
      case 'resume':
        return handlers.resume(state)
      case 'stop':
        return handlers.stop(state, request.step)
    }
  }

  // A start that records nothing leaves the owner with nothing to own, and a stopped step needs no owner.
  const closesAfter = (request: OwnerRequest, reply: OwnerReply) => (request.command === 'start' && phase.state === undefined) || reply.kind === 'ended'

  const onConnection = (socket: Socket) => {
    socket.on('error', () => socket.destroy())
    void readLine(socket).then(async line => {
      if (line === undefined) return void socket.destroy()
      const request = parseJson(line, RecorderRequest)
      if (!isOwnerRequest(request)) return void socket.end(`${JSON.stringify({kind: 'refused', message: 'vm-recorder got a request it does not know'} satisfies OwnerReply)}\n`)
      const reply = await enqueue(() => serve(request)).catch((error: unknown): OwnerReply => ({kind: 'failed', message: `vm-recorder: ${errorText(error)}`}))
      socket.end(`${JSON.stringify(reply)}\n`)
      if (closesAfter(request, reply)) close()
    })
  }

  const attach = (server: Server): Promise<number> => {
    phase.server = server
    if (phase.closing) server.close()
    else if (phase.state === undefined) idle.timer = setTimeout(close, bounds.ownerIdleMs)
    return finished.promise
  }
  return {onConnection, attach}
}

const isOwnerRequest = (request: RecorderRequest | undefined): request is OwnerRequest =>
  request?.command === 'start' || request?.command === 'stop' || request?.command === 'pause' || request?.command === 'resume' || request?.command === 'mark'

function readLine(socket: Socket): Promise<string | undefined> {
  return new Promise(resolve => {
    const buffered = {text: ''}
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffered.text += chunk
      const newline = buffered.text.indexOf('\n')
      if (newline >= 0) resolve(buffered.text.slice(0, newline))
    })
    socket.once('end', () => resolve(undefined))
    socket.once('error', () => resolve(undefined))
  })
}

type OwnerAnswer = {kind: 'answered'; reply: OwnerReply} | {kind: 'unreachable'}

// Bun can report a failed pipe connect inside connect(), so every listener is in place before the connect call.
function askOnce(plan: RecorderPlan, request: OwnerRequest, replyMs: number): Promise<OwnerAnswer> {
  return new Promise((resolve, reject) => {
    const socket = new Socket()
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`the recorder process gave no answer to ${request.command} within ${replyMs / 1000} s`))
    }, replyMs)
    socket.once('error', error => {
      clearTimeout(timer)
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve({kind: 'unreachable'})
      else reject(error)
    })
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`)
      void readLine(socket).then(line => {
        clearTimeout(timer)
        socket.destroy()
        const reply = line === undefined ? undefined : parseJson(line, OwnerReply)
        if (reply !== undefined) resolve({kind: 'answered', reply})
        else reject(new Error(`the recorder process answered ${capped(JSON.stringify(line))}`))
      })
    })
    socket.connect(plan.pipe)
  })
}

// Only a start waits for the owner to come up: the host starts the owner just before it starts the client that sends start.
async function askOwner(plan: RecorderPlan, request: OwnerRequest, waits: {connectMs: number; replyMs: number}): Promise<OwnerAnswer> {
  const deadline = plan.now() + waits.connectMs
  for (;;) {
    const answer = await askOnce(plan, request, waits.replyMs)
    if (answer.kind === 'answered' || plan.now() >= deadline) return answer
    await Bun.sleep(CONNECT_RETRY_MS)
  }
}

type Listening = {ok: true; server: Server} | {ok: false; reason: string}

const ownerAnswers = (path: string): Promise<boolean> =>
  new Promise(resolve => {
    const socket = new Socket()
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.connect(path)
  })

function listenOnce(path: string, onConnection: (socket: Socket) => void): Promise<{ok: true; server: Server} | {ok: false; code: string | undefined; reason: string}> {
  return new Promise(resolve => {
    const server = createServer(onConnection)
    server.once('error', error => resolve({ok: false, code: errorCode(error), reason: errorText(error)}))
    server.listen(path, () => resolve({ok: true, server}))
  })
}

// A Windows named pipe goes away with its owner. The Unix socket that stands in for it in tests stays as a file, so a socket
// that nothing answers is removed once.
async function listenOwner(plan: RecorderPlan, onConnection: (socket: Socket) => void): Promise<Listening> {
  const first = await listenOnce(plan.pipe, onConnection)
  if (first.ok) return first
  if (first.code !== 'EADDRINUSE' || process.platform === 'win32') return {ok: false, reason: `vm-recorder cannot own ${plan.pipe}: ${first.reason}`}
  if (await ownerAnswers(plan.pipe)) return {ok: false, reason: `another vm-recorder owns ${plan.pipe}`}
  unlinkSync(plan.pipe)
  const second = await listenOnce(plan.pipe, onConnection)
  return second.ok ? second : {ok: false, reason: `vm-recorder cannot own ${plan.pipe}: ${second.reason}`}
}

// A second owner for a pipe that is already owned leaves at once: the client reaches the first owner.
export async function runOwner(plan: RecorderPlan): Promise<number> {
  mkdirSync(plan.stateDir, {recursive: true})
  const owner = createOwner(plan, recorderBounds(plan.timeouts, plan.launchMs))
  const listening = await listenOwner(plan, owner.onConnection)
  if (!listening.ok) return 0
  return owner.attach(listening.server)
}

type Source = {name: string; from: string}

// Stop logs are numbered in the order the captures ended, as the mac recorder numbers stop-N.log.
function sourcesOf(plan: RecorderPlan, recording: Recording): Source[] {
  const paths = statePaths(plan.stateDir)
  const logs = readEnds(plan)
    .map(end => logPathOf(end.movie))
    .filter(path => existsSync(path))
    .map((from, index): Source => ({name: stopLogName(index + 1), from}))
  return [
    {name: 'recording.json', from: paths.recording},
    {name: 'timeline.jsonl', from: paths.timeline},
    ...recording.segments.map((segment, index): Source => ({name: segmentName(index + 1), from: segment.movie})),
    ...logs
  ]
}

const segmentLogs = (plan: RecorderPlan): string[] =>
  readdirSync(plan.stateDir)
    .flatMap(name => {
      const number = SEGMENT_LOG.exec(name)?.[1]
      return number === undefined ? [] : [{name, number: Number(number)}]
    })
    .sort((left, right) => left.number - right.number)
    .map(entry => join(plan.stateDir, entry.name))

const uncollected = (recording: Recording) => recording.segments.length > 0 && keptSegments(recording.segments, sizeOf).length === recording.segments.length

function listing(plan: RecorderPlan, message: string): RecorderReply {
  const read = readRecording(plan)
  if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
  if (read.kind !== 'stopped') return {kind: 'failed', message: 'vm-recorder found no stopped recording to list'}
  const timeline = statePaths(plan.stateDir).timeline
  if (!existsSync(timeline)) writeFileSync(timeline, '')
  const files = sourcesOf(plan, read.recording).map((source): SourceFile => ({name: source.name, bytes: statSync(source.from).size}))
  return {kind: 'stopped', message, files, guestFiles: [...read.recording.segments.map(segment => segment.movie), ...segmentLogs(plan)]}
}

const STOP_NO_RECORDING: RecorderReply = {kind: 'refused', message: REFUSAL.noRecording, reason: 'no-recording'}

function recoverStop(plan: RecorderPlan, step: string | undefined): RecorderReply {
  const read = readRecording(plan)
  if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
  if (read.kind === 'none' || (read.kind === 'stopped' && !uncollected(read.recording))) return STOP_NO_RECORDING
  const other = notThisStep(read.recording, step)
  if (other !== undefined) return other
  switch (read.kind) {
    case 'stopped':
      return listing(plan, joinMessages(alreadyStopped(read.recording.step), restartSummary(readEnds(plan), read.recording.stoppedAt ?? seconds(plan))))
    case 'active': {
      if (isPaused(plan)) return {kind: 'refused', message: REFUSAL.stopWhilePaused, reason: 'paused'}
      const capture = readJson(statePaths(plan.stateDir).capture, CapturePid)
      if (capture !== undefined) plan.killCapture(capture.pid)
      const finishedRecording = finishRecording(plan, read.recording)
      if (!finishedRecording.ok) return {kind: 'refused', message: finishedRecording.reason, reason: 'no-movie'}
      return listing(plan, joinMessages(OWNER_GONE, finishedRecording.message))
    }
  }
}

async function stopReply(plan: RecorderPlan, request: Extract<RecorderRequest, {command: 'stop'}>, bounds: RecorderBounds): Promise<RecorderReply> {
  const read = readRecording(plan)
  if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
  const answer = await askOwner(plan, request, {connectMs: 0, replyMs: bounds.ownerReplyMs})
  if (answer.kind === 'unreachable' || answer.reply.kind === 'idle') return recoverStop(plan, request.step)
  switch (answer.reply.kind) {
    case 'ended':
      return listing(plan, answer.reply.message)
    case 'refused':
    case 'failed':
      return answer.reply
    default:
      return {kind: 'failed', message: `the recorder process answered ${answer.reply.kind} to stop`}
  }
}

// collect copies the sources of a stopped step into a share folder the host chose. A step stays collectable until discard.
function collectReply(plan: RecorderPlan, outDir: string): RecorderReply {
  const read = readRecording(plan)
  if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
  if (read.kind !== 'stopped' || !uncollected(read.recording)) return {kind: 'refused', message: 'vm-recorder has no stopped step to collect. Run stop first.'}
  mkdirSync(outDir, {recursive: true})
  const files = sourcesOf(plan, read.recording).map((source): SourceFile => {
    const target = join(outDir, source.name)
    copyFileSync(source.from, target)
    return {name: source.name, bytes: statSync(target).size}
  })
  return {kind: 'collected', files}
}

const NO_RECORDING: Readonly<Record<'pause' | 'resume' | 'mark', string>> = {
  pause: REFUSAL.pauseNoRecording,
  resume: REFUSAL.resumeNoRecording,
  mark: REFUSAL.markNoRecording
}

// With the owner gone, a paused step could never be stopped, because stop refuses while paused. So resume ends the pause
// with its span in the timeline, and the step is then ready for stop.
function deadOwnerReply(plan: RecorderPlan, command: 'pause' | 'resume' | 'mark'): RecorderReply {
  const read = readRecording(plan)
  if (read.kind === 'malformed') return {kind: 'failed', message: read.reason}
  if (read.kind !== 'active') return {kind: 'refused', message: NO_RECORDING[command]}
  const pending = readJson(statePaths(plan.stateDir).paused, Pause)
  if (command !== 'resume' || pending === undefined) return {kind: 'refused', message: DEAD_OWNER}
  appendEvent(plan, pauseEvent(pending, seconds(plan)))
  rmSync(statePaths(plan.stateDir).paused, {force: true})
  return {kind: 'refused', message: DEAD_OWNER_RESUME}
}

async function ownerReply(plan: RecorderPlan, request: Extract<OwnerRequest, {command: 'pause' | 'resume' | 'mark'}>, bounds: RecorderBounds): Promise<RecorderReply> {
  const answer = await askOwner(plan, request, {connectMs: 0, replyMs: bounds.ownerReplyMs})
  if (answer.kind === 'unreachable' || answer.reply.kind === 'idle') return deadOwnerReply(plan, request.command)
  const reply = answer.reply
  return reply.kind === 'done' || reply.kind === 'refused' || reply.kind === 'failed' ? reply : {kind: 'failed', message: `the recorder process answered ${reply.kind} to ${request.command}`}
}

async function startReply(plan: RecorderPlan, request: Extract<RecorderRequest, {command: 'start'}>, bounds: RecorderBounds): Promise<RecorderReply> {
  const answer = await askOwner(plan, request, {connectMs: plan.timeouts.ownerConnectMs, replyMs: bounds.startWorkMs})
  if (answer.kind === 'unreachable') return {kind: 'failed', message: `no recorder process answered on ${plan.pipe} within ${plan.timeouts.ownerConnectMs / 1000} s`}
  const reply = answer.reply
  switch (reply.kind) {
    case 'done':
    case 'refused':
    case 'failed':
    case 'unsettled':
      return reply
    default:
      return {kind: 'failed', message: `the recorder process answered ${reply.kind} to start`}
  }
}

const insideFolder = (folder: string, path: string): boolean => dirname(path) === folder && relative(folder, path) === basename(path)

function discardReply(plan: RecorderPlan, files: readonly string[]): RecorderReply {
  const kept = files.filter(path => !insideFolder(plan.stateDir, path) || !SEGMENT_FILE.test(basename(path)))
  for (const path of files.filter(file => !kept.includes(file))) rmSync(path, {force: true})
  if (kept.length > 0) return {kind: 'refused', message: `vm-recorder deletes only its own segment files, so it kept ${kept.join(', ')}`}
  return {kind: 'done', message: `deleted ${files.length} segment files`}
}

async function probeReply(plan: RecorderPlan, clockStamp: string): Promise<RecorderReply> {
  const probe = await probeDisplay(plan)
  if (!probe.ok) return {kind: 'refused', message: probe.reason}
  const guestMs = plan.now()
  writeFileSync(clockStamp, `${guestMs}\n`)
  return {kind: 'probed', guestMs, stats: probe.stats, source: probe.source}
}

async function dispatch(request: RecorderRequest, plan: RecorderPlan): Promise<RecorderReply> {
  mkdirSync(plan.stateDir, {recursive: true})
  const bounds = recorderBounds(plan.timeouts, plan.launchMs)
  switch (request.command) {
    case 'probe':
      return probeReply(plan, request.clockStamp)
    case 'start':
      return startReply(plan, request, bounds)
    case 'stop':
      return stopReply(plan, request, bounds)
    case 'collect':
      return collectReply(plan, request.outDir)
    case 'pause':
    case 'resume':
    case 'mark':
      return ownerReply(plan, request, bounds)
    case 'discard':
      return discardReply(plan, request.files)
  }
}

function parseRequest(text: string): {ok: true; request: RecorderRequest} | {ok: false; reason: string} {
  const json = (() => {
    try {
      return {ok: true as const, value: JSON.parse(text) as unknown}
    } catch {
      return {ok: false as const}
    }
  })()
  if (!json.ok) return {ok: false, reason: `vm-recorder got a request that is not JSON: ${capped(text)}`}
  const parsed = RecorderRequest.safeParse(json.value)
  return parsed.success ? {ok: true, request: parsed.data} : {ok: false, reason: `vm-recorder got a request it does not know: ${capped(parsed.error.issues[0]?.message ?? '')}`}
}

// One request in, one reply out. The client never throws, so the host always gets a reply line to parse.
export async function handleClient(text: string, plan: RecorderPlan): Promise<RecorderReply> {
  const parsed = parseRequest(text)
  if (!parsed.ok) return {kind: 'failed', message: parsed.reason}
  try {
    return await dispatch(parsed.request, plan)
  } catch (error) {
    return {kind: 'failed', message: `vm-recorder: ${capped(errorText(error))}`}
  }
}

// The browser tap in vm-session reads this plan's clock, the one seconds() stamps segments with, so its marks and the
// segments share one time base. It marks through the owner, as vm-recorder request does.
export const recorderLog = (plan: RecorderPlan): McpLog => ({
  recording: () => recordingActive(plan.stateDir),
  now: () => seconds(plan),
  mark: async event => {
    const reply = await handleClient(JSON.stringify({command: 'mark', mark: {kind: 'event', event}}), plan)
    return reply.kind === 'done' ? undefined : 'message' in reply ? reply.message : `vm-recorder answered ${reply.kind}`
  }
})
