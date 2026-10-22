import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {MAC_STEPS, stepNames} from '../../image/steps'
import {DEFAULT_PROFILE} from '../../profile-core'
import {createMacImageBuilder, MAC_STEP_NAMES} from './image'

const REQUEST = {
  checkout: undefined,
  profile: {mediaOrigins: [], provisionFiles: [], warm: undefined, worktreePaths: [], signin: DEFAULT_PROFILE.signin, keepCookies: []}
}

const rejectionOf = (action: () => Promise<unknown>): Promise<unknown> =>
  action().then(
    () => undefined,
    (error: unknown) => error
  )

describe('the mac image builder', () => {
  test('has an action for exactly the steps of MAC_STEPS, in table order', () => {
    expect<readonly string[]>(MAC_STEP_NAMES).toEqual(stepNames(MAC_STEPS))
  })

  test('lists the MAC_STEPS table as its steps', () => {
    expect(createMacImageBuilder().steps).toBe(MAC_STEPS)
  })

  test('refuses a step outside its table with 64 before it boots the base', async () => {
    const error = await rejectionOf(() => createMacImageBuilder().runStep('pr-qa-base-mac', 'logon', REQUEST))
    expect(error instanceof VmError ? [error.exitCode, error.message] : error).toEqual([EXIT.usage, `mac has no image step logon; its steps are ${stepNames(MAC_STEPS).join(', ')}`])
  })

  test('refuses warm without a checkout with 64 before it boots the base', async () => {
    const error = await rejectionOf(() => createMacImageBuilder().runStep('pr-qa-base-mac', 'warm', REQUEST))
    expect(error instanceof VmError ? error.exitCode : error).toBe(EXIT.usage)
  })
})
