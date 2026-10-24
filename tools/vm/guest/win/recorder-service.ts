import {appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync} from 'node:fs'
import {connect, createServer, type Server, type Socket} from 'node:net'
import {basename, dirname, join, relative} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../src/config'
import {errorCode, errorText} from '../../src/errors'
import {
  isLit,
  nextCaptureSource,
  pgmStats,
  probeArgv,
  progressFrames,
  recordArgv,
  RecorderRequest,
  sameSize,
  segmentName,
  type CaptureAttempt,
  type CaptureSource,
  type FrameStats,
  type RecorderReply
} from '../../src/platform/win/capture-core'
import {keyLabel, keyParts, NOTE_MAX, textLength, type TimelineEvent} from '../../video/core'

// ffmpeg is an argv prefix, so a test can run a fake ffmpeg under Bun. killCapture ends a capture the recorder left behind.
export type RecorderPlan = {
  ffmpeg: readonly string[]
  stateDir: string
  pipe: string
  killCapture: (pid: number) => void
  now: () => number
  timeouts: {probeMs: number; firstFrameMs: number; stopMs: number; ownerReplyMs: number}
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
type Segment = z.infer<typeof Segment>
const Pause = z.object({at: z.number(), reason: z.string()})
const CapturePid = z.object({pid: z.number().int().positive()})

type OwnerReply = {kind: 'done' | 'refused' | 'failed'; message: string} | {kind: 'stopped'; message: string; segments: string[]}
const OwnerReplySchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('done'), message: z.string()}),
  z.object({kind: z.literal('refused'), message: z.string()}),
  z.object({kind: z.literal('failed'), message: z.string()}),
  z.object({kind: z.literal('stopped'), message: z.string(), segments: z.array(z.string())})
])
type OwnerRequest = Extract<RecorderRequest, {command: 'stop' | 'pause' | 'resume' | 'mark'}>

const MARK_SECONDS = 0.3
const MAX_SEGMENTS = 50
const QUICK_DEATH_SECONDS = 2
const STEP_PATTERN = /^[A-Za-z0-9-]+$/
const SEGMENT_FILE = /^segment-\d+\.mkv$/
const STDERR_TAIL_CHARS = 2000

const statePaths = (stateDir: string) => ({
  recording: join(stateDir, 'recording.json'),
  timeline: join(stateDir, 'timeline.jsonl'),
  paused: join(stateDir, 'paused'),
  capture: join(stateDir, 'capture.json')
})

const seconds = (plan: RecorderPlan) => plan.now() / 1000
const lastLine = (text: string) => text.trim().split(/\r?\n/).at(-1) ?? ''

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

const activeRecording = (plan: RecorderPlan): Recording | undefined => {
  const recording = readJson(statePaths(plan.stateDir).recording, Recording)
  return recording?.stoppedAt === undefined ? recording : undefined
}
const writeRecording = (plan: RecorderPlan, recording: Recording) => writeAtomic(statePaths(plan.stateDir).recording, JSON.stringify(recording))
const appendEvent = (plan: RecorderPlan, event: TimelineEvent) => appendFileSync(statePaths(plan.stateDir).timeline, `${JSON.stringify(event)}\n`)
const isPaused = (plan: RecorderPlan) => existsSync(statePaths(plan.stateDir).paused)

type FirstFrame = {ok: true; atMs: number} | {ok: false; error: string}
type Capture = {pid: number; movie: string; firstFrame: Promise<FirstFrame>; exited: Promise<number>; quit(): void; kill(): void}

async function drainProgress(stdout: ReadableStream<Uint8Array>, onFirstFrame: () => void): Promise<void> {
  const decoder = new TextDecoder()
  const seen = {text: '', reported: false}
  for await (const chunk of stdout) {
    if (seen.reported) continue
    seen.text = `${seen.text}${decoder.decode(chunk, {stream: true})}`.slice(-STDERR_TAIL_CHARS)
    if (progressFrames(seen.text) < 1) continue
    seen.reported = true
    onFirstFrame()
  }
}

function startCapture(plan: RecorderPlan, source: CaptureSource, movie: string): Capture {
  const child = Bun.spawn([...plan.ffmpeg, ...recordArgv(source, movie)], {stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', windowsHide: true})
  const stderr = new Response(child.stderr).text()
  const settled = Promise.withResolvers<FirstFrame>()
  const timer = setTimeout(() => settled.resolve({ok: false, error: `no frame within ${plan.timeouts.firstFrameMs / 1000} s`}), plan.timeouts.firstFrameMs)
  void drainProgress(child.stdout, () => settled.resolve({ok: true, atMs: plan.now()}))
  void child.exited.then(async code => settled.resolve({ok: false, error: `ffmpeg exited ${code}: ${lastLine(await stderr)}`}))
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

// ffmpeg finishes the Matroska file only when it reads q, so a kill is the fallback that leaves an open-ended segment.
async function endCapture(capture: Capture, stopMs: number): Promise<void> {
  capture.quit()
  const timer = setTimeout(() => capture.kill(), stopMs)
  await capture.exited
  clearTimeout(timer)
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
  await capture.exited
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

const finishRecording = (plan: RecorderPlan, recording: Recording, message: string): OwnerReply => {
  const segments = recording.segments.filter(segment => existsSync(segment.movie) && statSync(segment.movie).size > 0)
  if (segments.length === 0) return {kind: 'refused', message: `no movie at ${recording.movie}`}
  writeRecording(plan, {...recording, segments, stoppedAt: seconds(plan)})
  rmSync(statePaths(plan.stateDir).capture, {force: true})
  return {kind: 'stopped', message, segments: segments.map(segment => segment.movie)}
}

function markEvent(plan: RecorderPlan, kind: 'key' | 'note', text: string): TimelineEvent | string {
  const at = seconds(plan)
  const span = {at, endAt: at + MARK_SECONDS}
  if (kind === 'key') return {kind: 'key', label: 'Pressed', text: keyLabel(text), keys: keyParts(text), ...span}
  const note = text.trim()
  if (textLength(note) > NOTE_MAX) return `the note is ${textLength(note)} characters, and the video chip shows at most ${NOTE_MAX}`
  return {kind: 'note', label: 'Action', text: note, ...span}
}

type OwnerState = {recording: Recording; capture: Capture | undefined; source: CaptureSource; stopping: boolean}

// The start process owns ffmpeg for the whole step, because only the process holding ffmpeg's stdin can send q.
// Other vm-recorder processes reach it over the pipe, one request at a time.
function own(plan: RecorderPlan, server: Server, state: OwnerState): Promise<void> {
  const finished = Promise.withResolvers<void>()
  const queue: {tail: Promise<unknown>} = {tail: Promise.resolve()}
  const enqueue = <Result>(work: () => Promise<Result>): Promise<Result> => {
    const result = queue.tail.then(work)
    queue.tail = result.catch(() => undefined)
    return result
  }

  const keep = (recording: Recording) => {
    state.recording = recording
    writeRecording(plan, recording)
  }

  // A capture that ends on its own gets a new segment, as the mac supervisor does when macOS stops screencapture.
  const watch = (capture: Capture) =>
    void capture.exited.then(() => {
      if (state.capture !== capture || state.stopping || isPaused(plan)) return
      state.capture = undefined
      void enqueue(restart)
    })

  const restart = async (): Promise<void> => {
    if (state.stopping || isPaused(plan) || state.recording.segments.length >= MAX_SEGMENTS) return
    const last = state.recording.segments.at(-1)
    if (last !== undefined && seconds(plan) - last.startedAt < QUICK_DEATH_SECONDS) await Bun.sleep(QUICK_DEATH_SECONDS * 1000)
    const begun = await beginSegment(plan, [{source: state.source, firstFrame: true}], state.recording.segments.length + 1)
    if (!begun.ok) return
    adopt(begun, {movie: begun.capture.movie, startedAt: begun.startedAt})
  }

  const adopt = (begun: Extract<Begun, {ok: true}>, segment: Segment) => {
    state.capture = begun.capture
    state.source = begun.source
    keep({...state.recording, segments: [...state.recording.segments, segment]})
    watch(begun.capture)
  }

  const endCurrent = async () => {
    const capture = state.capture
    state.capture = undefined
    if (capture !== undefined) await endCapture(capture, plan.timeouts.stopMs)
  }

  const handlers = {
    mark: async (kind: 'key' | 'note', text: string): Promise<OwnerReply> => {
      if (isPaused(plan)) return {kind: 'refused', message: 'the recording is paused, so the mark was not logged'}
      const event = markEvent(plan, kind, text)
      if (typeof event === 'string') return {kind: 'refused', message: event}
      appendEvent(plan, event)
      return {kind: 'done', message: `marked ${event.label}: ${event.text ?? ''}`}
    },
    pause: async (reasonText: string): Promise<OwnerReply> => {
      const reason = reasonText.trim() || 'human sign-in'
      if (textLength(reason) > NOTE_MAX) return {kind: 'refused', message: `the reason is ${textLength(reason)} characters, and the video chip shows at most ${NOTE_MAX}`}
      if (!isPaused(plan)) writeAtomic(statePaths(plan.stateDir).paused, JSON.stringify({at: seconds(plan), reason}))
      await endCurrent()
      return {kind: 'done', message: `paused step ${state.recording.step}: ${reason}`}
    },
    resume: async (): Promise<OwnerReply> => {
      const pending = readJson(statePaths(plan.stateDir).paused, Pause)
      if (pending === undefined) return {kind: 'refused', message: `step ${state.recording.step} is not paused`}
      const begun = await beginSegment(plan, [{source: state.source, firstFrame: true}], state.recording.segments.length + 1)
      if (!begun.ok) return {kind: 'refused', message: `ffmpeg did not start, so the step stays paused: ${begun.reason}`}
      adopt(begun, {movie: begun.capture.movie, startedAt: begun.startedAt, resumed: true})
      appendEvent(plan, {kind: 'pause', label: 'Paused', text: pending.reason, at: pending.at, endAt: begun.startedAt})
      rmSync(statePaths(plan.stateDir).paused, {force: true})
      return {kind: 'done', message: `resumed step ${state.recording.step}`}
    },
    stop: async (): Promise<OwnerReply> => {
      if (isPaused(plan)) return {kind: 'refused', message: 'the step is paused. Run resume first, so the video ends on the outcome.'}
      state.stopping = true
      await endCurrent()
      const reply = finishRecording(plan, state.recording, '')
      if (reply.kind !== 'stopped') state.stopping = false
      return reply
    }
  }

  const handle = (request: OwnerRequest): Promise<OwnerReply> => {
    switch (request.command) {
      case 'mark':
        return handlers.mark(request.kind, request.text)
      case 'pause':
        return handlers.pause(request.reason)
      case 'resume':
        return handlers.resume()
      case 'stop':
        return handlers.stop()
    }
  }

  server.on('connection', socket => {
    socket.on('error', () => socket.destroy())
    void readLine(socket).then(async line => {
      if (line === undefined) return void socket.destroy()
      const request = parseJson(line, RecorderRequest)
      const reply: OwnerReply = isOwnerRequest(request)
        ? await enqueue(() => handle(request)).catch((error: unknown): OwnerReply => ({kind: 'failed', message: `vm-recorder: ${errorText(error)}`}))
        : {kind: 'refused', message: 'vm-recorder got a request it does not know'}
      socket.end(`${JSON.stringify(reply)}\n`)
      if (reply.kind === 'stopped') server.close(() => finished.resolve())
    })
  })
  if (state.capture !== undefined) watch(state.capture)
  return finished.promise
}

const isOwnerRequest = (request: RecorderRequest | undefined): request is OwnerRequest =>
  request?.command === 'stop' || request?.command === 'pause' || request?.command === 'resume' || request?.command === 'mark'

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

function askOwner(plan: RecorderPlan, request: OwnerRequest): Promise<OwnerAnswer> {
  return new Promise((resolve, reject) => {
    const socket = connect(plan.pipe)
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`the recorder process gave no answer within ${plan.timeouts.ownerReplyMs / 1000} s`))
    }, plan.timeouts.ownerReplyMs)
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
        const reply = line === undefined ? undefined : parseJson(line, OwnerReplySchema)
        if (reply !== undefined) resolve({kind: 'answered', reply})
        else reject(new Error(`the recorder process answered ${JSON.stringify(line)}`))
      })
    })
  })
}

type Listening = {ok: true; server: Server} | {ok: false; reason: string}

const ownerAnswers = (path: string): Promise<boolean> =>
  new Promise(resolve => {
    const socket = connect(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })

function listenOnce(path: string): Promise<{ok: true; server: Server} | {ok: false; code: string | undefined; reason: string}> {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', error => resolve({ok: false, code: errorCode(error), reason: errorText(error)}))
    server.listen(path, () => resolve({ok: true, server}))
  })
}

// A Windows named pipe goes away with its owner. The Unix socket that stands in for it in tests stays as a file, so a socket
// that nothing answers is removed once.
async function listenOwner(plan: RecorderPlan): Promise<Listening> {
  const first = await listenOnce(plan.pipe)
  if (first.ok) return first
  if (first.code !== 'EADDRINUSE' || process.platform === 'win32') return {ok: false, reason: `vm-recorder cannot own ${plan.pipe}: ${first.reason}`}
  if (await ownerAnswers(plan.pipe)) return {ok: false, reason: `another vm-recorder owns ${plan.pipe}`}
  unlinkSync(plan.pipe)
  const second = await listenOnce(plan.pipe)
  return second.ok ? second : {ok: false, reason: `vm-recorder cannot own ${plan.pipe}: ${second.reason}`}
}

function resetState(plan: RecorderPlan): void {
  const paths = statePaths(plan.stateDir)
  writeFileSync(paths.timeline, '')
  rmSync(paths.paused, {force: true})
  rmSync(paths.capture, {force: true})
  for (const name of readdirSync(plan.stateDir).filter(entry => SEGMENT_FILE.test(entry))) rmSync(join(plan.stateDir, name), {force: true})
}

function writeReply(requestDir: string, reply: RecorderReply): void {
  writeAtomic(join(requestDir, 'reply.json'), JSON.stringify(reply))
}

const replied = (requestDir: string, reply: RecorderReply): number => {
  writeReply(requestDir, reply)
  return 0
}

async function startAndOwn(requestDir: string, request: Extract<RecorderRequest, {command: 'start'}>, plan: RecorderPlan): Promise<number> {
  if (!STEP_PATTERN.test(request.step)) return replied(requestDir, {kind: 'refused', message: `step must be letters, digits, or dashes, got '${request.step}'`})
  mkdirSync(plan.stateDir, {recursive: true})
  const running = activeRecording(plan)
  if (running !== undefined) return replied(requestDir, {kind: 'refused', message: `step ${running.step} is still recording. Run stop first.`})
  const probe = await probeDisplay(plan)
  if (!probe.ok) return replied(requestDir, {kind: 'refused', message: probe.reason})
  if (!sameSize(probe.stats, request.expected) || !isLit(probe.stats)) return replied(requestDir, {kind: 'unsettled', guestMs: plan.now(), stats: probe.stats})
  const listening = await listenOwner(plan)
  if (!listening.ok) return replied(requestDir, {kind: 'refused', message: listening.reason})
  resetState(plan)
  const begun = await beginSegment(plan, probe.attempts, 1)
  if (!begun.ok) {
    listening.server.close()
    return replied(requestDir, {kind: 'refused', message: `ffmpeg did not start: ${begun.reason}`})
  }
  const movie = begun.capture.movie
  const recording: Recording = {step: request.step, caption: request.caption.trim(), startedAt: begun.startedAt, movie, segments: [{movie, startedAt: begun.startedAt}], screen: request.expected}
  writeRecording(plan, recording)
  writeReply(requestDir, {kind: 'done', message: `recording step ${request.step}`})
  await own(plan, listening.server, {recording, capture: begun.capture, source: begun.source, stopping: false})
  return 0
}

function recoverStop(plan: RecorderPlan): OwnerReply {
  const recording = activeRecording(plan)
  if (recording === undefined) return {kind: 'refused', message: 'no recording is running'}
  const capture = readJson(statePaths(plan.stateDir).capture, CapturePid)
  if (capture !== undefined) plan.killCapture(capture.pid)
  rmSync(statePaths(plan.stateDir).paused, {force: true})
  return finishRecording(plan, recording, 'the recorder process in the guest was gone, so the last segment can end early')
}

function copyOut(requestDir: string, plan: RecorderPlan, stopped: Extract<OwnerReply, {kind: 'stopped'}>): RecorderReply {
  const paths = statePaths(plan.stateDir)
  if (!existsSync(paths.timeline)) writeFileSync(paths.timeline, '')
  const outDir = join(requestDir, 'out')
  mkdirSync(outDir, {recursive: true})
  const sources: [string, string][] = [['recording.json', paths.recording], ['timeline.jsonl', paths.timeline], ...stopped.segments.map((movie, index): [string, string] => [segmentName(index + 1), movie])]
  const files = sources.map(([name, from]) => {
    copyFileSync(from, join(outDir, name))
    return {name, bytes: statSync(join(outDir, name)).size}
  })
  return {kind: 'stopped', message: stopped.message, files, guestFiles: stopped.segments}
}

async function stopReply(requestDir: string, plan: RecorderPlan): Promise<RecorderReply> {
  const answer = await askOwner(plan, {command: 'stop'})
  const stopped = answer.kind === 'unreachable' ? recoverStop(plan) : answer.reply
  return stopped.kind === 'stopped' ? copyOut(requestDir, plan, stopped) : stopped
}

const NO_RECORDING: Readonly<Record<'pause' | 'resume' | 'mark', string>> = {
  pause: 'no recording is running, so there is nothing to pause',
  resume: 'no recording is running, so there is nothing to resume',
  mark: 'no recording is running, so the mark was not logged'
}

async function ownerReply(plan: RecorderPlan, request: Extract<OwnerRequest, {command: 'pause' | 'resume' | 'mark'}>): Promise<RecorderReply> {
  const answer = await askOwner(plan, request)
  if (answer.kind === 'answered') return answer.reply.kind === 'stopped' ? {kind: 'failed', message: 'the recorder process stopped the recording'} : answer.reply
  if (activeRecording(plan) === undefined) return {kind: 'refused', message: NO_RECORDING[request.command]}
  return {kind: 'refused', message: 'the recorder process in the guest is gone. Run stop to keep what it recorded.'}
}

const insideFolder = (folder: string, path: string): boolean => dirname(path) === folder && relative(folder, path) === basename(path)

function discardReply(plan: RecorderPlan, files: readonly string[]): RecorderReply {
  const kept = files.filter(path => !insideFolder(plan.stateDir, path) || !SEGMENT_FILE.test(basename(path)))
  for (const path of files.filter(file => !kept.includes(file))) rmSync(path, {force: true})
  if (kept.length > 0) return {kind: 'refused', message: `vm-recorder deletes only its own segment files, so it kept ${kept.join(', ')}`}
  return {kind: 'done', message: `deleted ${files.length} segment files`}
}

async function probeReply(plan: RecorderPlan): Promise<RecorderReply> {
  const probe = await probeDisplay(plan)
  if (!probe.ok) return {kind: 'refused', message: probe.reason}
  return {kind: 'probed', guestMs: plan.now(), stats: probe.stats, source: probe.source}
}

function claim(requestDir: string): boolean {
  try {
    closeSync(openSync(join(requestDir, 'claimed'), 'wx'))
    return true
  } catch (error) {
    // A retried exec can arrive after the host has read the reply and removed the folder.
    if (errorCode(error) === 'EEXIST' || errorCode(error) === 'ENOENT') return false
    throw error
  }
}

function readRequest(requestDir: string): {ok: true; request: RecorderRequest} | {ok: false; reason: string} {
  try {
    const parsed = RecorderRequest.safeParse(JSON.parse(readFileSync(join(requestDir, 'request.json'), 'utf8')))
    return parsed.success ? {ok: true, request: parsed.data} : {ok: false, reason: `request.json is not a recorder request: ${parsed.error.issues[0]?.message ?? ''}`}
  } catch (error) {
    return {ok: false, reason: `cannot read request.json: ${errorText(error)}`}
  }
}

async function dispatch(requestDir: string, request: RecorderRequest, plan: RecorderPlan): Promise<number> {
  switch (request.command) {
    case 'probe':
      return replied(requestDir, await probeReply(plan))
    case 'start':
      return startAndOwn(requestDir, request, plan)
    case 'stop':
      return replied(requestDir, await stopReply(requestDir, plan))
    case 'pause':
    case 'resume':
    case 'mark':
      return replied(requestDir, await ownerReply(plan, request))
    case 'discard':
      return replied(requestDir, discardReply(plan, request.files))
  }
}

// The host writes request.json into a fresh share folder and waits for reply.json there. The claim file makes a second
// process for the same folder, from a retried prlctl exec, run nothing.
export async function handleRequest(requestDir: string, plan: RecorderPlan): Promise<number> {
  if (!claim(requestDir)) return 0
  const parsed = readRequest(requestDir)
  if (!parsed.ok) {
    writeReply(requestDir, {kind: 'failed', message: parsed.reason})
    return EXIT.dataErr
  }
  try {
    return await dispatch(requestDir, parsed.request, plan)
  } catch (error) {
    if (!existsSync(join(requestDir, 'reply.json'))) writeReply(requestDir, {kind: 'failed', message: `vm-recorder: ${errorText(error)}`})
    return EXIT.software
  }
}
