import {mkdirSync, renameSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT, videoDir} from '../../config'
import {VmError} from '../../errors'
import {warn} from '../../proc'
import {JsonText, readRecordingStep} from '../../recording-step'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import type {IRecorder} from '../types'
import {VM_BUN, VM_VIDEO_TOOLS} from './constants'
import {tartRun} from './agent-retry'

export function stopFailure(vm: string, code: number): VmError {
  if (code === RECORDER_REFUSED_EXIT) return new VmError('', code)
  return new VmError(`the recorder in ${vm} did not stop cleanly`, code)
}

const RecorderPaths = z.object({
  recording: z.string(),
  timeline: z.string(),
  movies: z.array(z.string()),
  logs: z.array(z.string()).default([]),
  step: z.union([z.string(), z.number()]).optional()
})

const CLI = [VM_BUN, `${VM_VIDEO_TOOLS}/cli.ts`]
const inherit = {stdout: 'inherit', stderr: 'inherit'} as const

// Each step keeps its own sources on the host, because the VM's next record start overwrites
// recording.json and timeline.jsonl. Without them a step's video cannot be edited again.
function stop(vm: string): string {
  const stopped = tartRun(['tart', 'exec', vm, ...CLI, 'stop'], {stderr: 'inherit'})
  if (stopped.code !== 0) throw stopFailure(vm, stopped.code)
  const paths = JsonText.pipe(RecorderPaths).safeParse(stopped.stdout)
  if (!paths.success) throw new VmError(`the recorder in ${vm} printed an unexpected result: ${stopped.stdout.trim()}`, 1)
  const work = join(videoDir(vm), 'incoming')
  rmSync(work, {recursive: true, force: true})
  mkdirSync(work, {recursive: true})
  const fetch = (from: string, to: string) => {
    const copied = tartRun(['tart', 'exec', vm, 'cat', from], {stdout: {file: join(work, to)}})
    if (copied.code !== 0) throw new VmError(`could not copy ${from} from ${vm}`, EXIT.noInput)
  }
  fetch(paths.data.recording, 'recording.json')
  fetch(paths.data.timeline, 'timeline.jsonl')
  paths.data.movies.forEach((movie, index) => fetch(movie, `segment-${index + 1}.mov`))
  paths.data.logs.forEach((log, index) => fetch(log, `stop-${index + 1}.log`))
  const kept = join(videoDir(vm), `step-${readRecordingStep(join(work, 'recording.json'))}`)
  rmSync(kept, {recursive: true, force: true})
  renameSync(work, kept)
  if (paths.data.logs.length > 0) console.error(`capture stop logs (cause still unknown): ${kept}/stop-*.log`)
  const removed = tartRun(['tart', 'exec', vm, 'rm', '-f', ...paths.data.movies, ...paths.data.logs])
  if (removed.code !== 0) warn(`could not delete the movie files in ${vm}: ${removed.stderr.trim()}`)
  return kept
}

export function createMacRecorder(): IRecorder {
  return {
    start: (vm, step, caption) => tartRun(['tart', 'exec', '-i', vm, ...CLI, 'start', step], {stdin: caption, ...inherit}).code,
    stop,
    pause: (vm, reason) => tartRun(['tart', 'exec', '-i', vm, ...CLI, 'pause'], {stdin: reason, ...inherit}).code,
    resume: vm => tartRun(['tart', 'exec', vm, ...CLI, 'resume'], inherit).code,
    mark: (vm, kind, text) =>
      kind === 'key'
        ? tartRun(['tart', 'exec', vm, ...CLI, 'mark', 'key', text], inherit).code
        : tartRun(['tart', 'exec', '-i', vm, ...CLI, 'mark', 'note'], {stdin: text, ...inherit}).code,
    segmentIndex
  }
}

const SEGMENT_FILE = /^segment-(.*)\.mov$/
const SEGMENT_NUMBER = /^\d+$/

function segmentIndex(file: string): number | undefined {
  const number = SEGMENT_FILE.exec(file)?.[1]
  if (number === undefined) return undefined
  if (!SEGMENT_NUMBER.test(number)) throw new VmError(`${file} looks like a kept segment but has no segment number`, EXIT.ioErr)
  return Number(number)
}
