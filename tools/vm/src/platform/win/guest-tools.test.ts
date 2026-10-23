import {describe, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildWinTools, targetFor, WIN_TOOL_NAMES} from './guest-tools'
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
  test('builds the launcher for x64 and every other tool for aarch64', () => {
    expect(WIN_TOOL_NAMES.map(name => [name, targetFor(name)])).toEqual([
      ['vm-launcher', 'bun-windows-x64'],
      ['vm-relay', 'bun-windows-aarch64'],
      ['vm-session', 'bun-windows-aarch64'],
      ['vm-recorder', 'bun-windows-aarch64']
    ])
  })
})

const reason = await skipReason()
describe('buildWinTools', () => {
  const buildTest = reason === undefined ? test : test.skip

  buildTest(reason ?? 'every built tool is a gui-subsystem PE', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vm-win-tools-'))
    try {
      const built = await buildWinTools(outDir)
      for (const name of WIN_TOOL_NAMES) {
        expect(peSubsystem(new Uint8Array(readFileSync(built[name].path)))).toBe('gui')
        expect(built[name].sha256).toMatch(/^[0-9a-f]{64}$/)
      }
    } finally {
      rmSync(outDir, {recursive: true, force: true})
    }
  }, 120000)
})
