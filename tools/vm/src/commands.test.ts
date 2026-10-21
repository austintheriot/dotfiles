import {describe, expect, test} from 'bun:test'
import {replaceOldClone} from './commands'
import {EXIT} from './config'
import {VmError} from './errors'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {createFakeTart} from './test-support/fake-tart'
import {vmErrorFrom} from './test-support/vm-error'

const leaseStore = (vms: string[]) => {
  const held = new Set(vms)
  return {held, release: (vm: string) => void held.delete(vm)}
}

describe('replaceOldClone', () => {
  test('deletes the old clone and keeps the lease that up just took', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'})
    const leases = leaseStore(['pr-qa-1'])
    replaceOldClone(createMacHypervisor(tart.runner), 'pr-qa-1', leases.release)
    expect(tart.table.has('pr-qa-1')).toBe(false)
    expect([...leases.held]).toEqual(['pr-qa-1'])
  })

  test('exits unavailable, keeps the delete error as the cause, and releases the lease when tart cannot delete the clone', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped', 'pr-qa-2': 'running'})
    tart.failures.delete = 'fails'
    const leases = leaseStore(['pr-qa-1', 'pr-qa-2'])
    const error = vmErrorFrom(() => replaceOldClone(createMacHypervisor(tart.runner), 'pr-qa-1', leases.release))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy')
    expect(error.cause).toBeInstanceOf(VmError)
    expect([...leases.held]).toEqual(['pr-qa-2'])
    expect([...tart.table.keys()]).toEqual(['pr-qa-1', 'pr-qa-2'])
  })
})
