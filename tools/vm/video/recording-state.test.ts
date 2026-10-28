import {describe, expect, test} from 'bun:test'
import {mkdtempSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {
  FIRST_FRAME_BYTES,
  firstFrameWritten,
  inputMark,
  parseMarkedEvent,
  keptSegments,
  markEvent,
  MARK_SECONDS,
  MAX_SEGMENTS,
  mayStartCapture,
  PAUSE_FILE,
  pauseEvent,
  pauseReason,
  QUICK_DEATH_SECONDS,
  recordingActive,
  REFUSAL,
  STEP_PATTERN
} from './recording-state'

function recordingDir(recording: object | undefined, paused = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa-video-state-'))
  if (recording) writeFileSync(join(dir, 'recording.json'), JSON.stringify(recording))
  if (paused) writeFileSync(join(dir, PAUSE_FILE), JSON.stringify({at: 1, reason: 'human sign-in'}))
  return dir
}

describe('recordingActive', () => {
  test('is true while a recording runs', () => {
    expect(recordingActive(recordingDir({step: '1'}))).toBe(true)
  })

  test('is false with no recording, and after stop', () => {
    expect(recordingActive(recordingDir(undefined))).toBe(false)
    expect(recordingActive(recordingDir({step: '1', stoppedAt: 5}))).toBe(false)
  })

  test('is false while paused, so no input typed during a pause reaches the video', () => {
    expect(recordingActive(recordingDir({step: '1'}, true))).toBe(false)
  })
})

describe('mayStartCapture', () => {
  const idle = {stopRequested: false, paused: false, capturing: false}

  test('allows a restart only when nothing stops it and nothing runs', () => {
    expect(mayStartCapture(idle)).toBe(true)
    expect(mayStartCapture({...idle, stopRequested: true})).toBe(false)
    expect(mayStartCapture({...idle, capturing: true})).toBe(false)
  })

  test('refuses a restart while paused', () => {
    expect(mayStartCapture({...idle, paused: true})).toBe(false)
  })
})

describe('firstFrameWritten', () => {
  const before = new Set(['stale.mov'])

  test('is false until the new capture file exists', () => {
    expect(firstFrameWritten(before, [])).toBe(false)
    expect(firstFrameWritten(before, [{name: 'stale.mov', size: 900_000}])).toBe(false)
  })

  test('is false while the new file holds only the movie header', () => {
    expect(firstFrameWritten(before, [{name: 'new.mov', size: 0}])).toBe(false)
    expect(firstFrameWritten(before, [{name: 'new.mov', size: 36}])).toBe(false)
  })

  test('is true once the new file holds a frame', () => {
    expect(firstFrameWritten(before, [{name: 'new.mov', size: FIRST_FRAME_BYTES}])).toBe(true)
    expect(firstFrameWritten(before, [{name: 'stale.mov', size: 10}, {name: 'new.mov', size: 86_213}])).toBe(true)
  })
})

describe('markEvent', () => {
  test('a key mark is a short Pressed chip with the key parts', () => {
    expect(markEvent({kind: 'key', key: 'Meta+n'}, 10)).toEqual({ok: true, event: {kind: 'key', label: 'Pressed', text: '⌘ N', keys: ['⌘', 'N'], at: 10, endAt: 10 + MARK_SECONDS}})
  })

  test('a note mark is trimmed, and a note longer than the chip refuses', () => {
    expect(markEvent({kind: 'note', text: '  Saved  '}, 10)).toEqual({ok: true, event: {kind: 'note', label: 'Action', text: 'Saved', at: 10, endAt: 10 + MARK_SECONDS}})
    expect(markEvent({kind: 'note', text: 'x'.repeat(41)}, 10)).toEqual({ok: false, reason: 'the note is 41 characters, and the video chip shows at most 40'})
  })

  test('an empty key mark refuses with the mac usage text', () => {
    expect(markEvent({kind: 'key', key: ''}, 10)).toEqual({ok: false, reason: 'usage: mark key <key> | mark note (text on stdin) | mark event (JSON on stdin)'})
  })
})

describe('pauseReason and pauseEvent', () => {
  test('an empty reason is a human sign-in, and a long one refuses', () => {
    expect(pauseReason('  ')).toEqual({ok: true, reason: 'human sign-in'})
    expect(pauseReason('x'.repeat(41))).toEqual({ok: false, reason: 'the reason is 41 characters, and the video chip shows at most 40'})
  })

  test('the pause event spans from the pause to the first frame after resume', () => {
    expect(pauseEvent({at: 5, reason: 'human sign-in'}, 9)).toEqual({kind: 'pause', label: 'Paused', text: 'human sign-in', at: 5, endAt: 9})
  })
})

describe('keptSegments', () => {
  test('drops a segment whose movie is missing or empty', () => {
    const sizes: Record<string, number> = {'a.mov': 10, 'b.mov': 0}
    const segments = [{movie: 'a.mov', startedAt: 1}, {movie: 'b.mov', startedAt: 2}, {movie: 'c.mov', startedAt: 3}]
    expect(keptSegments(segments, path => sizes[path])).toEqual([{movie: 'a.mov', startedAt: 1}])
  })
})

describe('refusal texts', () => {
  test('match the mac recorder word for word', () => {
    expect(REFUSAL.badStep('a b')).toBe("step must be letters, digits, or dashes, got 'a b'")
    expect(REFUSAL.stillRecording('save-note')).toBe('step save-note is still recording. Run stop first.')
    expect(REFUSAL.noRecording).toBe('no recording is running')
    expect(REFUSAL.stopWhilePaused).toBe('the step is paused. Run resume first, so the video ends on the outcome.')
    expect(REFUSAL.noMovie('/v/step.mov')).toBe('no movie at /v/step.mov')
    expect(REFUSAL.markNoRecording).toBe('no recording is running, so the mark was not logged')
    expect(REFUSAL.markWhilePaused).toBe('the recording is paused, so the mark was not logged')
    expect(REFUSAL.pauseNoRecording).toBe('no recording is running, so there is nothing to pause')
    expect(REFUSAL.resumeNoRecording).toBe('no recording is running, so there is nothing to resume')
    expect(REFUSAL.notPaused('save-note')).toBe('step save-note is not paused')
    expect(STEP_PATTERN.test('save-note-2')).toBe(true)
    expect([MAX_SEGMENTS, QUICK_DEATH_SECONDS]).toEqual([50, 2])
  })
})

describe('inputMark', () => {
  const at = 1761200000

  test('a click marks a ring at its point, named as the browser tools name it', () => {
    const click = {kind: 'click', point: {x: 40, y: 50}, button: 'left', double: false, modifiers: []} as const
    expect(inputMark({...click, modifiers: []}, at)).toEqual({kind: 'click', label: 'Click', point: {x: 40, y: 50}, at, endAt: at + MARK_SECONDS})
    expect(inputMark({...click, modifiers: [], double: true}, at)?.label).toBe('Double-click')
    expect(inputMark({...click, modifiers: [], button: 'right'}, at)?.label).toBe('Right-click')
  })

  test('a drag marks a ring where it ends, and names where it started', () => {
    expect(inputMark({kind: 'drag', from: {x: 10, y: 20}, to: {x: 300.4, y: 20}, steps: 12}, at)).toEqual({
      kind: 'click',
      label: 'Drag',
      text: 'from 10, 20',
      point: {x: 300.4, y: 20},
      at,
      endAt: at + MARK_SECONDS
    })
  })

  test('a key marks the key as vm record mark key does', () => {
    const marked = markEvent({kind: 'key', key: 'ControlOrMeta+a'}, at)
    expect(marked.ok).toBe(true)
    expect(inputMark({kind: 'key', key: 'ControlOrMeta+a'}, at)).toEqual(marked.ok ? marked.event : undefined)
  })

  test('typed text never reaches the timeline, because vm input type can carry a password', () => {
    const event = inputMark({kind: 'type', text: 'hunter2', submit: true, field: {x: 5, y: 6}}, at)
    expect(event).toEqual({kind: 'type', label: 'Typed', text: '7 characters, then Enter', point: {x: 5, y: 6}, at, endAt: at + MARK_SECONDS})
    expect(JSON.stringify(event)).not.toContain('hunter2')
  })

  test('a move marks nothing, as a hover does not', () => {
    expect(inputMark({kind: 'move', point: {x: 1, y: 2}}, at)).toBeUndefined()
  })
})

describe('parseMarkedEvent', () => {
  test('an event inputMark built round-trips through its JSON', () => {
    const event = inputMark({kind: 'drag', from: {x: 1, y: 2}, to: {x: 3, y: 4}, steps: 12}, 1761200000)
    if (event === undefined) throw new Error('a drag has a timeline event')
    expect(parseMarkedEvent(JSON.stringify(event))).toEqual({ok: true, event})
  })

  test('anything else is refused, so a bad line never reaches the timeline', () => {
    for (const text of ['garbage', '{}', '{"kind":"drag","at":1,"endAt":2,"label":"x"}', '{"kind":"click","at":2,"endAt":1,"label":"x"}', '{"kind":"click","at":1,"endAt":2,"label":"x","point":{"x":"1","y":2}}']) {
      expect(parseMarkedEvent(text).ok).toBe(false)
    }
  })
})
