import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {vmErrorFrom} from '../../test-support/vm-error'
import {isWinPlatform, type IWinPlatform} from '../types'
import {ACTIVATION_SCRIPT} from './host-facts'
import {fakeVm} from './fake-prlctl'
import {fakeWinDeps, runningClone, type FakeWinOptions} from '../../test-support/fake-win-deps'
import {createInstalledWinPlatform, createWinPlatform} from './index'

const FOREIGN = fakeVm({name: 'Windows 11', state: 'running', uuid: 'b47a6b82-f690-4d19-a0ad-0a65cdec3526'})

async function withWorld(options: Omit<FakeWinOptions, 'root'>, body: (world: ReturnType<typeof fakeWinDeps> & {platform: IWinPlatform}) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'vm-win-platform-'))
  try {
    const world = fakeWinDeps({root, ...options})
    await body({...world, platform: createWinPlatform(world.deps)})
  } finally {
    rmSync(root, {recursive: true, force: true})
  }
}

async function rejectionOf(action: () => Promise<unknown>): Promise<VmError> {
  const outcome = await action().then(
    () => undefined,
    (error: unknown) => error
  )
  if (!(outcome instanceof VmError)) throw new Error(`expected a VmError, got ${String(outcome)}`)
  return outcome
}

const execRequest = (text: string) => {
  const output: string[] = []
  return {
    output,
    request: {body: {kind: 'text' as const, text}, token: 'standard' as const, stdin: undefined, stdout: (bytes: Uint8Array) => void output.push(new TextDecoder().decode(bytes)), stderr: () => undefined, signal: new AbortController().signal}
  }
}

describe('createInstalledWinPlatform', () => {
  test('a host without prlctl gets the reason Parallels Desktop Pro is not installed and builds nothing', () => {
    const built: string[] = []
    const result = createInstalledWinPlatform(() => ({kind: 'unlicensed'}), {
      installed: () => false,
      build: () => {
        built.push('win')
        throw new Error('built a platform on a host without prlctl')
      }
    })
    expect(result).toEqual({unavailable: 'Parallels Desktop Pro is not installed'})
    expect(built).toEqual([])
  })
})

describe('createWinPlatform', () => {
  test('builds a win platform that names its slots capacity and its win commands', async () => {
    await withWorld({vms: []}, world => {
      expect(world.platform.name).toBe('win')
      expect(world.platform.capacity).toEqual({kind: 'slots'})
      expect(isWinPlatform(world.platform)).toBe(true)
    })
  })

  test('execWin runs the command in the clone through the launcher and returns the guest exit code', async () => {
    await withWorld({vms: [runningClone(7)], commands: call => (call.body === 'whoami' ? {code: 3, stdout: 'qa\\user'} : {code: 1})}, async world => {
      const exec = execRequest('whoami')
      expect(await world.platform.execWin('pr-qa-7-win', exec.request)).toBe(3)
      expect(exec.output.join('')).toBe('qa\\user')
    })
  })

  test('execWin refuses a VM that is not a pr-qa clone with exit 70, and the foreign VM runs nothing', async () => {
    await withWorld({vms: [runningClone(7), FOREIGN]}, async world => {
      const refusal = await rejectionOf(() => world.platform.execWin('Windows 11', execRequest('whoami').request))
      expect(refusal.exitCode).toBe(EXIT.software)
      expect(world.calls).toEqual([])
    })
  })

  test('execWin refuses a base name outside an image step', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-base-win-1', state: 'running'})]}, async world => {
      expect((await rejectionOf(() => world.platform.execWin('pr-qa-base-win-1', execRequest('whoami').request))).exitCode).toBe(EXIT.software)
    })
  })

  test('activation reads the license status of a running clone', async () => {
    await withWorld({vms: [runningClone(7)], commands: call => (call.body === ACTIVATION_SCRIPT ? {code: 0, stdout: '1'} : {code: 1})}, world => {
      expect(world.platform.activation('pr-qa-7-win')).toBe(true)
    })
  })

  test('activation has no answer when the guest cannot run the query', async () => {
    await withWorld({vms: [runningClone(7)], commands: () => ({code: 1, stderr: 'Access denied'})}, world => {
      expect(world.platform.activation('pr-qa-7-win')).toBeUndefined()
    })
  })

  test('activation has no answer, and does not throw, when the clone is stopped and the run is lost', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-7-win', state: 'stopped'})], commands: () => ({code: 0, stdout: '1'})}, world => {
      expect(world.platform.activation('pr-qa-7-win')).toBeUndefined()
    })
  })

  test('activation still refuses a VM that is not a pr-qa clone with exit 70', async () => {
    await withWorld({vms: [FOREIGN]}, world => {
      expect(vmErrorFrom(() => world.platform.activation('Windows 11')).exitCode).toBe(EXIT.software)
      expect(world.calls).toEqual([])
    })
  })

  test('imageVersions reads the provision marker of the base', async () => {
    await withWorld({vms: []}, world => {
      world.mark('pr-qa-base-win-1', 'provision', {at: '2026-10-24T08:00:00Z', inputs: {pwsh: '7.6.6', guestTools: '0123456789abcdef'}})
      expect(world.platform.imageVersions('pr-qa-base-win-1')).toBe('provisioned 2026-10-24T08:00:00Z: pwsh 7.6.6, guestTools 0123456789ab')
      expect(world.platform.imageVersions('pr-qa-base-win-2')).toBeUndefined()
    })
  })

  test('the hypervisor resumes a clone with the probe over prlctl and the share folder under the transfer root', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-7-win', state: 'stopped'})]}, async world => {
      world.platform.hypervisor.launch('pr-qa-7-win', {window: false, network: 'isolated', mic: 'none'})
      await world.platform.hypervisor.waitForAgent('pr-qa-7-win')
      expect(world.prlctl.vms().find(vm => vm.name === 'pr-qa-7-win')?.state).toBe('running')
      world.platform.hypervisor.destroy('pr-qa-7-win')
      expect(world.prlctl.vms().map(vm => vm.name)).toEqual([])
    })
  })
})

test('vm down keeps the detached logs from the share beside the run log, and says where', async () => {
  await withWorld({vms: [fakeVm({name: 'pr-qa-7-win', state: 'stopped'})]}, world => {
    const shared = join(world.shareFor('pr-qa-7-win').hostDir, 'detached')
    mkdirSync(shared, {recursive: true})
    writeFileSync(join(shared, 'ab12cd34.log'), 'app started\n')
    world.platform.hypervisor.destroy('pr-qa-7-win')
    const keepDir = world.deps.detachedLogDir('pr-qa-7-win')
    expect(readFileSync(join(keepDir, 'ab12cd34.log'), 'utf8')).toBe('app started\n')
    expect(world.lines.err).toContain(`kept 1 detached log in ${keepDir}`)
  })
})

describe('the win doctor facts', () => {
  const builtTools = {stamp: 'stamp-now', tools: {'vm-launcher': {path: '', sha256: 'a'}, 'vm-relay': {path: '', sha256: 'b'}, 'vm-session': {path: '', sha256: 'c'}, 'vm-recorder': {path: '', sha256: 'd'}}}

  test('reports the guest tools as not built when the cache has no build for the current sources', async () => {
    await withWorld({vms: [], tools: undefined}, world => {
      const facts = world.platform.doctorFacts()
      expect(facts.platform === 'win' ? facts.facts.tools : undefined).toEqual({built: false, stale: false})
    })
  })

  test('reports the guest tools as stale when a base was provisioned with other tool bytes', async () => {
    await withWorld({vms: [], tools: builtTools, capacity: {kind: 'licensed', count: 2}}, world => {
      world.mark('pr-qa-base-win-1', 'provision', {at: '2026-10-20T08:00:00Z', inputs: {guestTools: 'stamp-now'}})
      world.mark('pr-qa-base-win-2', 'provision', {at: '2026-10-20T08:00:00Z', inputs: {guestTools: 'stamp-old'}})
      const facts = world.platform.doctorFacts()
      expect(facts.platform === 'win' ? facts.facts.tools : undefined).toEqual({built: true, stale: true})
    })
  })

  test('counts the days a suspended base has waited since its last image step', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-base-win-1', state: 'suspended'})]}, world => {
      world.mark('pr-qa-base-win-1', 'warm', {at: '2026-10-21T11:00:00Z', inputs: {}})
      const facts = world.platform.doctorFacts()
      const bases = facts.platform === 'win' && !('error' in facts.facts.bases) ? facts.facts.bases : []
      expect(bases.map(base => [base.slot, base.state, base.suspendedDays, base.activation])).toEqual([[1, 'suspended', 3, 'not-running']])
    })
  })

  test('doctor reports a running base that an image step holds as busy, and runs nothing in it', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-base-win-1', state: 'running'})], commands: () => ({code: 0, stdout: '1'})}, world => {
      const facts = createWinPlatform({...world.deps, tryLockBase: () => undefined}).doctorFacts()
      const bases = facts.platform === 'win' && !('error' in facts.facts.bases) ? facts.facts.bases : []
      expect(bases.map(base => base.activation)).toEqual(['busy'])
      expect(world.calls).toEqual([])
    })
  })

  test('doctor queries a running base that no step holds', async () => {
    await withWorld({vms: [fakeVm({name: 'pr-qa-base-win-1', state: 'running'})], commands: call => (call.body === ACTIVATION_SCRIPT ? {code: 0, stdout: '1'} : {code: 1})}, world => {
      const facts = world.platform.doctorFacts()
      const bases = facts.platform === 'win' && !('error' in facts.facts.bases) ? facts.facts.bases : []
      expect(bases.map(base => base.activation)).toEqual(['activated'])
    })
  })

  test('reads the Parallels version and edition through its dependency', async () => {
    await withWorld({vms: []}, world => {
      const facts = world.platform.doctorFacts()
      expect(facts.platform === 'win' ? facts.facts.parallels : undefined).toEqual({version: '26.1.1', edition: 'pro'})
    })
  })
})

describe('the win guest', () => {
  test('exec runs the command line in the clone with the standard token', async () => {
    await withWorld({vms: [runningClone(7)], commands: call => (call.body === 'hostname' && !call.elevated ? {code: 0} : {code: 9})}, async world => {
      expect(await world.platform.guest.exec('pr-qa-7-win', {commandLine: 'hostname', cwd: 'checkout', stdinPiped: false})).toEqual({code: 0, stdoutClosed: false})
    })
  })

  test('exec refuses the foreign VM', async () => {
    await withWorld({vms: [FOREIGN]}, async world => {
      expect((await rejectionOf(() => world.platform.guest.exec('Windows 11', {commandLine: 'hostname', cwd: 'checkout', stdinPiped: false}))).exitCode).toBe(EXIT.software)
      expect(world.calls).toEqual([])
    })
  })
})
