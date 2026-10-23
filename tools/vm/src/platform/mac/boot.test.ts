import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {LAUNCH_TIMEOUT_MS} from '../time-bounds'
import {judgeLaunch, runnerExitError} from './boot'

const LIMIT_LOG = 'The number of VMs exceeds the system limit (other running VMs: pr-qa-64956-mac)\n'

describe('judgeLaunch', () => {
  test('is done once tart list shows the VM running', () => {
    expect(judgeLaunch({running: true, runnerAlive: true, elapsedMs: 0})).toEqual({kind: 'running'})
  })

  test('waits while the runner lives and the bound has not passed', () => {
    expect(judgeLaunch({running: false, runnerAlive: true, elapsedMs: LAUNCH_TIMEOUT_MS - 1})).toEqual({kind: 'wait'})
  })

  test('reports an exited runner that never showed the VM running', () => {
    expect(judgeLaunch({running: false, runnerAlive: false, elapsedMs: 10})).toEqual({kind: 'exited'})
  })

  test('reports a hung runner at the bound', () => {
    expect(judgeLaunch({running: false, runnerAlive: true, elapsedMs: LAUNCH_TIMEOUT_MS})).toEqual({kind: 'hung'})
  })
})

describe('runnerExitError', () => {
  test('maps the limit text to 75', () => {
    expect(runnerExitError('pr-qa-1-mac', LIMIT_LOG).exitCode).toBe(EXIT.tempFail)
  })

  test('names the refusal line, not the last log line, when tart logs more after it', () => {
    const error = runnerExitError('pr-qa-1-mac', `starting\n${LIMIT_LOG}shutting down\n`)
    expect({exitCode: error.exitCode, message: error.message}).toEqual({
      exitCode: EXIT.tempFail,
      message: 'pr-qa-1-mac did not start: the host refused a third macOS guest: The number of VMs exceeds the system limit (other running VMs: pr-qa-64956-mac)'
    })
  })

  test('maps any other exit to 69 and keeps the last log line', () => {
    const error = runnerExitError('pr-qa-1-mac', 'starting\nError: the disk image is locked\n')
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('the disk image is locked')
  })
})
