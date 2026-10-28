import {z} from 'zod'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {warn, type RunResult} from '../../proc'
import {JsonText} from '../../recording-core'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {COPY_COMPLETE, type CopyComplete} from '../../vm-types'
import type {IRecorder, SaveSource, StoppedRecording} from '../types'
import {VM_BUN, VM_VIDEO_TOOLS} from './constants'
import {tartCopyToFd, tartRun} from './agent-retry'

export function stopFailure(vm: string, code: number): VmError {
  if (code === RECORDER_REFUSED_EXIT) return new VmError('', code)
  return new VmError(`the recorder in ${vm} did not stop cleanly (exit ${code})`, EXIT.software)
}

const RecorderPaths = z.object({
  recording: z.string(),
  timeline: z.string(),
  movies: z.array(z.string()),
  logs: z.array(z.string()).default([])
})

export function stopPaths(vm: string, stdout: string): z.infer<typeof RecorderPaths> {
  const paths = JsonText.pipe(RecorderPaths).safeParse(stdout)
  if (!paths.success) throw new VmError(`the recorder in ${vm} printed an unexpected result: ${stdout.trim()}`, EXIT.software)
  return paths.data
}

export const copySource =
  (vm: string, from: string, copy: (fd: number) => RunResult) =>
  (fd: number): CopyComplete => {
    const copied = copy(fd)
    if (copied.code !== 0) throw new VmError(`could not copy ${from} from ${vm}: ${copied.stderr.trim()}`, EXIT.ioErr)
    return COPY_COMPLETE
  }

const CLI = [VM_BUN, `${VM_VIDEO_TOOLS}/cli.ts`]
const inherit = {stdout: 'inherit', stderr: 'inherit'} as const

// Each step keeps its own sources on the host, because the VM's next record start overwrites
// recording.json and timeline.jsonl. Without them a step's video cannot be edited again.
function stop(vm: string, save: SaveSource): StoppedRecording {
  const stopped = tartRun(['tart', 'exec', vm, ...CLI, 'stop'], {stderr: 'inherit'})
  if (stopped.code !== 0) throw stopFailure(vm, stopped.code)
  const paths = stopPaths(vm, stopped.stdout)
  const fetch = (from: string, to: string) => save(to, copySource(vm, from, fd => tartCopyToFd(['tart', 'exec', vm, 'cat', from], fd)))
  fetch(paths.recording, 'recording.json')
  fetch(paths.timeline, 'timeline.jsonl')
  paths.movies.forEach((movie, index) => fetch(movie, `segment-${index + 1}.mov`))
  paths.logs.forEach((log, index) => fetch(log, `stop-${index + 1}.log`))
  return {guestFiles: [...paths.movies, ...paths.logs], logCount: paths.logs.length}
}

function discard(vm: string, guestFiles: readonly string[]): void {
  if (guestFiles.length === 0) return
  const removed = tartRun(['tart', 'exec', vm, 'rm', '-f', ...guestFiles])
  if (removed.code !== 0) warn(`could not delete the movie files in ${vm}: ${removed.stderr.trim()}`)
}

export function createMacRecorder(): IRecorder {
  return {
    start: (vm, step, caption) => tartRun(['tart', 'exec', '-i', vm, ...CLI, 'start', step], {stdin: caption, ...inherit}).code,
    stop,
    discard,
    pause: (vm, reason) => tartRun(['tart', 'exec', '-i', vm, ...CLI, 'pause'], {stdin: reason, ...inherit}).code,
    resume: vm => tartRun(['tart', 'exec', vm, ...CLI, 'resume'], inherit).code,
    mark: (vm, kind, text) =>
      kind === 'key'
        ? tartRun(['tart', 'exec', vm, ...CLI, 'mark', 'key', text], inherit).code
        : tartRun(['tart', 'exec', '-i', vm, ...CLI, 'mark', 'note'], {stdin: text, ...inherit}).code,
    markInput: (vm, event) => {
      const result = tartRun(['tart', 'exec', '-i', vm, ...CLI, 'mark', 'event'], {stdin: JSON.stringify(event)})
      if (result.code === 0) return 'marked'
      if (result.code === RECORDER_REFUSED_EXIT) return 'not-recording'
      throw new Error(`vm-recorder mark event exited ${result.code}: ${result.stderr.trim()}`)
    },
    segmentIndex
  }
}

const SEGMENT_FILE = /^segment-(.*)\.mov$/
const SEGMENT_NUMBER = /^\d+$/

function segmentIndex(file: string): number | undefined {
  const suffix = SEGMENT_FILE.exec(file)?.[1]
  if (suffix === undefined) return undefined
  if (!SEGMENT_NUMBER.test(suffix)) throw new VmError(`${file} looks like a kept segment but has no segment number`, EXIT.ioErr)
  return Number(suffix)
}
