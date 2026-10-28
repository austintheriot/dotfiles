import {afterEach, beforeEach, describe, expect, spyOn, test} from 'bun:test'
import {chmodSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {Check, MacHostFacts} from './doctor-core'
import {VmError} from './errors'
import {checkedPlatforms, exitCodeOf, gatherFacts, printChecks, type DoctorShell} from './doctor'
import {buildRegistry} from './platform/registry'
import type {IPlatform} from './platform/types'
import type {HypervisorVm} from './vm-types'

const unused = (member: string) => (): never => {
  throw new Error(`the doctor test does not use ${member}`)
}

const macFacts: MacHostFacts = {
  arch: 'arm64',
  bunVersion: '1.3.14',
  tartVersion: '2.32.1',
  softnet: {owner: 'root', setuid: true},
  ffmpeg: true,
  ffprobe: true,
  ffmpegVersionOutput: 'ffmpeg version 9.0.2 Copyright',
  ffprobeVersionOutput: 'ffprobe version 9.0.2 Copyright',
  chrome: true,
  baseImage: true,
  onPath: true,
  image: {steps: {}},
  sessionStored: true
}

function fakeMac(listVms: () => HypervisorVm[]): IPlatform {
  return {
    name: 'mac',
    capacity: {kind: 'guests', max: 2},
    hypervisor: {listVms, clone: unused('clone'), launch: unused('launch'), waitForAgent: unused('waitForAgent'), stop: unused('stop'), destroy: unused('destroy'), rename: unused('rename')},
    guest: {
      exec: unused('exec'),
      push: unused('push'),
      pushSecret: unused('pushSecret'),
      pull: unused('pull'),
      copyCheckout: unused('copyCheckout'),
      prepare: unused('prepare'),
      sync: unused('sync'),
      explainExecFailure: unused('explainExecFailure'),
      injectSession: unused('injectSession'),
      performOs: unused('performOs'),
      browser: unused('browser')
    },
    recorder: {start: unused('start'), stop: unused('stop'), discard: unused('discard'), pause: unused('pause'), resume: unused('resume'), mark: unused('mark'), markInput: unused('markInput'), segmentIndex: unused('segmentIndex')},
    image: {steps: [], session: unused('session'), runStep: unused('runStep')},
    doctorFacts: () => ({platform: 'mac', facts: macFacts})
  }
}

let leaseDir: string
let errors: string[]

beforeEach(() => {
  leaseDir = mkdtempSync(join(tmpdir(), 'vm-doctor-'))
  errors = []
  spyOn(console, 'error').mockImplementation((message: string) => {
    errors.push(message)
  })
})

afterEach(() => {
  chmodSync(leaseDir, 0o700)
  rmSync(leaseDir, {recursive: true, force: true})
})

const shell = (overrides: Partial<DoctorShell> = {}): DoctorShell => ({freeBytes: () => 50 * 1024 ** 3, leaseDir, localSnapshots: () => 'Snapshots for disk /:\n', ...overrides})
const env = {VM_PROFILE: '/nonexistent/profile.json'}
const macRegistry = (vms: HypervisorVm[] = []) => buildRegistry(['mac'], {mac: () => fakeMac(() => vms), win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})})

describe('gatherFacts', () => {
  test('lists bare VMs and bare lease files, and ignores current names', () => {
    for (const file of ['pr-qa-34.json', 'pr-qa-35-mac.json', 'notes.txt']) writeFileSync(join(leaseDir, file), '{}')
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-12', state: 'stopped'},
      {name: 'pr-qa-13-mac', state: 'running'},
      {name: 'pr-qa-base-mac', state: 'stopped'}
    ]
    const facts = gatherFacts(env, macRegistry(vms), undefined, shell())
    expect(facts.legacy).toEqual({bareVms: ['pr-qa-12'], bareLeases: ['pr-qa-34.json']})
  })

  test('treats a missing lease directory as empty without a warning', () => {
    const facts = gatherFacts(env, macRegistry(), undefined, shell({leaseDir: join(leaseDir, 'absent')}))
    expect(facts.legacy.bareLeases).toEqual([])
    expect(errors).toEqual([])
  })

  test('warns on a lease directory error other than ENOENT', () => {
    const notADirectory = join(leaseDir, 'file')
    writeFileSync(notADirectory, '')
    const facts = gatherFacts(env, macRegistry(), undefined, shell({leaseDir: notADirectory}))
    expect(facts.legacy.bareLeases).toEqual([])
    expect(errors.some(line => line.startsWith('WARNING: could not read the lease directory'))).toBe(true)
  })

  test('warns when the hypervisor cannot list VMs', () => {
    const registry = buildRegistry(['mac'], {
      mac: () =>
        fakeMac(() => {
          throw new Error('tart list failed')
        }),
      win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})
    })
    expect(gatherFacts(env, registry, undefined, shell()).legacy.bareVms).toEqual([])
    expect(errors.some(line => line.startsWith('WARNING: could not list the mac VMs') && line.includes('tart list failed'))).toBe(true)
  })

  test('turns a disk read failure into data instead of throwing', () => {
    const failing = shell({
      freeBytes: () => {
        throw new VmError('could not read the free disk space under /home: EACCES', 69)
      }
    })
    expect(gatherFacts(env, macRegistry(), undefined, failing).disk).toEqual({error: 'could not read the free disk space under /home: EACCES'})
  })

  test('passes the requested platform through and gathers facts for enabled platforms only', () => {
    const facts = gatherFacts(env, macRegistry(), 'win', shell())
    expect(facts.requested).toBe('win')
    expect(facts.enabled).toEqual(['mac'])
    expect(Object.keys(facts.perPlatform)).toEqual(['mac'])
  })

  test('leaves out the facts of an enabled win platform that the registry could not build', () => {
    const registry = buildRegistry(['mac', 'win'], {mac: () => fakeMac(() => []), win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})})
    const facts = gatherFacts(env, registry, undefined, shell())
    expect(facts.perPlatform.win).toBeUndefined()
    expect(facts.unavailable).toEqual({win: 'Parallels Desktop Pro is not installed'})
  })
})

describe('printChecks', () => {
  const printed = (checks: Check[], checked: readonly ('mac' | 'win')[]): string[] => {
    const spy = spyOn(console, 'log').mockImplementation(() => {})
    try {
      printChecks(checks, checked)
      return spy.mock.calls.map(call => String(call[0]))
    } finally {
      spy.mockRestore()
    }
  }

  test('names every checked platform in the ready footer when nothing is missing', () => {
    expect(printed([{name: 'tart', detail: '2.0', fix: 'brew install tart', ok: true}], ['mac', 'win']).at(-1)).toBe('\nThis host is ready for mac and win QA VMs.')
  })

  test('counts the missing checks in the footer instead of the ready line', () => {
    expect(printed([{name: 'tart', detail: 'not found', fix: 'brew install tart', ok: false, exit: 69}], ['mac']).at(-1)).toBe('\n1 missing. Fix them in order, then run vm doctor again.')
  })
})

describe('checkedPlatforms', () => {
  test('is the enabled platforms without a request, and the request alone with one', () => {
    const registry = buildRegistry(['mac', 'win'], {mac: () => fakeMac(() => []), win: () => ({unavailable: 'Parallels Desktop Pro is not installed'})})
    expect(checkedPlatforms(registry, undefined)).toEqual(['mac', 'win'])
    expect(checkedPlatforms(registry, 'win')).toEqual(['win'])
  })
})

describe('gatherFacts local snapshots', () => {
  test('reads the snapshot names from the listing', () => {
    const facts = gatherFacts(env, macRegistry(), undefined, shell({localSnapshots: () => 'Snapshots for disk /:\ncom.apple.TimeMachine.2026-10-21-101010.local\n'}))
    expect(facts.snapshots).toEqual({names: ['com.apple.TimeMachine.2026-10-21-101010.local']})
  })

  test('turns a failed listing into an error fact, so the other rows still print', () => {
    const facts = gatherFacts(env, macRegistry(), undefined, shell({localSnapshots: () => {
      throw new Error('tmutil: not found')
    }}))
    expect(facts.snapshots).toEqual({error: 'tmutil: not found'})
  })
})

describe('exitCodeOf', () => {
  const passed: Check = {name: 'row', ok: true, detail: '', fix: ''}
  const failed = (exit: number): Check => ({name: 'row', ok: false, detail: '', fix: '', exit})

  test('is 0 when no row failed', () => {
    expect(exitCodeOf([passed, passed])).toBe(0)
  })

  test('is the exit of the first failed row', () => {
    expect(exitCodeOf([passed, failed(69), failed(78)])).toBe(69)
    expect(exitCodeOf([failed(78), passed])).toBe(78)
  })
})
