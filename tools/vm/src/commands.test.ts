import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {destroyAfterFailedBoot, down, orderedSegments, removeFonts, replaceOldClone} from './commands'
import {EXIT, fontsDir} from './config'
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
    const tart = createFakeTart({'pr-qa-1-mac': 'running', 'pr-qa-2-mac': 'running'})
    const world = downShell(['pr-qa-1-mac', 'pr-qa-2-mac'], ['pr-qa-1-mac', 'pr-qa-2-mac'])
    down(createMacHypervisor(tart.runner), 1, world.shell)
    expect([...tart.table.keys()]).toEqual(['pr-qa-2-mac'])
    expect([...world.heldLeases]).toEqual(['pr-qa-2-mac'])
    expect([...world.heldFonts]).toEqual(['pr-qa-2-mac'])
  })

  test('throws and keeps the lease and fonts when tart cannot delete the VM', () => {
    const tart = createFakeTart({'pr-qa-1-mac': 'running'})
    tart.failures.delete = 'fails'
    const world = downShell(['pr-qa-1-mac'], ['pr-qa-1-mac'])
    expect(() => down(createMacHypervisor(tart.runner), 1, world.shell)).toThrow('tart delete pr-qa-1-mac failed: failed to delete "pr-qa-1-mac": resource busy')
    expect([...tart.table.keys()]).toEqual(['pr-qa-1-mac'])
    expect([...world.heldLeases]).toEqual(['pr-qa-1-mac'])
    expect([...world.heldFonts]).toEqual(['pr-qa-1-mac'])
  })

  test('removes the lease and fonts of a VM that no longer exists', () => {
    const tart = createFakeTart({})
    const world = downShell(['pr-qa-1-mac'], ['pr-qa-1-mac'])
    down(createMacHypervisor(tart.runner), 1, world.shell)
    expect([...world.heldLeases]).toEqual([])
    expect([...world.heldFonts]).toEqual([])
  })
})

describe('removeFonts', () => {
  test('deletes the fonts directory of one VM and leaves the other VM and the pulled files alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-fonts-'))
    try {
      for (const vm of ['pr-qa-1', 'pr-qa-2']) {
        mkdirSync(fontsDir(vm, root), {recursive: true})
        writeFileSync(join(fontsDir(vm, root), 'ui.woff2'), 'font')
      }
      writeFileSync(join(root, 'pr-qa-1-shot.png'), 'png')
      removeFonts('pr-qa-1', root)
      expect(existsSync(fontsDir('pr-qa-1', root))).toBe(false)
      expect(existsSync(join(fontsDir('pr-qa-2', root), 'ui.woff2'))).toBe(true)
      expect(existsSync(join(root, 'pr-qa-1-shot.png'))).toBe(true)
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('succeeds when the VM has no fonts directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-fonts-'))
    try {
      removeFonts('pr-qa-1', root)
      expect(readdirSync(root)).toEqual([])
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })
})

describe('destroyAfterFailedBoot', () => {
  test('deletes the VM that failed to boot', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped', 'pr-qa-2': 'running'})
    const warnings: string[] = []
    destroyAfterFailedBoot(createMacHypervisor(tart.runner), 'pr-qa-1', message => warnings.push(message))
    expect([...tart.table.keys()]).toEqual(['pr-qa-2'])
    expect(warnings).toEqual([])
  })

  test('reports, and does not throw, when tart cannot delete the VM', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'})
    tart.failures.delete = 'fails'
    const warnings: string[] = []
    destroyAfterFailedBoot(createMacHypervisor(tart.runner), 'pr-qa-1', message => warnings.push(message))
    expect(warnings).toEqual(['could not delete pr-qa-1 after its boot failed: tart delete pr-qa-1 failed: failed to delete "pr-qa-1": resource busy'])
    expect([...tart.table.keys()]).toEqual(['pr-qa-1'])
  })
})

describe('orderedSegments', () => {
  test('orders segments by number, so segment-2 plays before segment-10', () => {
    const files = ['segment-10.mov', 'recording.json', 'segment-2.mov', 'segment-1.mov']
    expect(orderedSegments(files, createMacRecorder().segmentIndex)).toEqual(['segment-1.mov', 'segment-2.mov', 'segment-10.mov'])
  })
})
