import {expect, test} from 'bun:test'
import {dpiAwarenessProblem} from './input-service'

test('per-monitor DPI awareness passes', () => {
  expect(dpiAwarenessProblem(2)).toBeUndefined()
})

test('any other DPI awareness fails closed, because the screen size would be in scaled pixels', () => {
  expect(dpiAwarenessProblem(0)).toBe('the session is DPI unaware, not per-monitor aware, so its screen size and clicks would be in scaled pixels')
  expect(dpiAwarenessProblem(1)).toBe('the session is system DPI aware, not per-monitor aware, so its screen size and clicks would be in scaled pixels')
  expect(dpiAwarenessProblem(-1)).toBe('the session DPI awareness is invalid (-1), not per-monitor aware, so its screen size and clicks would be in scaled pixels')
})
