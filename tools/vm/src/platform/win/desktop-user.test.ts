import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {DESKTOP_USER_DEADLINE_MS, DESKTOP_USER_QUERY, waitForDesktopUser} from './desktop-user'
import {fakePrlctl, fakeVm, memoryGuest, type GuestProgram} from './fake-prlctl'

const VM = 'pr-qa-7-win'
const encoder = new TextEncoder()

function setup(answer: (nowMs: number) => ReturnType<GuestProgram>) {
  const time = {nowMs: 0}
  const queries = {count: 0}
  const powershell: GuestProgram = call => {
    if (!call.argv.includes(DESKTOP_USER_QUERY)) return {code: 1, stderr: 'not the desktop user query'}
    queries.count += 1
    return answer(time.nowMs)
  }
  const vm = fakeVm({name: VM, state: 'running'})
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {'powershell.exe': powershell}})})
  const deps = {prlctl, clock: () => time.nowMs, sleep: async (ms: number) => void (time.nowMs += ms)}
  return {wait: () => waitForDesktopUser(deps, vm.uuid, VM), time, queries}
}

async function rejection(action: () => Promise<unknown>): Promise<VmError> {
  try {
    await action()
  } catch (error) {
    if (error instanceof VmError) return error
    throw error
  }
  throw new Error('expected a VmError, but the wait returned')
}

describe('waitForDesktopUser', () => {
  test('returns the user once the automatic sign-in finishes', async () => {
    const world = setup(nowMs => ({code: 0, stdout: encoder.encode(nowMs >= 20_000 ? 'PC\\qa\r\n' : '\r\n')}))
    expect(await world.wait()).toBe('PC\\qa')
    expect(world.time.nowMs).toBeGreaterThanOrEqual(20_000)
  })

  test('waits the whole bound while no user is signed in, then names the VM and exits 69', async () => {
    const world = setup(() => ({code: 0, stdout: encoder.encode('')}))
    const error = await rejection(world.wait)
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain(`${VM} has no desktop user signed in`)
    expect(world.time.nowMs).toBeGreaterThanOrEqual(DESKTOP_USER_DEADLINE_MS)
  })

  test('a failed prlctl exec ends the wait at once with its own error, not a sign-in error', async () => {
    const world = setup(() => ({code: 255, stderr: 'Failed to execute the command: PrlJob_GetRetCode: Invalid argument'}))
    const error = await rejection(world.wait)
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('PrlJob_GetRetCode: Invalid argument')
    expect(error.message).not.toContain('no desktop user signed in')
    expect(world.queries.count).toBe(1)
    expect(world.time.nowMs).toBe(0)
  })
})
