import {describe, expect, test} from 'bun:test'
import {macExecScript} from './guest'

describe('macExecScript', () => {
  test('puts the command line verbatim after a cd that exits when it fails', () => {
    const script = macExecScript('a; b')
    const newline = script.indexOf('\n')
    expect(script.slice(newline + 1)).toBe('a; b')
    const guard = script.slice(0, newline)
    expect(guard).toContain('|| exit')
    expect(guard).not.toContain('&&')
  })

  test('exits 66 when the checkout is missing', () => {
    expect(macExecScript('true')).toStartWith('cd ~/wt || exit 66\n')
  })
})
