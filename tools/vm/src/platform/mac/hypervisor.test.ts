import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {createFakeTart} from '../../test-support/fake-tart'
import {vmErrorFrom} from '../../test-support/vm-error'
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
    expect(error.exitCode).toBe(1)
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
