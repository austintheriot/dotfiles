import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {keyLabel, keyParts, NOTE_MAX, textLength, type TimelineEvent} from './core'

export const PAUSE_FILE = 'paused'

export function recordingActive(dir: string): boolean {
  const path = join(dir, 'recording.json')
  if (!existsSync(path) || existsSync(join(dir, PAUSE_FILE))) return false
  try {
    const state: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return typeof state === 'object' && state !== null && !('stoppedAt' in state)
  } catch {
    return false
  }
}

export function mayStartCapture(state: {stopRequested: boolean; paused: boolean; capturing: boolean}): boolean {
  return !state.stopRequested && !state.paused && !state.capturing
}

export const RECORDER_REFUSED_EXIT = 65
export const FIRST_FRAME_BYTES = 4096
export type CaptureFile = {name: string; size: number}

// screencapture writes its movie to a temporary file and moves it into place only at stop. The new
// file holds a header of a few bytes until the first frame arrives.
export function firstFrameWritten(before: ReadonlySet<string>, listing: readonly CaptureFile[]): boolean {
  return listing.some(file => !before.has(file.name) && file.size >= FIRST_FRAME_BYTES)
}

// The recorder state machine that the mac cli.ts and the Windows vm-recorder share. Exact texts are part of the contract.
export const STEP_PATTERN = /^[A-Za-z0-9-]+$/
export const MARK_SECONDS = 0.3
export const MAX_SEGMENTS = 50
export const QUICK_DEATH_SECONDS = 2
export const DEFAULT_PAUSE_REASON = 'human sign-in'

export const REFUSAL = {
  badStep: (step: string) => `step must be letters, digits, or dashes, got '${step}'`,
  stillRecording: (step: string) => `step ${step} is still recording. Run stop first.`,
  noRecording: 'no recording is running',
  stopWhilePaused: 'the step is paused. Run resume first, so the video ends on the outcome.',
  noMovie: (movie: string) => `no movie at ${movie}`,
  markNoRecording: 'no recording is running, so the mark was not logged',
  markWhilePaused: 'the recording is paused, so the mark was not logged',
  markUsage: 'usage: mark key <key> | mark note (text on stdin)',
  pauseNoRecording: 'no recording is running, so there is nothing to pause',
  resumeNoRecording: 'no recording is running, so there is nothing to resume',
  notPaused: (step: string) => `step ${step} is not paused`,
  tooLong: (what: 'note' | 'reason', length: number) => `the ${what} is ${length} characters, and the video chip shows at most ${NOTE_MAX}`
} as const

export type RecordingSegment = {movie: string; startedAt: number; resumed?: true}
export type PendingPause = {at: number; reason: string}
export type MarkInput = {kind: 'key'; key: string} | {kind: 'note'; text: string}
export type Checked<Value> = {ok: true} & Value | {ok: false; reason: string}

export function markEvent(input: MarkInput, at: number): Checked<{event: TimelineEvent}> {
  const span = {at, endAt: at + MARK_SECONDS}
  if (input.kind === 'key' && input.key === '') return {ok: false, reason: REFUSAL.markUsage}
  if (input.kind === 'key') return {ok: true, event: {kind: 'key', label: 'Pressed', text: keyLabel(input.key), keys: keyParts(input.key), ...span}}
  const note = input.text.trim()
  if (textLength(note) > NOTE_MAX) return {ok: false, reason: REFUSAL.tooLong('note', textLength(note))}
  return {ok: true, event: {kind: 'note', label: 'Action', text: note, ...span}}
}

export function pauseReason(text: string): Checked<{reason: string}> {
  const reason = text.trim() || DEFAULT_PAUSE_REASON
  return textLength(reason) > NOTE_MAX ? {ok: false, reason: REFUSAL.tooLong('reason', textLength(reason))} : {ok: true, reason}
}

export const pauseEvent = (pending: PendingPause, endAt: number): TimelineEvent => ({kind: 'pause', label: 'Paused', text: pending.reason, at: pending.at, endAt})

export const keptSegments = <Segment extends {movie: string}>(segments: readonly Segment[], sizeOf: (movie: string) => number | undefined): Segment[] =>
  segments.filter(segment => (sizeOf(segment.movie) ?? 0) > 0)
