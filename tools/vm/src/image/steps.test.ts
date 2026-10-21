import {describe, expect, test} from 'bun:test'
import {parseHostImageState, parseMarkerListing} from './steps'

describe('parseMarkerListing', () => {
  test('reads one step per line', () => {
    const listing = ['grant\t{"at":"2026-10-14T10:00:00.000Z","inputs":{"agent":"/opt/a"}}', 'signin\t{"at":"2026-10-14T11:00:00.000Z","inputs":{}}', ''].join('\n')
    expect(parseMarkerListing(listing)).toEqual({
      grant: {at: '2026-10-14T10:00:00.000Z', inputs: {agent: '/opt/a'}},
      signin: {at: '2026-10-14T11:00:00.000Z', inputs: {}}
    })
  })

  test('skips unknown steps and broken lines', () => {
    expect(parseMarkerListing('other\t{"at":"x","inputs":{}}\ngrant\tnot json\n')).toEqual({})
  })
})

describe('parseHostImageState', () => {
  test('starts empty without a file', () => {
    expect(parseHostImageState(undefined)).toEqual({steps: {}})
  })

  test('starts empty on a broken file', () => {
    expect(parseHostImageState('{')).toEqual({steps: {}})
  })

  test('keeps steps and the Google state', () => {
    const state = {steps: {grant: {at: 'x', inputs: {}}}, google: {state: 'signed-in' as const, at: 'y'}}
    expect(parseHostImageState(JSON.stringify(state))).toEqual(state)
  })
})
