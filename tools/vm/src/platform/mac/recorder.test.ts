import {describe, expect, test} from 'bun:test'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {COPY_COMPLETE} from '../../vm-types'
import {copySource, createMacRecorder, stopFailure, stopPaths} from './recorder'

describe('stopFailure', () => {
  test('adds no message when the recorder refused and printed its reason', () => {
    const error = stopFailure('pr-qa-1', RECORDER_REFUSED_EXIT)
    expect(error.message).toBe('')
    expect(error.exitCode).toBe(RECORDER_REFUSED_EXIT)
  })

  test('says the recorder did not stop cleanly when it crashed, with exit 70 and not its own code', () => {
    const error = stopFailure('pr-qa-1', 1)
    expect(error.message).toBe('the recorder in pr-qa-1 did not stop cleanly (exit 1)')
    expect(error.exitCode).toBe(EXIT.software)
  })
})

describe('stopPaths', () => {
  test('reads the source paths the recorder printed', () => {
    const printed = JSON.stringify({recording: '/r.json', timeline: '/t.jsonl', movies: ['/a.mov']})
    expect(stopPaths('pr-qa-1', printed)).toEqual({recording: '/r.json', timeline: '/t.jsonl', movies: ['/a.mov'], logs: []})
  })

  test('refuses output that does not match the protocol with exit 70', () => {
    const error = vmErrorFrom(() => stopPaths('pr-qa-1', 'stopped\n'))
    expect(error.exitCode).toBe(EXIT.software)
    expect(error.message).toBe('the recorder in pr-qa-1 printed an unexpected result: stopped')
  })
})

describe('segmentIndex', () => {
  const {segmentIndex} = createMacRecorder()

  test('reads the segment number of a kept segment file', () => {
    expect(segmentIndex('segment-12.mov')).toBe(12)
    expect(segmentIndex('segment-007.mov')).toBe(7)
  })

  test('is undefined for every other file in a kept step directory', () => {
    const names = ['recording.json', 'timeline.jsonl', 'stop-1.log', 'segment-1.mov.part']
    expect(names.map(name => segmentIndex(name))).toEqual([undefined, undefined, undefined, undefined])
  })

  test('refuses a segment file with no segment number, so the render never drops it in silence', () => {
    for (const name of ['segment-.mov', 'segment-one.mov']) {
      const error = vmErrorFrom(() => segmentIndex(name))
      expect(error.exitCode).toBe(EXIT.ioErr)
      expect(error.message).toBe(`${name} looks like a kept segment but has no segment number`)
    }
  })
})

describe('copySource', () => {
  test('fills the descriptor and reports the copy complete', () => {
    const filled: number[] = []
    expect(copySource('pr-qa-1', '/guest/a.mov', fd => (filled.push(fd), {code: 0, stdout: '', stderr: ''}))(7)).toBe(COPY_COMPLETE)
    expect(filled).toEqual([7])
  })

  test('exits 74 when the transfer fails, because the guest file exists and the IO failed', () => {
    const error = vmErrorFrom(() => copySource('pr-qa-1', '/guest/a.mov', () => ({code: 1, stdout: '', stderr: 'agent gone'}))(7))
    expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.ioErr, message: 'could not copy /guest/a.mov from pr-qa-1: agent gone'})
  })
})
