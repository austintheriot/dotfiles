import {join} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {JsonText} from '../../recording-core'
import type {StepName} from '../../naming'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {COPY_COMPLETE} from '../../vm-types'
import type {IRecorder, SaveSource, StoppedRecording} from '../types'
import {
  GUEST_TIMEOUTS,
  RecorderReply,
  recorderBounds,
  startStep,
  START_POLICY,
  type FrameSample,
  type GuestTimeouts,
  type RecorderBounds,
  type RecorderRequest,
  type SourceFile,
  type StartPolicy
} from './capture-core'
import {guestToolPath, LAUNCH_MS, newRunId} from './exec-core'
import {runToExit, type RunDeps} from './exec'
import type {Share} from './share'

export const RECORDER_TOOL_PATH = guestToolPath('vm-recorder')
const RECORDER_SHARE_DIR = 'recorder'
const CLOCK_DIR = 'clock'
const OUT_DIR = 'out'
const DISMISS_REMINDER = 'vm: dismiss any toast, notification, or prompt on screen before the first action'
const OWNER_LAUNCH_ATTEMPTS = 2
const ECHO_MAX_CHARS = 200
const STOP_LOG = /^stop-\d+\.log$/

// pwsh waits for a GUI-subsystem program, and passes on its stdout, only when the program's output goes down a pipeline.
// The request reaches vm-recorder on stdin, so the script text is fixed and no step, caption, or mark text is in it.
export const RECORDER_SCRIPT = [
  '$vmRequest = [Console]::In.ReadToEnd()',
  `$vmRequest | & '${RECORDER_TOOL_PATH}' request | ForEach-Object { [Console]::Out.WriteLine($_) }`
].join('\n')

export type RecorderTiming = {policy: StartPolicy; probeGapMs: number; pollMs: number; visibleMs: number; guest: GuestTimeouts; launchMs: number}
export const RECORDER_TIMING: RecorderTiming = {policy: START_POLICY, probeGapMs: 1000, pollMs: 50, visibleMs: 5000, guest: GUEST_TIMEOUTS, launchMs: LAUNCH_MS}

export type WinRecorderDeps = RunDeps & {
  sleepSync: (ms: number) => void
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

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const capped = (text: string) => (text.length > ECHO_MAX_CHARS ? `${text.slice(0, ECHO_MAX_CHARS)}...` : text)

// A failed reply is a guest error, such as a share write that failed. Any other kind here breaks the protocol.
const unexpected = (vm: string, request: RecorderRequest, reply: RecorderReply) =>
  reply.kind === 'failed'
    ? new VmError(`vm-recorder in ${vm} failed to ${request.command}: ${reply.message}`, EXIT.software)
    : new VmError(`vm-recorder in ${vm} replied ${reply.kind} to ${request.command}, which vm does not expect`, EXIT.software)

const sameFiles = (left: readonly SourceFile[], right: readonly SourceFile[]) =>
  left.length === right.length && left.every((file, index) => file.name === right[index]?.name && file.bytes === right[index]?.bytes)

export function winRecorder(deps: WinRecorderDeps): IRecorder {
  const timing = deps.timing ?? RECORDER_TIMING
  const bounds: RecorderBounds = recorderBounds(timing.guest, timing.launchMs)

  const cleanUp = (path: string): void => {
    const outcome = deps.files.removeIfContained(path)
    if (!outcome.removed) deps.warn(`vm: left ${path} in the share: ${outcome.reason}`)
  }

  // Every request is one short vm-recorder client run through vm-launcher, which owns the claim, the retry, and the sweep.
  const request = (vm: string, body: RecorderRequest, timeoutMs: number): RecorderReply => {
    const output = (() => {
      try {
        return runToExit(deps, deps.uuidOf(vm), {share: deps.shareFor(vm), body: {kind: 'text', text: RECORDER_SCRIPT}, cwd: 'home', token: 'standard', stdin: encoder.encode(JSON.stringify(body)), timeoutMs})
      } catch (error) {
        if (!(error instanceof VmError)) throw error
        throw new VmError(`vm-recorder in ${vm} gave no reply to ${body.command}: ${error.message}`, error.exitCode, {cause: error})
      }
    })()
    const line = decoder.decode(output.stdout).trim().split(/\r?\n/).at(-1) ?? ''
    const parsed = JsonText.pipe(RecorderReply).safeParse(line)
    if (parsed.success) return parsed.data
    const stderr = decoder.decode(output.stderr).trim()
    throw new VmError(`vm-recorder in ${vm} gave no reply to ${body.command} (exit ${output.code}): ${capped(line || stderr)}`, EXIT.software)
  }

  // vm-recorder own is a GUI program, so prlctl exec returns once it starts, and the owner lives outside any launcher job.
  // Two non-zero codes in a row mean the owner cannot start, so vm says so at once instead of waiting out the start bound.
  const launchFailure = (vm: string): string | undefined => {
    try {
      const result = deps.prlctl.execSync(deps.uuidOf(vm), 'desktop', [RECORDER_TOOL_PATH, 'own'])
      return result.hostCode === 0 ? undefined : `exit ${result.hostCode}: ${result.stderr.trim()}`
    } catch (error) {
      return errorText(error)
    }
  }
  const launchOwner = (vm: string): void => {
    for (let attempt = 1; attempt <= OWNER_LAUNCH_ATTEMPTS; attempt++) {
      const failure = launchFailure(vm)
      if (failure === undefined) return
      if (attempt === OWNER_LAUNCH_ATTEMPTS) throw new VmError(`vm-recorder did not start in ${vm} after ${attempt} prlctl exec calls: ${failure}`, EXIT.unavailable)
    }
  }

  const refuseStart = (vm: string, step: StepName, reason: string): number => {
    deps.stderr(`vm: cannot record step ${step} in ${vm}: ${reason}`)
    return RECORDER_REFUSED_EXIT
  }

  const sweepClockStamps = (dir: string): void => {
    const now = deps.clock()
    for (const name of deps.files.list(dir)) {
      const modified = deps.files.modifiedMs(join(dir, name))
      if (modified !== undefined && now - modified > bounds.host.probe) cleanUp(join(dir, name))
    }
  }

  // The clock offset is the guest clock read just before vm-recorder writes the stamp, less the host clock the share puts on it.
  const probe = (vm: string): {kind: 'sample'; sample: FrameSample; clockOffsetMs: number} | {kind: 'refused'; message: string} => {
    const share = deps.shareFor(vm)
    const clockDir = join(share.hostDir, RECORDER_SHARE_DIR, CLOCK_DIR)
    sweepClockStamps(clockDir)
    const stampName = `${newRunId(deps.randomBytes)}.stamp`
    const stampPath = join(clockDir, stampName)
    deps.files.write(join(clockDir, '.keep'), new Uint8Array())
    try {
      const body: RecorderRequest = {command: 'probe', clockStamp: `${share.guestUnc}\\${RECORDER_SHARE_DIR}\\${CLOCK_DIR}\\${stampName}`}
      const reply = request(vm, body, bounds.host.probe)
      if (reply.kind === 'refused') return {kind: 'refused', message: reply.message}
      if (reply.kind !== 'probed') throw unexpected(vm, body, reply)
      const stampMs = deps.files.modifiedMs(stampPath)
      if (stampMs === undefined) throw new VmError(`vm-recorder in ${vm} wrote no clock stamp at ${stampPath}`, EXIT.software)
      return {kind: 'sample', sample: {...reply.stats, atMs: deps.clock()}, clockOffsetMs: reply.guestMs - stampMs}
    } finally {
      if (deps.files.modifiedMs(stampPath) !== undefined) cleanUp(stampPath)
    }
  }

  // Task 2 saw the display change mode and go black about 21 s after a resume, so vm probes until the capture size holds
  // on lit frames, and the owner checks the frame once more right before ffmpeg starts.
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
      const body: RecorderRequest = {command: 'start', step, caption, expected}
      launchOwner(vm)
      const reply = startedReply(vm, step, body)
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
          throw abandoned(vm, step, unexpected(vm, body, reply))
      }
    }
    return attempt([], [])
  }

  const startedReply = (vm: string, step: StepName, body: RecorderRequest): RecorderReply => {
    try {
      return request(vm, body, bounds.host.start)
    } catch (error) {
      throw error instanceof VmError ? abandoned(vm, step, error) : error
    }
  }

  // A start that fails on the host side can leave the owner recording, so vm stops that capture before it reports the failure.
  // The stop names the step, so a step that was already recording when the start was refused is never ended here.
  const abandoned = (vm: string, step: StepName, error: VmError): VmError => {
    const note = (() => {
      try {
        return cleanupNote(vm, step, request(vm, {command: 'stop', step}, bounds.host.stop))
      } catch (stopError) {
        return `vm could not stop the recorder (${errorText(stopError)}); run vm record stop before the next start`
      }
    })()
    return new VmError(`${error.message}. ${note}`, error.exitCode, {cause: error})
  }

  const cleanupNote = (vm: string, step: StepName, reply: RecorderReply): string => {
    if (reply.kind === 'stopped') {
      const discarded = request(vm, {command: 'discard', files: [...reply.guestFiles]}, bounds.host.discard)
      if (discarded.kind !== 'done') return `vm stopped the capture the recorder had started but could not delete its segments: ${'message' in discarded ? discarded.message : discarded.kind}`
      return 'vm stopped the capture the recorder had started and deleted its segments'
    }
    if (reply.kind === 'failed') return `vm could not stop the recorder (the recorder in ${vm} did not stop cleanly: ${reply.message}); run vm record stop before the next start`
    if (reply.kind !== 'refused') return `vm could not stop the recorder (it replied ${reply.kind} to stop); run vm record stop before the next start`
    switch (reply.reason) {
      case 'no-recording':
        return 'the recorder had no capture running'
      case 'other-step':
        return `${reply.message}, so vm left it alone, and the outcome of this start is unknown`
      case 'no-movie':
        return `The capture the recorder had started has no movie (${reply.message}); run vm record stop before the next start`
      case 'paused':
      case undefined:
        return `the recorder refused to stop step ${step} (${reply.message}); run vm record stop before the next start`
    }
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

  const saveSource = (dir: string, save: SaveSource, file: SourceFile): void => {
    const path = join(dir, file.name)
    waitForBytes(path, file.bytes)
    save(file.name, fd => {
      const written = deps.files.readInto(path, fd, file.bytes)
      if (written !== file.bytes) throw new VmError(`vm: copied ${written} of ${file.bytes} bytes of ${file.name}`, EXIT.ioErr)
      return COPY_COMPLETE
    })
  }

  const stoppedReply = (vm: string): Extract<RecorderReply, {kind: 'stopped'}> => {
    const body: RecorderRequest = {command: 'stop'}
    const reply = (() => {
      try {
        return request(vm, body, bounds.host.stop)
      } catch (error) {
        if (!(error instanceof VmError)) throw error
        throw new VmError(`${error.message}. The step can still be stopping in ${vm}; run vm record stop again to collect its sources`, error.exitCode, {cause: error})
      }
    })()
    if (reply.kind === 'stopped') return reply
    if (reply.kind === 'refused') throw new VmError(reply.message, RECORDER_REFUSED_EXIT)
    if (reply.kind === 'failed') throw new VmError(`the recorder in ${vm} did not stop cleanly: ${reply.message}`, EXIT.software)
    throw unexpected(vm, body, reply)
  }

  // The guest keeps a stopped step until discard, so a stop that fails here can run again and collect the same sources.
  // A failed collect or copy keeps the share folder, so the copies the guest made stay on the host.
  const stop = (vm: string, save: SaveSource): StoppedRecording => {
    const stopped = stoppedReply(vm)
    const share = deps.shareFor(vm)
    const id = newRunId(deps.randomBytes)
    const outDir = join(share.hostDir, RECORDER_SHARE_DIR, OUT_DIR, id)
    const kept = (error: VmError) => new VmError(`${error.message}. The copies so far stay in ${outDir}; run vm record stop again to collect the sources`, error.exitCode, {cause: error})
    const body: RecorderRequest = {command: 'collect', outDir: `${share.guestUnc}\\${RECORDER_SHARE_DIR}\\${OUT_DIR}\\${id}`}
    try {
      const collected = request(vm, body, bounds.host.collect(stopped.files.reduce((sum, file) => sum + file.bytes, 0)))
      if (collected.kind !== 'collected') throw unexpected(vm, body, collected)
      if (!sameFiles(collected.files, stopped.files)) throw new VmError(`vm-recorder in ${vm} collected other files than it stopped`, EXIT.software)
      for (const file of collected.files) saveSource(outDir, save, file)
    } catch (error) {
      throw error instanceof VmError ? kept(error) : error
    }
    if (stopped.message !== '') deps.stderr(stopped.message)
    cleanUp(outDir)
    return {guestFiles: stopped.guestFiles, logCount: stopped.files.filter(file => STOP_LOG.test(file.name)).length}
  }

  const discard = (vm: string, guestFiles: readonly string[]): void => {
    if (guestFiles.length === 0) return
    try {
      const reply = request(vm, {command: 'discard', files: [...guestFiles]}, bounds.host.discard)
      if (reply.kind !== 'done') deps.warn(`could not delete the segment files in ${vm}: ${'message' in reply ? reply.message : reply.kind}`)
    } catch (error) {
      deps.warn(`could not delete the segment files in ${vm}: ${errorText(error)}`)
    }
  }

  const ownerCommand = (vm: string, body: RecorderRequest): number => {
    const reply = request(vm, body, bounds.host.owner)
    switch (reply.kind) {
      case 'done':
        deps.stdout(reply.message)
        return 0
      case 'refused':
        deps.stderr(reply.message)
        return RECORDER_REFUSED_EXIT
      default:
        throw unexpected(vm, body, reply)
    }
  }

  return {
    start,
    stop,
    discard,
    pause: (vm, reason) => ownerCommand(vm, {command: 'pause', reason}),
    resume: vm => ownerCommand(vm, {command: 'resume'}),
    mark: (vm, kind, text) => ownerCommand(vm, {command: 'mark', mark: kind === 'key' ? {kind: 'key', key: text} : {kind: 'note', text}}),
    markInput: (vm, event) => {
      const body: RecorderRequest = {command: 'mark', mark: {kind: 'event', event}}
      const reply = request(vm, body, bounds.host.owner)
      if (reply.kind === 'done') return 'marked'
      if (reply.kind === 'refused') return 'not-recording'
      throw unexpected(vm, body, reply)
    },
    segmentIndex
  }
}
