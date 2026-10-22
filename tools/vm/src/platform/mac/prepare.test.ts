import {describe, expect, test} from 'bun:test'
import {CHROME_PORT} from './constants'
import {readyReport} from './prepare'

describe('readyReport', () => {
  test('prints the ready line with the Chrome port on stdout when Chrome opened it', () => {
    expect(readyReport('pr-qa-7-mac', true)).toEqual({stdout: [`pr-qa-7-mac ready, Chrome on port ${CHROME_PORT}`], stderr: []})
  })

  test('puts the Chrome warning on its own line that starts with WARNING:, so callers that match the prefix see it', () => {
    const report = readyReport('pr-qa-7-mac', false)
    expect(report).toEqual({stdout: [], stderr: ['pr-qa-7-mac ready', `WARNING: Chrome did not open port ${CHROME_PORT}, so qa-browser will fail`]})
  })
})
