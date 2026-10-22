import {describe, expect, test} from 'bun:test'
import {withinBound, type StartTimer} from './bound'

const fakeTimers = () => {
  const pending = new Set<() => void>()
  const startTimer: StartTimer = action => {
    pending.add(action)
    return () => void pending.delete(action)
  }
  const fire = () => [...pending].forEach(action => action())
  return {startTimer, pending, fire}
}

describe('withinBound', () => {
  test('returns the result and leaves no timer pending when the work ends first', async () => {
    const fake = fakeTimers()
    expect(await withinBound(Promise.resolve(3), 60_000, fake.startTimer)).toBe(3)
    expect(fake.pending.size).toBe(0)
  })

  test('returns undefined when the bound passes first', async () => {
    const fake = fakeTimers()
    const outcome = withinBound(new Promise<number>(() => {}), 60_000, fake.startTimer)
    fake.fire()
    expect(await outcome).toBeUndefined()
  })
})
