import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Command} from './args'
import {destroyAfterFailedBoot, down, execute, orderedSegments, ownedVm, removeFonts, replaceOldClone} from './commands'
import {EXIT, fontsDir} from './config'
import {VmError} from './errors'
import {vmName, type VmId} from './naming'
import type {IPlatform} from './platform/types'
import type {Profile} from './profile-core'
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
  return {heldLeases, heldFonts, shell: {releaseLease: (id: VmId) => void heldLeases.delete(vmName(id)), removeFonts: (vm: string) => void heldFonts.delete(vm)}}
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

const GUARDED: Exclude<Command, {kind: 'doctor'}>[] = [
  {kind: 'exec', pr: 7, commandLine: 'true'},
  {kind: 'pull', pr: 7, path: '/tmp/a', to: undefined},
  {kind: 'record-start', pr: 7, step: '1', caption: 'open'},
  {kind: 'record-stop', pr: 7},
  {kind: 'record-mark', pr: 7, mark: 'key', text: 'Enter'},
  {kind: 'record-pause', pr: 7, reason: 'human sign-in'},
  {kind: 'record-resume', pr: 7},
  {kind: 'browser', pr: 7},
  {kind: 'down', pr: 7},
  {kind: 'session-inject-electron', pr: 7, port: 9222, url: undefined}
]

const UNGUARDED: Exclude<Command, {kind: 'doctor'}>[] = [
  {kind: 'up', pr: 7, worktree: '/tmp/wt', window: false},
  {kind: 'restart', pr: 7, window: false},
  {kind: 'record-rerender', pr: 7, step: '1'},
  {kind: 'list'},
  {kind: 'image-build', checkout: undefined},
  {kind: 'image-provision'},
  {kind: 'image-warm', checkout: '/tmp/wt'},
  {kind: 'image-grant'},
  {kind: 'image-approve'},
  {kind: 'image-signin'}
]

describe('ownedVm', () => {
  for (const command of GUARDED) {
    test(`${command.kind} acts on the mac VM of its PR, so it checks the owner`, () => {
      expect(ownedVm(command)).toEqual({pr: 7, platform: 'mac'})
    })
  }

  for (const command of UNGUARDED) {
    test(`${command.kind} does not go through the owner check`, () => {
      expect(ownedVm(command)).toBeUndefined()
    })
  }
})

const unused = (member: string) => (): never => {
  throw new Error(`the owner check must refuse before ${member} runs`)
}

const untouchedPlatform: IPlatform = {
  name: 'mac',
  capacity: {kind: 'guests', max: 2},
  hypervisor: {listVms: unused('listVms'), clone: unused('clone'), start: unused('start'), stop: unused('stop'), destroy: unused('destroy')},
  guest: {
    exec: unused('exec'),
    push: unused('push'),
    pull: unused('pull'),
    copyCheckout: unused('copyCheckout'),
    prepare: unused('prepare'),
    sync: unused('sync'),
    explainExecFailure: unused('explainExecFailure'),
    injectSession: unused('injectSession'),
    performOs: unused('performOs'),
    browser: unused('browser')
  },
  recorder: {start: unused('start'), stop: unused('stop'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), segmentIndex: unused('segmentIndex')},
  image: {steps: [], build: unused('build'), runStep: unused('runStep')},
  doctorFacts: unused('doctorFacts')
}

const noProfile = (): Profile => {
  throw new Error('the owner check must refuse before the profile loads')
}

describe('execute', () => {
  for (const command of GUARDED) {
    test(`${command.kind} exits 73 and touches nothing when another live session holds the VM`, async () => {
      const checked: VmId[] = []
      const refuse = (id: VmId): void => {
        checked.push(id)
        throw new VmError(`refusing ${vmName(id)}: held`, EXIT.inUse)
      }
      const error = await execute(command, {}, noProfile, untouchedPlatform, refuse).then(
        () => undefined,
        (failure: unknown) => failure
      )
      expect(error).toBeInstanceOf(VmError)
      expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.inUse)
      expect(checked).toEqual([{pr: 7, platform: 'mac'}])
    })
  }
})
