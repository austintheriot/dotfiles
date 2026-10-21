import {describe, expect, test} from 'bun:test'
import {inputShimScript} from './checkout'

describe('inputShimScript', () => {
  test('names the driver directory and file shell-quoted and copies the shim from the tools directory', () => {
    const script = inputShimScript('.claude/skills/drive-desktop/cdp.mjs', '/Users/admin/qa-video')
    expect(script).toContain("'.claude/skills/drive-desktop'")
    expect(script).toContain("'cdp.mjs'")
    expect(script).toContain("'/Users/admin/qa-video'")
    expect(script).toMatch(/cdp-shim\.mjs/)
  })

  test('is a no-op guard when cdp.real.mjs already exists', () => {
    expect(inputShimScript('driver.mjs', '/t')).toContain('! -f cdp.real.mjs')
  })

  test('works for a driver at the worktree root', () => {
    expect(inputShimScript('driver.mjs', '/t')).toContain("'.'")
  })
})
