import {describe, expect, test} from 'bun:test'
import {MAC_STEPS, parseHostImageState, parseMarkerListing, stepNames} from './steps'

describe('parseMarkerListing', () => {
  test('reads one step per line', () => {
    const listing = ['grant\t{"at":"2026-10-14T10:00:00.000Z","inputs":{"agent":"/opt/a"}}', 'signin\t{"at":"2026-10-14T11:00:00.000Z","inputs":{}}', ''].join('\n')
    expect(parseMarkerListing(listing, stepNames(MAC_STEPS))).toEqual({
      grant: {at: '2026-10-14T10:00:00.000Z', inputs: {agent: '/opt/a'}},
      signin: {at: '2026-10-14T11:00:00.000Z', inputs: {}}
    })
  })

  test('skips unknown steps and broken lines', () => {
    expect(parseMarkerListing('other\t{"at":"x","inputs":{}}\ngrant\tnot json\n', stepNames(MAC_STEPS))).toEqual({})
  })

  test('keeps the steps of the table it is given', () => {
    expect(parseMarkerListing('other\t{"at":"x","inputs":{}}\n', ['other'])).toEqual({other: {at: 'x', inputs: {}}})
  })
})

describe('MAC_STEPS', () => {
  test('lists the mac steps in build order', () => {
    expect(stepNames(MAC_STEPS)).toEqual(['provision', 'grant', 'audio', 'approve', 'warm', 'signin'])
  })
})

describe('parseHostImageState', () => {
  test('starts empty without a file', () => {
    expect(parseHostImageState(undefined)).toEqual({bases: {}})
  })

  test('starts empty on a file of the wrong shape', () => {
    expect(parseHostImageState({steps: 'x'})).toEqual({bases: {}})
    expect(parseHostImageState([])).toEqual({bases: {}})
  })

  test('reads the old single-base shape as the state of pr-qa-base-mac', () => {
    const old = {steps: {grant: {at: 'x', inputs: {}}}, google: {state: 'signed-in' as const, at: 'y'}}
    expect(parseHostImageState(old)).toEqual({bases: {'pr-qa-base-mac': old}})
  })

  test('reads the old shape without a Google state', () => {
    expect(parseHostImageState({steps: {signin: {at: 'x', inputs: {}}}})).toEqual({bases: {'pr-qa-base-mac': {steps: {signin: {at: 'x', inputs: {}}}}}})
  })

  test('keeps every base of the keyed shape', () => {
    const state = {
      bases: {
        'pr-qa-base-mac': {steps: {grant: {at: 'x', inputs: {}}}, google: {state: 'signed-out' as const, at: 'y'}},
        'pr-qa-base-win-1': {steps: {logon: {at: 'z', inputs: {}}}}
      }
    }
    expect(parseHostImageState(state)).toEqual(state)
  })
})
