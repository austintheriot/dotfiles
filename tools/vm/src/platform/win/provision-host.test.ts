import {describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {WIN_TOOL_NAMES, type BuiltWinTool, type WinToolName} from './guest-tools'
import {createProvisionHost, downloadTo} from './provision-host'
import type {CachedTools, IGuestToolCache} from './tool-cache'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

function cacheIn(dir: string): IGuestToolCache & {ensures: number} {
  mkdirSync(dir, {recursive: true})
  const tool = (name: WinToolName): BuiltWinTool => {
    writeFileSync(join(dir, `${name}.exe`), name)
    return {path: join(dir, `${name}.exe`), sha256: sha256(name)}
  }
  const built: CachedTools = {stamp: 'stamp-1', tools: {'vm-launcher': tool('vm-launcher'), 'vm-relay': tool('vm-relay'), 'vm-session': tool('vm-session'), 'vm-recorder': tool('vm-recorder')}}
  const state = {ensures: 0}
  return {
    current: () => built,
    ensure: () => {
      state.ensures += 1
      return built
    },
    get ensures() {
      return state.ensures
    }
  }
}

async function rejection(action: () => Promise<unknown>): Promise<VmError> {
  const outcome = await action().then(
    () => undefined,
    (error: unknown) => error
  )
  if (!(outcome instanceof VmError)) throw new Error(`expected a VmError, got ${String(outcome)}`)
  return outcome
}

describe('the provision host', () => {
  test('copies the cached tools into the provision folder and names the copies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-provision-host-'))
    try {
      const host = createProvisionHost(cacheIn(join(root, 'cache')), async () => '')
      const outDir = join(root, 'share', 'provision')
      mkdirSync(outDir, {recursive: true})
      const built = await host.buildTools(outDir)
      for (const name of WIN_TOOL_NAMES) {
        expect(built[name]).toEqual({path: join(outDir, `${name}.exe`), sha256: sha256(name)})
        expect(readFileSync(built[name].path, 'utf8')).toBe(name)
      }
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })

  test('the tools stamp is the stamp of the cached build', () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-provision-host-'))
    try {
      expect(createProvisionHost(cacheIn(root), async () => '').toolsStamp()).toBe('stamp-1')
    } finally {
      rmSync(root, {recursive: true, force: true})
    }
  })
})

describe('downloadTo', () => {
  test('writes the body to the path and returns its SHA-256', async () => {
    const server = Bun.serve({port: 0, fetch: () => new Response('installer bytes')})
    const dir = mkdtempSync(join(tmpdir(), 'vm-download-'))
    try {
      const path = join(dir, 'setup.msi')
      expect(await downloadTo(`http://127.0.0.1:${server.port}/setup.msi`, path)).toBe(sha256('installer bytes'))
      expect(readFileSync(path, 'utf8')).toBe('installer bytes')
    } finally {
      await server.stop(true)
      rmSync(dir, {recursive: true, force: true})
    }
  })

  test('refuses a response that is not a success, with exit 69', async () => {
    const server = Bun.serve({port: 0, fetch: () => new Response('gone', {status: 404})})
    const dir = mkdtempSync(join(tmpdir(), 'vm-download-'))
    try {
      const refusal = await rejection(() => downloadTo(`http://127.0.0.1:${server.port}/setup.msi`, join(dir, 'setup.msi')))
      expect(refusal.exitCode).toBe(EXIT.unavailable)
      expect(refusal.message).toContain('404')
    } finally {
      await server.stop(true)
      rmSync(dir, {recursive: true, force: true})
    }
  })
})
