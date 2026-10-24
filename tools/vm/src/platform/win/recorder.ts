import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {JsonText} from '../../recording-core'
import type {StepName} from '../../naming'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {COPY_COMPLETE} from '../../vm-types'
import type {IRecorder, SaveSource, StoppedRecording} from '../types'
import {RecorderReply, startStep, START_POLICY, type FrameSample, type RecorderRequest, type StartPolicy} from './capture-core'
import {newRunId} from './exec-core'
import type {IPrlctl} from './prlctl'
import type {IShareFiles, Share} from './share'

export const RECORDER_TOOL_PATH = 'C:\\ProgramData\\vm\\vm-recorder.exe'
const RECORDER_SHARE_DIR = 'recorder'
const DISMISS_REMINDER = 'vm: dismiss any toast, notification, or prompt on screen before the first action'

// Each reply bound covers the guest work behind it: a probe tries two sources for up to 10 s each, a start probes and then
// waits up to 20 s per source for a first frame, and a stop waits up to 30 s for ffmpeg to finish the file before the copy.
export type RecorderTiming = {
  policy: StartPolicy
  probeGapMs: number
  pollMs: number
  visibleMs: number
  replyMs: {probe: number; start: number; stop: number; owner: number; discard: number}
}
export const RECORDER_TIMING: RecorderTiming = {
  policy: START_POLICY,
  probeGapMs: 1000,
  pollMs: 50,
  visibleMs: 5000,
  replyMs: {probe: 30_000, start: 90_000, stop: 120_000, owner: 90_000, discard: 30_000}
}

export type WinRecorderDeps = {
  prlctl: IPrlctl
  files: IShareFiles
  clock: () => number
  sleepSync: (ms: number) => void
  randomBytes: (count: number) => Uint8Array
  uuidOf: (vm: string) => string
  shareFor: (vm: string) => Share
  stdout: (line: string) => void
  stderr: (line: string) => void
  warn: (line: string) => void
  timing?: RecorderTiming
}

export const WIN_SEGMENT_FILE = /^segment-(.*)\.mkv$/
export const WIN_SEGMENT_NUMBER = /^\d+$/

function segmentIndex(file: string): number | undefined {
  const suffix = WIN_SEGMENT_FILE.exec(file)?.[1]
  if (suffix === undefined) return undefined
  if (!WIN_SEGMENT_NUMBER.test(suffix)) throw new VmError(`${file} looks like a kept segment but has no segment number`, EXIT.ioErr)
  return Number(suffix)
}

type Exchange = {reply: RecorderReply; repliedAtMs: number; dir: string}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// A failed reply is a guest error, such as a share write that failed. Any other kind here breaks the protocol.
const unexpected = (vm: string, request: RecorderRequest, reply: RecorderReply) =>
  reply.kind === 'failed'
    ? new VmError(`vm-recorder in ${vm} failed to ${request.command}: ${reply.message}`, EXIT.software)
    : new VmError(`vm-recorder in ${vm} replied ${reply.kind} to ${request.command}, which vm does not expect`, EXIT.software)

export function winRecorder(deps: WinRecorderDeps): IRecorder {
  const timing = deps.timing ?? RECORDER_TIMING

  const cleanUp = (dir: string): void => {
    const outcome = deps.files.removeIfContained(dir)
    if (!outcome.removed) deps.warn(`vm: left ${dir} in the share: ${outcome.reason}`)
  }

  // vm-recorder is a GUI program, so prlctl exec returns once it starts. A retried exec is safe: the guest claims the folder.
  const launch = (vm: string, guestDir: string): string | undefined => {
    const attempt = (): string | undefined => {
      try {
        const result = deps.prlctl.execSync(deps.uuidOf(vm), 'desktop', [RECORDER_TOOL_PATH, guestDir])
        return result.hostCode === 0 ? undefined : `exit ${result.hostCode}: ${result.stderr.trim()}`
      } catch (error) {
        return errorText(error)
      }
    }
    const first = attempt()
    return first === undefined ? undefined : attempt()
  }

  const parseReply = (vm: string, bytes: Uint8Array): RecorderReply => {
    const parsed = JsonText.pipe(RecorderReply).safeParse(decoder.decode(bytes))
    if (!parsed.success) throw new VmError(`vm-recorder in ${vm} wrote an unexpected reply: ${decoder.decode(bytes).trim()}`, EXIT.software)
    return parsed.data
  }

  const awaitReply = (vm: string, request: RecorderRequest, dir: string, launchFailure: string | undefined, replyMs: number): Exchange => {
    const replyPath = join(dir, 'reply.json')
    const deadlineAt = deps.clock() + replyMs
    for (;;) {
      const bytes = deps.files.read(replyPath)
      if (bytes !== undefined) return {reply: parseReply(vm, bytes), repliedAtMs: deps.files.modifiedMs(replyPath) ?? deps.clock(), dir}
      if (deps.clock() >= deadlineAt) {
        const claimed = deps.files.read(join(dir, 'claimed')) !== undefined
        if (!claimed && launchFailure !== undefined) throw new VmError(`vm-recorder did not start in ${vm}: ${launchFailure}`, EXIT.unavailable)
        throw new VmError(`vm-recorder in ${vm} gave no reply to ${request.command} within ${replyMs / 1000} s`, EXIT.unavailable)
      }
      deps.sleepSync(timing.pollMs)
    }
  }

  // Every request travels as a file in a fresh share folder, so no step, caption, or mark text reaches prlctl argv.
  const exchange = (vm: string, request: RecorderRequest, replyMs: number): Exchange => {
    const share = deps.shareFor(vm)
    const id = newRunId(deps.randomBytes)
    const dir = join(share.hostDir, RECORDER_SHARE_DIR, id)
    deps.files.write(join(dir, 'request.json'), encoder.encode(JSON.stringify(request)))
    const launchFailure = launch(vm, `${share.guestUnc}\\${RECORDER_SHARE_DIR}\\${id}`)
    return awaitReply(vm, request, dir, launchFailure, replyMs)
  }

  const exchangeAndClean = (vm: string, request: RecorderRequest, replyMs: number): RecorderReply => {
    const {reply, dir} = exchange(vm, request, replyMs)
    cleanUp(dir)
    return reply
  }

  const refuseStart = (vm: string, step: StepName, reason: string): number => {
    deps.stderr(`vm: cannot record step ${step} in ${vm}: ${reason}`)
    return RECORDER_REFUSED_EXIT
  }

  const probe = (vm: string): {kind: 'sample'; sample: FrameSample; clockOffsetMs: number} | {kind: 'refused'; message: string} => {
    const request: RecorderRequest = {command: 'probe'}
    const {reply, repliedAtMs, dir} = exchange(vm, request, timing.replyMs.probe)
    cleanUp(dir)
    if (reply.kind === 'refused') return {kind: 'refused', message: reply.message}
    if (reply.kind !== 'probed') throw unexpected(vm, request, reply)
    return {kind: 'sample', sample: {...reply.stats, atMs: deps.clock()}, clockOffsetMs: reply.guestMs - repliedAtMs}
  }

  // Task 2 saw the display change mode and go black about 21 s after a resume, so vm probes until the capture size holds
  // on lit frames, and the guest checks the frame once more right before ffmpeg starts.
  const start = (vm: string, step: StepName, caption: string): number => {
    const startedAtMs = deps.clock()
    const attempt = (samples: readonly FrameSample[], wakesAtMs: readonly number[]): number => {
      const probed = probe(vm)
      if (probed.kind === 'refused') return refuseStart(vm, step, probed.message)
      const seen = [...samples, probed.sample]
      const next = startStep({samples: seen, clockOffsetMs: probed.clockOffsetMs, startedAtMs, nowMs: deps.clock(), wakesAtMs}, timing.policy)
      switch (next.kind) {
        case 'refuse':
          return refuseStart(vm, step, next.reason)
        case 'wake':
          deps.prlctl.wakeDisplay(deps.uuidOf(vm))
          deps.sleepSync(timing.probeGapMs)
          return attempt(seen, [...wakesAtMs, deps.clock()])
        case 'wait':
          deps.sleepSync(timing.probeGapMs)
          return attempt(seen, wakesAtMs)
        case 'start':
          return begin(seen, wakesAtMs, {width: next.width, height: next.height})
      }
    }
    const begin = (samples: readonly FrameSample[], wakesAtMs: readonly number[], expected: {width: number; height: number}): number => {
      const request: RecorderRequest = {command: 'start', step, caption, expected}
      const reply = exchangeAndClean(vm, request, timing.replyMs.start)
      switch (reply.kind) {
        case 'done':
          deps.stdout(reply.message)
          deps.stderr(DISMISS_REMINDER)
          return 0
        case 'unsettled':
          return attempt([...samples, {...reply.stats, atMs: deps.clock()}], wakesAtMs)
        case 'refused':
          return refuseStart(vm, step, reply.message)
        default:
          throw unexpected(vm, request, reply)
      }
    }
    return attempt([], [])
  }

  const waitForBytes = (path: string, byteCount: number): void => {
    const deadlineAt = deps.clock() + timing.visibleMs
    for (;;) {
      const size = deps.files.regularFileSize(path)
      if (size === byteCount) return
      if (deps.clock() >= deadlineAt) throw new VmError(`vm: ${path} has ${size ?? 0} of ${byteCount} bytes in the share`, EXIT.unavailable)
      deps.sleepSync(timing.pollMs)
    }
  }

  const saveSource = (dir: string, save: SaveSource, file: {name: string; bytes: number}): void => {
    const path = join(dir, 'out', file.name)
    waitForBytes(path, file.bytes)
    save(file.name, fd => {
      const written = deps.files.readInto(path, fd)
      if (written !== file.bytes) throw new VmError(`vm: copied ${written} of ${file.bytes} bytes of ${file.name}`, EXIT.ioErr)
      return COPY_COMPLETE
    })
  }

  // The guest has finished the recording once it replies, so a failed copy keeps the share folder: the sources stay on the host.
  const stop = (vm: string, save: SaveSource): StoppedRecording => {
    const request: RecorderRequest = {command: 'stop'}
    const {reply, dir} = exchange(vm, request, timing.replyMs.stop)
    if (reply.kind !== 'stopped') {
      cleanUp(dir)
      if (reply.kind === 'refused') throw new VmError(reply.message, RECORDER_REFUSED_EXIT)
      if (reply.kind === 'failed') throw new VmError(`the recorder in ${vm} did not stop cleanly: ${reply.message}`, EXIT.software)
      throw unexpected(vm, request, reply)
    }
    try {
      for (const file of reply.files) saveSource(dir, save, file)
    } catch (error) {
      if (!(error instanceof VmError)) throw error
      throw new VmError(`${error.message}. The stopped step's sources stay in ${join(dir, 'out')}`, error.exitCode, {cause: error})
    }
    if (reply.message !== '') deps.stderr(reply.message)
    cleanUp(dir)
    return {guestFiles: reply.guestFiles, logCount: 0}
  }

  const discard = (vm: string, guestFiles: readonly string[]): void => {
    if (guestFiles.length === 0) return
    try {
      const reply = exchangeAndClean(vm, {command: 'discard', files: [...guestFiles]}, timing.replyMs.discard)
      if (reply.kind !== 'done') deps.warn(`could not delete the segment files in ${vm}: ${'message' in reply ? reply.message : reply.kind}`)
    } catch (error) {
      deps.warn(`could not delete the segment files in ${vm}: ${errorText(error)}`)
    }
  }

  const ownerCommand = (vm: string, request: RecorderRequest): number => {
    const reply = exchangeAndClean(vm, request, timing.replyMs.owner)
    switch (reply.kind) {
      case 'done':
        deps.stdout(reply.message)
        return 0
      case 'refused':
        deps.stderr(reply.message)
        return RECORDER_REFUSED_EXIT
      default:
        throw unexpected(vm, request, reply)
    }
  }

  return {
    start,
    stop,
    discard,
    pause: (vm, reason) => ownerCommand(vm, {command: 'pause', reason}),
    resume: vm => ownerCommand(vm, {command: 'resume'}),
    mark: (vm, kind, text) => ownerCommand(vm, {command: 'mark', kind, text}),
    segmentIndex
  }
}
