import {afterEach, describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from './config'
import {VmError} from './errors'
import {buildRegistry, platformFor} from './platform/registry'
import {enabledPlatformsFor, loadProfile} from './profile'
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
    expect(loadProfile({VM_PROFILE: '/nonexistent/profile.json'})).toEqual({
      profile: DEFAULT_PROFILE,
      source: {kind: 'defaults', path: '/nonexistent/profile.json'}
    })
  })

  test('reads the file VM_PROFILE names', () => {
    const path = file(JSON.stringify({version: 1, worktree: {paths: ['app', '.claude']}}))
    const loaded = loadProfile({VM_PROFILE: path})
    expect(loaded.source).toEqual({kind: 'file', path})
    expect(loaded.profile.worktree.paths).toEqual(['app', '.claude'])
  })

  test('fails with the configuration exit code and the path when the file is invalid', () => {
    const path = file('{"version": 1, "worktree": {"paths": []}}')
    let caught: unknown
    try {
      loadProfile({VM_PROFILE: path})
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
    expect(enabledPlatformsFor({VM_PROFILE: '/nonexistent/profile.json'})).toEqual(['mac'])
  })

  test('reads the platforms the profile file enables', () => {
    expect(enabledPlatformsFor({VM_PROFILE: file(JSON.stringify({version: 1, platforms: {mac: {}, win: {}}}))})).toEqual(['mac', 'win'])
    expect(enabledPlatformsFor({VM_PROFILE: file(JSON.stringify({version: 1, platforms: {win: {}}}))})).toEqual(['win'])
  })

  test('keeps mac enabled when the profile is invalid, so commands that never read it still run', () => {
    expect(enabledPlatformsFor({VM_PROFILE: file('{not json')})).toEqual(['mac'])
  })

  test('a profile that enables only win and a build with only a mac factory refuse win commands through platformFor', () => {
    const registry = buildRegistry(enabledPlatformsFor({VM_PROFILE: file(JSON.stringify({version: 1, platforms: {win: {}}}))}), {
      mac: () => {
        throw new Error('unused')
      }
    })
    expect(platformFor(registry, 'win')).toEqual({refuse: 'the win platform is not available in this build', code: EXIT.unavailable})
  })
})
