import {describe, expect, test} from 'bun:test'
import {requireStepName} from './naming'
import {keptStepDecision} from './recording-core'

const recording = (step: unknown): string => JSON.stringify({step, caption: 'open', startedAt: 0})

describe('keptStepDecision', () => {
  test('keeps the step that the guest recording names', () => {
    expect(keptStepDecision(recording('1'))).toEqual({ok: true, step: requireStepName('1')})
  })

  test('accepts a numeric step, as an older recorder wrote it', () => {
    expect(keptStepDecision(recording(2))).toEqual({ok: true, step: requireStepName('2')})
  })

  for (const guestStep of ['../../victim', '/Users/someone/code', 'x/../1', '.', '..', '', 'a'.repeat(33), 'step one', 'step\u0000']) {
    test(`refuses the guest step ${JSON.stringify(guestStep)}, because it is not a step name`, () => {
      const decision = keptStepDecision(recording(guestStep))
      expect(decision.ok).toBe(false)
      if (!decision.ok) expect(decision.reason).toStartWith(`the guest recording names step ${JSON.stringify(guestStep)}, which is not a step name`)
    })
  }

  test('refuses a recording that is missing, not JSON, or has no step', () => {
    for (const text of [undefined, 'not json', '{}', '[]', 'null']) {
      expect(keptStepDecision(text)).toEqual({ok: false, reason: 'the guest recording.json names no step, so vm kept nothing'})
    }
  })
})
