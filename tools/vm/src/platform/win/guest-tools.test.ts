import {describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {buildWinTool, compileArgv, compileWinTool, guestToolSourceKey, sourceGraphHash, subsystemFor, targetFor, WIN_TOOL_NAMES} from './guest-tools'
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

describe('compileArgv', () => {
  test('compiles with the Bun that runs vm, the one whose version the tool cache key hashes', () => {
    expect(compileArgv('vm-relay', '/out/vm-relay.exe')[0]).toBe(process.execPath)
  })
})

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
describe('buildWinTool', () => {
  const buildTest = reason === undefined ? test : test.skip

  buildTest(reason ?? 'every built tool has the subsystem subsystemFor names', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vm-win-tools-'))
    try {
      for (const name of WIN_TOOL_NAMES) {
        const built = buildWinTool(name, join(outDir, `${name}.exe`), compileWinTool)
        expect(peSubsystem(new Uint8Array(readFileSync(built.path)))).toBe(subsystemFor(name))
        expect(built.sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    } finally {
      rmSync(outDir, {recursive: true, force: true})
    }
  }, 120000)
})

describe('sourceGraphHash', () => {
  const hashOf = (files: Record<string, string>, entries: readonly string[] = ['guest/vm-relay.ts']): string => {
    const root = mkdtempSync(join(tmpdir(), 'vm-tools-graph-'))
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, name)), {recursive: true})
        writeFileSync(join(root, name), text)
      }
      return sourceGraphHash(root, entries.map(entry => join(root, entry)))
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  }
  const relay = "import {frame} from '../src/frame'\nconsole.log(frame)\n"

  test('changes when a tool entry changes', () => {
    expect(hashOf({'guest/vm-relay.ts': 'a', 'src/frame.ts': 'b'})).not.toBe(hashOf({'guest/vm-relay.ts': 'c', 'src/frame.ts': 'b'}))
  })

  test('changes when a src module that a tool imports changes', () => {
    expect(hashOf({'guest/vm-relay.ts': relay, 'src/frame.ts': 'export const frame = 1'})).not.toBe(hashOf({'guest/vm-relay.ts': relay, 'src/frame.ts': 'export const frame = 2'}))
  })

  test('ignores a file that no tool imports, such as a test or a fake', () => {
    const base = {'guest/vm-relay.ts': relay, 'src/frame.ts': 'export const frame = 1'}
    expect(hashOf({...base, 'guest/vm-relay.test.ts': 'x', 'guest/fake-ffmpeg.ts': 'y'})).toBe(hashOf(base))
  })

  test('refuses a relative import it cannot find, so a missed file cannot leave the hash unchanged', () => {
    const refusal = vmErrorFrom(() => hashOf({'guest/vm-relay.ts': relay}))
    expect(refusal.exitCode).toBe(EXIT.software)
    expect(refusal.message).toContain('../src/frame')
  })

  test('reads the real guest tool sources', () => {
    expect(guestToolSourceKey()).toMatch(/^[0-9a-f]{64}$/)
  })
})
