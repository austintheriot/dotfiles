import {describe, expect, test} from 'bun:test'
import {inputShimScript} from './checkout'

describe('inputShimScript', () => {
  test('keeps the driver beside the shim as cdp.real.mjs and puts the shim at the driver path', () => {
    expect(inputShimScript('.claude/skills/drive-desktop/cdp.mjs', '/Users/admin/qa-video')).toBe(
      "cd ~/wt/'.claude/skills/drive-desktop' && [[ -f 'cdp.mjs' && ! -f cdp.real.mjs ]] && mv 'cdp.mjs' cdp.real.mjs && cp '/Users/admin/qa-video'/cdp-shim.mjs 'cdp.mjs'"
    )
  })

  test('works for a driver at the worktree root', () => {
    expect(inputShimScript('driver.mjs', '/t')).toBe("cd ~/wt/'.' && [[ -f 'driver.mjs' && ! -f cdp.real.mjs ]] && mv 'driver.mjs' cdp.real.mjs && cp '/t'/cdp-shim.mjs 'driver.mjs'")
  })
})
