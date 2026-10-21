import {describe, expect, test} from 'bun:test'
import {down, orderedSegments, replaceOldClone} from './commands'
import {EXIT} from './config'
import {VmError} from './errors'
import {createMacHypervisor} from './platform/mac/hypervisor'
import {createMacRecorder} from './platform/mac/recorder'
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

describe('replaceOldClone when the lease release also fails', () => {
  test('still throws the delete error, not the release error', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'})
    tart.failures.delete = 'fails'
    const release = () => {
      throw new Error('lease directory is read-only')
    }
    const warnings: string[] = []
    const error = vmErrorFrom(() => replaceOldClone(createMacHypervisor(tart.runner), 'pr-qa-1', release, message => warnings.push(message)))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy')
    expect(warnings).toEqual(['could not release the lease on pr-qa-1 after its delete failed: lease directory is read-only'])
  })
})

const downShell = (leases: string[], fonts: string[]) => {
  const heldLeases = new Set(leases)
  const heldFonts = new Set(fonts)
  return {heldLeases, heldFonts, shell: {releaseLease: (vm: string) => void heldLeases.delete(vm), removeFonts: (vm: string) => void heldFonts.delete(vm)}}
}

describe('down', () => {
  test('deletes the VM, its lease, and its fonts, and leaves other VMs alone', () => {
    const tart = createFakeTart({'pr-qa-1': 'running', 'pr-qa-2': 'running'})
    const world = downShell(['pr-qa-1', 'pr-qa-2'], ['pr-qa-1', 'pr-qa-2'])
    down(createMacHypervisor(tart.runner), 1, world.shell)
    expect([...tart.table.keys()]).toEqual(['pr-qa-2'])
    expect([...world.heldLeases]).toEqual(['pr-qa-2'])
    expect([...world.heldFonts]).toEqual(['pr-qa-2'])
  })

  test('removes the lease and fonts of a VM that no longer exists', () => {
    const tart = createFakeTart({})
    const world = downShell(['pr-qa-1'], ['pr-qa-1'])
    down(createMacHypervisor(tart.runner), 1, world.shell)
    expect([...world.heldLeases]).toEqual([])
    expect([...world.heldFonts]).toEqual([])
  })
})

describe('orderedSegments', () => {
  test('orders segments by number, so segment-2 plays before segment-10', () => {
    const files = ['segment-10.mov', 'recording.json', 'segment-2.mov', 'segment-1.mov']
    expect(orderedSegments(files, createMacRecorder().segmentIndex)).toEqual(['segment-1.mov', 'segment-2.mov', 'segment-10.mov'])
  })
})
