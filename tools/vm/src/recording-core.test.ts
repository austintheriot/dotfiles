import {describe, expect, test} from 'bun:test'
import {requireStepName} from './naming'
import {keptStepDecision} from './recording-core'

const STEP_1 = requireStepName('1')
const recording = (step: unknown): string => JSON.stringify({step, caption: 'open', startedAt: 0})

describe('keptStepDecision', () => {
  test('keeps the step the host started when the guest recording names the same step', () => {
    expect(keptStepDecision(STEP_1, recording('1'))).toEqual({ok: true, step: STEP_1})
  })

  test('accepts a numeric step that equals the started step, as an older recorder wrote it', () => {
    expect(keptStepDecision(STEP_1, recording(1))).toEqual({ok: true, step: STEP_1})
  })

  for (const guestStep of ['../../victim', '/Users/someone/code', '2', 'x/../1']) {
    test(`refuses the guest step ${guestStep}, because it differs from the step vm record start passed`, () => {
      expect(keptStepDecision(STEP_1, recording(guestStep))).toEqual({
        ok: false,
        reason: `the guest recording names step ${JSON.stringify(guestStep)}, but vm record start started step 1, so vm kept nothing`
      })
    })
  }

  test('refuses when this host started no step', () => {
    expect(keptStepDecision(undefined, recording('1'))).toEqual({ok: false, reason: 'vm record start did not record a step for this VM on this host, so vm kept nothing'})
  })

  test('refuses a recording that is missing, not JSON, or has no step', () => {
    for (const text of [undefined, 'not json', '{}', '[]', 'null']) {
      expect(keptStepDecision(STEP_1, text)).toEqual({ok: false, reason: 'the guest recording.json names no step, so vm kept nothing'})
    }
  })
})
