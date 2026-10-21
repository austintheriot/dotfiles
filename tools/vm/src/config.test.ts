import {describe, expect, test} from 'bun:test'
import {fontsDir, PULL_DIR} from './config'

describe('fontsDir', () => {
  test('gives each VM its own directory under PULL_DIR', () => {
    expect(fontsDir('pr-qa-1-mac')).not.toBe(fontsDir('pr-qa-2-mac'))
    for (const vm of ['pr-qa-1-mac', 'pr-qa-2-mac']) expect(fontsDir(vm).startsWith(`${PULL_DIR}/`)).toBe(true)
  })
})
