import {describe, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildWinTools, guestToolsStamp, subsystemFor, targetFor, WIN_TOOL_NAMES} from './guest-tools'
import {peSubsystem} from './pe'

const bunCacheDir = () => process.env.BUN_INSTALL_CACHE_DIR ?? join(process.env.BUN_INSTALL ?? join(homedir(), '.bun'), 'install', 'cache')

const targetsCached = () =>
  ['bun-windows-x64', 'bun-windows-aarch64'].every(target => existsSync(join(bunCacheDir(), `${target}-v${Bun.version}`)))

const hasNetwork = async () => {
  try {
    await fetch('https://github.com', {method: 'HEAD', signal: AbortSignal.timeout(3000)})
    return true
  } catch {
    return false
  }
}

const skipReason = async (): Promise<string | undefined> => {
  if (process.env.VM_BUILD_TOOLS !== '1') return 'set VM_BUILD_TOOLS=1 to compile the guest tools'
  if (!targetsCached() && !(await hasNetwork())) return 'the Bun Windows targets are not cached and the host has no network'
  return undefined
}

describe('targetFor', () => {
  test('builds the launcher and the session for x64, because only the x64 build has bun:ffi, and the others for aarch64', () => {
    expect(WIN_TOOL_NAMES.map(name => [name, targetFor(name)])).toEqual([
      ['vm-launcher', 'bun-windows-x64'],
      ['vm-relay', 'bun-windows-aarch64'],
      ['vm-session', 'bun-windows-x64'],
      ['vm-recorder', 'bun-windows-aarch64']
    ])
  })
})

describe('subsystemFor', () => {
  test('builds the relay as a console program and every other tool as a GUI program', () => {
    expect(WIN_TOOL_NAMES.map(name => [name, subsystemFor(name)])).toEqual([
      ['vm-launcher', 'gui'],
      ['vm-relay', 'console'],
      ['vm-session', 'gui'],
      ['vm-recorder', 'gui']
    ])
  })
})

const reason = await skipReason()
describe('buildWinTools', () => {
  const buildTest = reason === undefined ? test : test.skip

  buildTest(reason ?? 'every built tool has the subsystem subsystemFor names', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vm-win-tools-'))
    try {
      const built = await buildWinTools(outDir)
      for (const name of WIN_TOOL_NAMES) {
        expect(peSubsystem(new Uint8Array(readFileSync(built[name].path)))).toBe(subsystemFor(name))
        expect(built[name].sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    } finally {
      rmSync(outDir, {recursive: true, force: true})
    }
  }, 120000)
})

describe('guestToolsStamp', () => {
  const stampOf = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'vm-tools-stamp-'))
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
      return guestToolsStamp(dir)
    } finally {
      rmSync(dir, {recursive: true, force: true})
    }
  }

  test('changes when a tool source changes', () => {
    expect(stampOf({'vm-relay.ts': 'a'})).not.toBe(stampOf({'vm-relay.ts': 'b'}))
  })

  test('ignores test and fake files', () => {
    expect(stampOf({'vm-relay.ts': 'a', 'vm-relay.test.ts': 'x', 'fake-ffmpeg.ts': 'y'})).toBe(stampOf({'vm-relay.ts': 'a'}))
  })

  test('reads the real guest sources', () => {
    expect(guestToolsStamp()).toMatch(/^[0-9a-f]{64}$/)
  })
})
