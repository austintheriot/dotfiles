import {describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {subsystemFor, WIN_TOOL_NAMES, type WinToolName} from './guest-tools'
import {peSubsystem} from './pe'
import {guestToolCache, toolsStamp} from './tool-cache'

const PE_OFFSET = 0x80
const syntheticPe = (seed: string): Uint8Array => {
  const image = new Uint8Array(PE_OFFSET + 24 + 96 + seed.length)
  const view = new DataView(image.buffer)
  image[0] = 0x4d
  image[1] = 0x5a
  view.setUint32(0x3c, PE_OFFSET, true)
  image.set([0x50, 0x45, 0, 0], PE_OFFSET)
  image.set(new TextEncoder().encode(seed), PE_OFFSET + 24 + 96)
  return image
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function setup(options: {key?: string; failOn?: WinToolName} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vm-tool-cache-'))
  const state = {key: options.key ?? 'key-1', compiles: [] as WinToolName[], version: 'v1'}
  const cache = guestToolCache({
    dir,
    sourceKey: () => state.key,
    compile: (name, outFile) => {
      if (name === options.failOn) throw new Error(`bun build failed for ${name}`)
      state.compiles.push(name)
      writeFileSync(outFile, syntheticPe(`${name}-${state.version}`))
    }
  })
  return {dir, state, cache}
}

describe('the guest tool cache', () => {
  test('has nothing current before the first build', () => {
    const world = setup()
    expect(world.cache.current()).toBeUndefined()
    expect(world.state.compiles).toEqual([])
  })

  test('builds every tool once, patched to its subsystem, with the hash of the patched file', () => {
    const world = setup()
    const built = world.cache.ensure()
    expect(world.state.compiles.sort()).toEqual([...WIN_TOOL_NAMES].sort())
    for (const name of WIN_TOOL_NAMES) {
      const bytes = new Uint8Array(readFileSync(built.tools[name].path))
      expect(peSubsystem(bytes)).toBe(subsystemFor(name))
      expect(built.tools[name].sha256).toBe(sha256(bytes))
    }
  })

  test('reuses the build for the same sources without compiling again', () => {
    const world = setup()
    const first = world.cache.ensure()
    world.state.compiles.length = 0
    expect(world.cache.ensure()).toEqual(first)
    expect(world.cache.current()).toEqual(first)
    expect(world.state.compiles).toEqual([])
  })

  test('builds again when the sources change, and the stamp follows the new artifacts', () => {
    const world = setup()
    const first = world.cache.ensure()
    world.state.key = 'key-2'
    world.state.version = 'v2'
    expect(world.cache.current()).toBeUndefined()
    const second = world.cache.ensure()
    expect(second.stamp).not.toBe(first.stamp)
  })

  test('the stamp is the hash of the built artifacts, not of the source key', () => {
    const left = setup({key: 'same'})
    const right = setup({key: 'same'})
    right.state.version = 'other bytes'
    expect(left.cache.ensure().stamp).not.toBe(right.cache.ensure().stamp)
    expect(left.cache.ensure().stamp).toBe(toolsStamp(left.cache.ensure().tools))
  })

  test('does not trust a cached tool whose bytes changed on disk', () => {
    const world = setup()
    const built = world.cache.ensure()
    writeFileSync(built.tools['vm-relay'].path, 'tampered')
    expect(world.cache.current()).toBeUndefined()
    world.state.compiles.length = 0
    world.cache.ensure()
    expect(world.state.compiles.length).toBe(WIN_TOOL_NAMES.length)
  })

  test('a failed build leaves no current entry and no partial directory', () => {
    const world = setup({failOn: 'vm-session'})
    expect(() => world.cache.ensure()).toThrow('bun build failed for vm-session')
    expect(world.cache.current()).toBeUndefined()
    expect(readdirSync(world.dir)).toEqual([])
  })

  test('a build for another source key stays out of the current entry', () => {
    const world = setup()
    world.cache.ensure()
    world.state.key = 'key-2'
    expect(world.cache.current()).toBeUndefined()
    expect(existsSync(join(world.dir, 'key-1'))).toBe(true)
  })
})
