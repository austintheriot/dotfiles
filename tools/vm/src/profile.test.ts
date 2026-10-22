import {afterEach, describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from './config'
import {VmError} from './errors'
import {buildRegistry, platformFor} from './platform/registry'
import {enabledPlatformsFor, explainRefusal, loadProfile, profileStatus} from './profile'
import {DEFAULT_PROFILE} from './profile-core'

describe('loadProfile', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, {recursive: true, force: true})))
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'))
    dirs.push(dir)
    const path = join(dir, 'profile.json')
    writeFileSync(path, text)
    return path
  }

  test('uses the defaults when no profile file exists', () => {
    expect(loadProfile('/nonexistent/profile.json')).toEqual({
      profile: DEFAULT_PROFILE,
      source: {kind: 'defaults', path: '/nonexistent/profile.json'}
    })
  })

  test('reads the file at the path it is given', () => {
    const path = file(JSON.stringify({version: 1, worktree: {paths: ['app', '.claude']}}))
    const loaded = loadProfile(path)
    expect(loaded.source).toEqual({kind: 'file', path})
    expect(loaded.profile.worktree.paths).toEqual(['app', '.claude'])
  })

  test('fails with the configuration exit code when a hostRoot overlaps a path that vm pull never writes', () => {
    const path = file(JSON.stringify({version: 1, hostRoots: ['~/.claude']}))
    const error = (() => {
      try {
        loadProfile(path, '/Users/qa')
      } catch (thrown) {
        return thrown
      }
      return undefined
    })()
    expect(error).toBeInstanceOf(VmError)
    if (error instanceof VmError) {
      expect(error.exitCode).toBe(EXIT.config)
      expect(error.message).toBe(`the vm profile ${path} is invalid: hostRoots.0: the host root ~/.claude overlaps /Users/qa/.claude, which vm pull never writes`)
    }
  })

  test('fails with the configuration exit code and the path when the file is invalid', () => {
    const path = file('{"version": 1, "worktree": {"paths": []}}')
    let caught: unknown
    try {
      loadProfile(path)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(VmError)
    expect((caught as VmError).exitCode).toBe(EXIT.config)
    expect((caught as VmError).message).toContain(path)
  })
})

describe('enabledPlatformsFor', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, {recursive: true, force: true})))
  const file = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'))
    dirs.push(dir)
    const path = join(dir, 'profile.json')
    writeFileSync(path, text)
    return path
  }

  test('enables only mac when no profile file exists', () => {
    expect(enabledPlatformsFor('/nonexistent/profile.json')).toEqual({enabled: ['mac']})
  })

  test('reads the platforms the profile file enables', () => {
    expect(enabledPlatformsFor(file(JSON.stringify({version: 1, platforms: {mac: {}, win: {}}})))).toEqual({enabled: ['mac', 'win']})
    expect(enabledPlatformsFor(file(JSON.stringify({version: 1, platforms: {win: {}}})))).toEqual({enabled: ['win']})
  })

  test('keeps mac enabled when the profile is invalid, so commands that never read it still run', () => {
    const path = file('{not json')
    expect(enabledPlatformsFor(path)).toEqual({enabled: ['mac'], invalid: {path, reason: 'not JSON'}})
  })

  test('a profile that enables only win and a build with only a mac factory refuse win commands through platformFor', () => {
    const registry = buildRegistry(enabledPlatformsFor(file(JSON.stringify({version: 1, platforms: {win: {}}}))).enabled, {
      mac: () => {
        throw new Error('unused')
      }
    })
    expect(platformFor(registry, 'win')).toEqual({refuse: 'the win platform is not available in this build', code: EXIT.unavailable})
  })

  test('keeps the parse reason of a profile that would have enabled win', () => {
    const path = file(JSON.stringify({version: 1, platforms: {mac: {}, win: {licenses: 1.5}}}))
    const {enabled, invalid} = enabledPlatformsFor(path)
    expect(enabled).toEqual(['mac'])
    expect(invalid?.path).toBe(path)
    expect(invalid?.reason).toContain('platforms.win.licenses')
    const refusal = platformFor({enabled, platforms: {}}, 'win')
    expect('refuse' in refusal ? explainRefusal(refusal, invalid) : undefined).toBe(`the vm profile ${path} is invalid: ${invalid?.reason}`)
  })

  test('keeps the refusal when the profile is valid or the refusal is not about enabling', () => {
    const refusal = {refuse: 'the profile does not enable win', code: EXIT.config}
    expect(explainRefusal(refusal, undefined)).toBe('the profile does not enable win')
    expect(explainRefusal({refuse: 'the win platform is not available in this build', code: EXIT.unavailable}, {path: '/p', reason: 'x'})).toBe('the win platform is not available in this build')
  })
})

describe('an unreadable profile path', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, {recursive: true, force: true})))
  const directoryAsProfile = () => {
    const dir = mkdtempSync(join(tmpdir(), 'profile-'))
    dirs.push(dir)
    const path = join(dir, 'profile.json')
    mkdirSync(path)
    return path
  }

  test('is an invalid status with the path and the cause, not a thrown read error', () => {
    const path = directoryAsProfile()
    const status = profileStatus(path)
    expect(status.kind).toBe('invalid')
    expect(status.path).toBe(path)
    expect(status.kind === 'invalid' ? status.reason : '').toContain('EISDIR')
    expect(enabledPlatformsFor(path).enabled).toEqual(['mac'])
  })

  test('fails a profile-reading command with the config exit code and the reason', () => {
    const path = directoryAsProfile()
    let caught: unknown
    try {
      loadProfile(path)
    } catch (error) {
      caught = error
    }
    expect(caught instanceof VmError ? caught.exitCode : undefined).toBe(EXIT.config)
    expect(caught instanceof VmError ? caught.message : '').toContain('EISDIR')
  })

  test('vm list and vm --version still run, and vm doctor win names the parse reason', () => {
    const path = directoryAsProfile()
    const run = (args: string[]) => Bun.spawnSync(['bun', join(import.meta.dir, 'main.ts'), ...args], {env: {...process.env, VM_PROFILE: path}})
    expect(run(['--version']).exitCode).toBe(0)
    expect(run(['list']).exitCode).toBe(0)
    const doctor = run(['doctor', 'win'])
    expect(doctor.exitCode).toBe(EXIT.config)
    expect(doctor.stdout.toString()).toContain('EISDIR')
  })

  test('vm exec, vm pull, and vm record exit 78 when VM_PROFILE is set, before they read a profile or reach a VM', () => {
    const run = (args: string[]) => Bun.spawnSync(['bun', join(import.meta.dir, 'main.ts'), ...args], {env: {...process.env, VM_PROFILE: '/tmp/agent-written-profile.json'}})
    for (const args of [['exec', '7', 'mac', 'true'], ['pull', '7', 'mac', '/etc/hosts'], ['record', 'stop', '7', 'mac']]) {
      const result = run(args)
      expect({args, code: result.exitCode}).toEqual({args, code: EXIT.config})
      expect(result.stderr.toString()).toContain('refuses VM_PROFILE (set to /tmp/agent-written-profile.json)')
    }
  })
})
