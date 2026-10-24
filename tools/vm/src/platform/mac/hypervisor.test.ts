import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {createFakeTart} from '../../test-support/fake-tart'
import {vmErrorFrom} from '../../test-support/vm-error'
import type {IHypervisor} from '../types'
import {AGENT_PROBE_TIMEOUT_MS, TART_CLONE_TIMEOUT_MS, TART_DELETE_TIMEOUT_MS, TART_LIST_TIMEOUT_MS, TART_RENAME_TIMEOUT_MS, TART_STOP_TIMEOUT_MS} from '../time-bounds'
import {createMacHypervisor} from './hypervisor'

describe('listVms', () => {
  test('reports every VM with its state', () => {
    const tart = createFakeTart({'pr-qa-1': 'running', 'pr-qa-base': 'stopped'})
    expect(createMacHypervisor(tart.runner).listVms()).toEqual([
      {name: 'pr-qa-1', state: 'running'},
      {name: 'pr-qa-base', state: 'stopped'}
    ])
  })

  test('exits unavailable and keeps the cause when tart cannot start', () => {
    const tart = createFakeTart({'pr-qa-1': 'running'}, {list: 'cannot-start'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner).listVms())
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('tart list could not start: Executable not found in $PATH: "tart"')
    expect(error.cause).toBeInstanceOf(Error)
  })
})

describe('destroy', () => {
  test('removes the VM from tart', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped', 'pr-qa-2': 'running'})
    createMacHypervisor(tart.runner).destroy('pr-qa-1')
    expect([...tart.table.keys()]).toEqual(['pr-qa-2'])
  })

  test('counts a VM that tart removed despite a failed delete as deleted', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'}, {delete: 'fails-after-removing'})
    createMacHypervisor(tart.runner).destroy('pr-qa-1')
    expect(tart.table.has('pr-qa-1')).toBe(false)
  })

  test('fails with the tart error when the VM is still listed', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'}, {delete: 'fails'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner).destroy('pr-qa-1'))
    expect(error.message).toBe('tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy')
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(tart.table.has('pr-qa-1')).toBe(true)
  })

  test('keeps the delete error and chains the list failure as its cause when tart list then fails', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'}, {delete: 'fails', list: 'fails'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner).destroy('pr-qa-1'))
    expect(error.message).toBe('tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy')
    expect(error.cause).toBeInstanceOf(VmError)
    expect(error.cause instanceof VmError && [error.cause.exitCode, error.cause.message]).toEqual([EXIT.unavailable, 'tart list failed: tart list: the VM store is locked'])
    expect(tart.table.has('pr-qa-1')).toBe(true)
  })

  test('chains a tart list that cannot start under the delete error', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'}, {delete: 'fails', list: 'cannot-start'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner).destroy('pr-qa-1'))
    expect(error.cause instanceof VmError && error.cause.message).toBe('tart list could not start: Executable not found in $PATH: "tart"')
  })
})

describe('rename', () => {
  test('moves the VM to its new name in tart', () => {
    const tart = createFakeTart({'pr-qa-base': 'stopped'})
    createMacHypervisor(tart.runner).rename('pr-qa-base', 'pr-qa-base-mac')
    expect([...tart.table]).toEqual([['pr-qa-base-mac', 'stopped']])
  })

  test('exits 69 with the tart error when the new name is taken', () => {
    const tart = createFakeTart({'pr-qa-base': 'stopped', 'pr-qa-base-mac': 'stopped'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner).rename('pr-qa-base', 'pr-qa-base-mac'))
    expect({exitCode: error.exitCode, message: error.message}).toEqual({exitCode: EXIT.unavailable, message: 'tart rename pr-qa-base pr-qa-base-mac failed: the VM "pr-qa-base-mac" already exists'})
    expect([...tart.table.keys()]).toEqual(['pr-qa-base', 'pr-qa-base-mac'])
  })
})

describe('launch', () => {
  test('returns once tart list shows the VM running', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'})
    createMacHypervisor(tart.runner, tart).launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    expect(tart.table.get('pr-qa-1-mac')).toBe('running')
    expect(tart.launched).toEqual([{vm: 'pr-qa-1-mac', flags: ['--no-graphics', '--no-audio', '--net-softnet']}])
  })

  test('exits 75 when tart run exits at the host VM limit', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {launch: 'exits-at-limit'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner, tart).launch('pr-qa-1-mac', {window: true, network: 'shared', mic: 'none'}))
    expect(error.exitCode).toBe(EXIT.tempFail)
    expect(tart.table.get('pr-qa-1-mac')).toBe('stopped')
  })

  test('exits 69 when tart run exits for another reason', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {launch: 'exits'})
    expect(vmErrorFrom(() => createMacHypervisor(tart.runner, tart).launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})).exitCode).toBe(EXIT.unavailable)
  })

  test('kills a runner that is still alive at the bound and exits 69', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {launch: 'hangs'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner, tart).launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'}))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('30 s')
    expect(tart.runs.get('pr-qa-1-mac')?.isAlive()).toBe(false)
    expect(tart.clock.now()).toBe(30_000)
  })
})

const agentWaitError = async (waiting: Promise<void>): Promise<VmError> => {
  const outcome = await waiting.then(
    () => undefined,
    (error: unknown) => error
  )
  if (outcome instanceof VmError) return outcome
  throw new Error(`expected a VmError, got ${String(outcome)}`)
}

describe('waitForAgent', () => {
  test('returns once the guest agent answers', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    await hypervisor.waitForAgent('pr-qa-1-mac')
    expect(tart.clock.now()).toBe(0)
  })

  test('gives the event loop a turn between probes, so a signal listener runs during the wait', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {agent: 'silent'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    const waiting = hypervisor.waitForAgent('pr-qa-1-mac')
    setImmediate(() => void (tart.failures.agent = 'answers'))
    await waiting
    expect(tart.clock.now()).toBeLessThan(180_000)
  })

  test('bounds each agent probe, so a probe that hangs counts as no answer and the wait still ends', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {agent: 'hangs'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    const error = await agentWaitError(hypervisor.waitForAgent('pr-qa-1-mac'))
    expect(error.message).toContain('never answered')
    const probes = tart.bounds.filter(call => call.verb === 'exec')
    expect(probes.length).toBeGreaterThan(1)
    expect(new Set(probes.map(call => call.timeoutMs))).toEqual(new Set([AGENT_PROBE_TIMEOUT_MS]))
  })

  test('ends the wait within 180 s plus one probe, even when every probe hangs to its bound', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {agent: 'hangs'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    const error = await agentWaitError(hypervisor.waitForAgent('pr-qa-1-mac'))
    expect(error.message).toBe('guest agent in pr-qa-1-mac never answered within 180 s')
    expect(tart.clock.now()).toBeLessThanOrEqual(180_000 + AGENT_PROBE_TIMEOUT_MS)
  })

  test('exits 69 when the agent never answers', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {agent: 'silent'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    const error = await agentWaitError(hypervisor.waitForAgent('pr-qa-1-mac'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('never answered')
  })

  test('exits 69 with the log line when the runner dies before the agent answers', async () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {agent: 'silent'})
    const hypervisor = createMacHypervisor(tart.runner, tart)
    hypervisor.launch('pr-qa-1-mac', {window: false, network: 'isolated', mic: 'none'})
    tart.runs.get('pr-qa-1-mac')?.kill()
    const error = await agentWaitError(hypervisor.waitForAgent('pr-qa-1-mac'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('pr-qa-1-mac did not start')
  })
})

describe('tart commands under a time bound', () => {
  const hung = [
    {verb: 'list', bound: TART_LIST_TIMEOUT_MS, act: (hypervisor: IHypervisor) => hypervisor.listVms(), message: `tart list --format json ran longer than its ${TART_LIST_TIMEOUT_MS / 1000} s bound, so vm killed it`},
    {verb: 'clone', bound: TART_CLONE_TIMEOUT_MS, act: (hypervisor: IHypervisor) => hypervisor.clone('pr-qa-base-mac', 'pr-qa-1-mac'), message: `pr-qa-1-mac: tart clone pr-qa-base-mac pr-qa-1-mac ran longer than its ${TART_CLONE_TIMEOUT_MS / 1000} s bound, so vm killed it`},
    {verb: 'stop', bound: TART_STOP_TIMEOUT_MS, act: (hypervisor: IHypervisor) => hypervisor.stop('pr-qa-1-mac'), message: `pr-qa-1-mac: tart stop pr-qa-1-mac ran longer than its ${TART_STOP_TIMEOUT_MS / 1000} s bound, so vm killed it`},
    {verb: 'delete', bound: TART_DELETE_TIMEOUT_MS, act: (hypervisor: IHypervisor) => hypervisor.destroy('pr-qa-1-mac'), message: `pr-qa-1-mac: tart delete pr-qa-1-mac ran longer than its ${TART_DELETE_TIMEOUT_MS / 1000} s bound, so vm killed it`},
    {verb: 'rename', bound: TART_RENAME_TIMEOUT_MS, act: (hypervisor: IHypervisor) => hypervisor.rename('pr-qa-1-mac', 'pr-qa-2-mac'), message: `pr-qa-1-mac: tart rename pr-qa-1-mac pr-qa-2-mac ran longer than its ${TART_RENAME_TIMEOUT_MS / 1000} s bound, so vm killed it`}
  ] as const

  for (const {verb, bound, act, message} of hung) {
    test(`exits 69 and names the command, the bound, and the VM when tart ${verb} hangs`, () => {
      const tart = createFakeTart({'pr-qa-1-mac': 'running'}, {[verb]: 'hangs'})
      const error = vmErrorFrom(() => act(createMacHypervisor(tart.runner, tart)))
      expect({exitCode: error.exitCode, message: error.message}).toEqual({exitCode: EXIT.unavailable, message})
      expect(tart.bounds.filter(call => call.verb === verb)).toEqual([{verb, timeoutMs: bound}])
    })
  }
})

describe('a teardown tart command that a signal kills', () => {
  test('retries tart stop once within what is left of its bound, so a second Ctrl-C does not leave the VM running', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'}, {stop: 'killed-once'})
    expect(createMacHypervisor(tart.runner, tart).stop('pr-qa-1-mac')).toEqual({ok: true})
    expect(tart.table.get('pr-qa-1-mac')).toBe('stopped')
    expect(tart.bounds.filter(call => call.verb === 'stop')).toEqual([
      {verb: 'stop', timeoutMs: TART_STOP_TIMEOUT_MS},
      {verb: 'stop', timeoutMs: TART_STOP_TIMEOUT_MS - 1000}
    ])
  })

  test('retries tart delete once within what is left of its bound', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'stopped'}, {delete: 'killed-once'})
    createMacHypervisor(tart.runner, tart).destroy('pr-qa-1-mac')
    expect([...tart.table.keys()]).toEqual([])
    expect(tart.bounds.filter(call => call.verb === 'delete')).toEqual([
      {verb: 'delete', timeoutMs: TART_DELETE_TIMEOUT_MS},
      {verb: 'delete', timeoutMs: TART_DELETE_TIMEOUT_MS - 1000}
    ])
  })

  test('names the whole bound when the retry runs past what is left of it', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'}, {stop: 'killed-once-then-hangs'})
    const error = vmErrorFrom(() => createMacHypervisor(tart.runner, tart).stop('pr-qa-1-mac'))
    expect(error.message).toBe(`pr-qa-1-mac: tart stop pr-qa-1-mac ran longer than its ${TART_STOP_TIMEOUT_MS / 1000} s bound, so vm killed it`)
    expect(tart.bounds.filter(call => call.verb === 'stop')).toHaveLength(2)
  })
})
