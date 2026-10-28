import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from './config'
import {flockOn, tryFlockOn} from './admission-lock'
import {rejectionOf} from './test-support/vm-error'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-lock-'))
})

afterEach(() => {
  rmSync(dir, {recursive: true, force: true})
})

describe('tryFlockOn', () => {
  test('takes a free lock, and a second try fails until the first releases it', () => {
    const path = join(dir, 'image-pr-qa-base-win-1.lock')
    const release = tryFlockOn(path)
    expect(release).toBeDefined()
    expect(tryFlockOn(path)).toBeUndefined()
    release?.()
    const again = tryFlockOn(path)
    expect(again).toBeDefined()
    again?.()
  })

  test('does not take a lock that flockOn holds', async () => {
    const path = join(dir, 'image-pr-qa-base-win-1.lock')
    const seen = await flockOn(path, {report: () => {}})(async () => tryFlockOn(path))
    expect(seen).toBeUndefined()
  })

  test('a held try makes flockOn give up with exit 75 at its deadline', async () => {
    const path = join(dir, 'image-pr-qa-base-win-1.lock')
    const release = tryFlockOn(path)
    try {
      const error = await rejectionOf(() => flockOn(path, {report: () => {}, deadlineMs: 0, pollMs: 1})(async () => 'ran'))
      expect(error.exitCode).toBe(EXIT.tempFail)
    } finally {
      release?.()
    }
  })
})
