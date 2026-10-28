import {describe, expect, test} from 'bun:test'
import {fakePrlctl, fakeVm, memoryGuest, type GuestCall} from './fake-prlctl'
import {AGENT_SCRIPT, CLOCK_SCRIPT, guestProbe, STEP_CLOCK_SCRIPT} from './probe'

const encoder = new TextEncoder()

function setup(options: {state?: 'running' | 'suspended'; guestMs?: number; agentCode?: number} = {}) {
  const time = {nowMs: 1_000_000}
  const guestClock = {ms: options.guestMs ?? 1_000_500}
  const calls: GuestCall[] = []
  const powershell = (call: GuestCall) => {
    calls.push(call)
    const script = call.argv.at(-1)
    time.nowMs += 100
    if (script === AGENT_SCRIPT) return {code: options.agentCode ?? 0}
    if (script === CLOCK_SCRIPT) return {code: 0, stdout: encoder.encode(String(guestClock.ms))}
    if (script === STEP_CLOCK_SCRIPT) {
      guestClock.ms = Number(new TextDecoder().decode(call.stdin))
      return {code: 0}
    }
    return {code: 1, stderr: 'unknown script'}
  }
  const vm = fakeVm({name: 'pr-qa-7-win', state: options.state ?? 'running'})
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {'powershell.exe': powershell}})})
  const probe = guestProbe(prlctl, () => time.nowMs, vm.uuid)
  return {probe, calls, guestClock, time}
}

describe('the win guest probe', () => {
  test('the agent is ready when a guest command runs', () => {
    expect(setup().probe.agentReady()).toBe(true)
  })

  test('the agent is not ready while prlctl exec fails', () => {
    expect(setup({state: 'suspended'}).probe.agentReady()).toBe(false)
    expect(setup({agentCode: 1}).probe.agentReady()).toBe(false)
  })

  test('the clock offset is the guest time minus the midpoint of the host call', () => {
    const world = setup({guestMs: 1_000_550})
    expect(world.probe.clockOffsetMs()).toBe(500)
  })

  test('a clock read that is not a number throws, so the hypervisor counts it as not ready', () => {
    const world = setup()
    world.guestClock.ms = Number.NaN
    expect(() => world.probe.clockOffsetMs()).toThrow('guest clock')
  })

  test('stepping the clock hands the host time to the guest on stdin, as SYSTEM', () => {
    const world = setup({guestMs: 5})
    world.probe.stepClock()
    expect(world.guestClock.ms).toBe(1_000_000)
    expect(world.calls.at(-1)?.user).toBe('system')
  })
})
