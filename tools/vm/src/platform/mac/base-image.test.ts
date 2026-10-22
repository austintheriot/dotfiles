import {describe, expect, test} from 'bun:test'
import {baseImageState, MARKER_LISTING_SCRIPT} from './base-image'

describe('baseImageState', () => {
  test('reads tart get output', () => {
    expect(baseImageState({code: 0, stdout: '{"State":"running","CPU":4}', stderr: ''})).toBe('running')
    expect(baseImageState({code: 0, stdout: '{"State":"stopped"}', stderr: ''})).toBe('stopped')
  })

  test('treats a failed lookup as missing', () => {
    expect(baseImageState({code: 1, stdout: '', stderr: 'VM "pr-qa-base-mac" not found'})).toBe('missing')
  })

  test('treats unreadable output as running, so nothing boots twice', () => {
    expect(baseImageState({code: 0, stdout: 'garbage', stderr: ''})).toBe('running')
  })
})

describe('MARKER_LISTING_SCRIPT', () => {
  test('hands zsh a $\'\\t\' quote, which prints a real tab that print -r keeps', () => {
    expect(MARKER_LISTING_SCRIPT).toContain('"${file:t}"$\'\\t\'"$(<$file)"')
    expect(MARKER_LISTING_SCRIPT).not.toContain('\t')
  })
})
