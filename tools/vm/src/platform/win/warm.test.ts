import {describe, expect, test} from 'bun:test'
import {installsScript} from './warm'

describe('installsScript', () => {
  test('builds the failure message from a single-quoted literal, so nothing in the profile command expands', () => {
    const command = 'npm ci --//registry.npmjs.org/:_authToken=$env:NPM_TOKEN $(whoami)'
    const script = installsScript([{dir: '.', command, lockfile: 'package-lock.json', required: true}], ['NPM_TOKEN'])
    const failureLine = script.split('\n').find(line => line.includes('WriteLine')) ?? ''
    expect(failureLine).toContain(`[Console]::Error.WriteLine('vm: ${command} exited ' + $LASTEXITCODE)`)
    expect(script.split('\n').filter(line => /"[^"\n]*\$env:NPM_TOKEN/.test(line))).toEqual([])
  })
})
