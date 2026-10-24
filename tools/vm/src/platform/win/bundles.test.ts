import {afterAll, describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {createFileBundleStore, memoryBundleStore, type IBundleStore} from './bundles'

type StoreWorld = {store: IBundleStore; root: string; seedBundle(path: string, config: string): void; seedDirectory(path: string): void; exists(path: string): boolean}

function memoryWorld(): StoreWorld {
  const store = memoryBundleStore()
  return {
    store,
    root: '/vms',
    seedBundle: (path, config) => store.seed(path, {'config.pvs': config}),
    seedDirectory: path => store.seed(path, {}),
    exists: path => store.directories().includes(path)
  }
}

const fileRoots: string[] = []
afterAll(() => fileRoots.forEach(root => rmSync(root, {recursive: true, force: true})))

function fileWorld(): StoreWorld {
  const root = mkdtempSync(join(tmpdir(), 'vm-bundles-'))
  fileRoots.push(root)
  return {
    store: createFileBundleStore(),
    root,
    seedBundle: (path, config) => {
      mkdirSync(path, {recursive: true})
      writeFileSync(join(path, 'config.pvs'), config)
    },
    seedDirectory: path => mkdirSync(path, {recursive: true}),
    exists: path => existsSync(path)
  }
}

const WORLDS: [string, () => StoreWorld][] = [
  ['memoryBundleStore', memoryWorld],
  ['fileBundleStore', fileWorld]
]

for (const [label, makeWorld] of WORLDS) {
  describe(label, () => {
    test('copyOnWrite copies the config and leaves the source', () => {
      const world = makeWorld()
      const base = join(world.root, 'pr-qa-base-win-1.pvm')
      const copy = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      world.seedBundle(base, '<base/>')
      world.store.copyOnWrite(base, copy)
      expect(world.store.readConfig(copy)).toBe('<base/>')
      expect(world.store.readConfig(base)).toBe('<base/>')
    })

    test('copyOnWrite refuses a target that exists, and keeps it', () => {
      const world = makeWorld()
      const base = join(world.root, 'pr-qa-base-win-1.pvm')
      const copy = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      world.seedBundle(base, '<base/>')
      world.seedBundle(copy, '<other/>')
      expect(vmErrorFrom(() => world.store.copyOnWrite(base, copy)).exitCode).toBe(EXIT.inUse)
      expect(world.store.readConfig(copy)).toBe('<other/>')
    })

    test('writeConfig changes only the copy', () => {
      const world = makeWorld()
      const base = join(world.root, 'pr-qa-base-win-1.pvm')
      const copy = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      world.seedBundle(base, '<base/>')
      world.store.copyOnWrite(base, copy)
      world.store.writeConfig(copy, '<clone/>')
      expect([world.store.readConfig(base), world.store.readConfig(copy)]).toEqual(['<base/>', '<clone/>'])
    })

    test('renameNew moves the bundle to a free name', () => {
      const world = makeWorld()
      const partial = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      const target = join(world.root, 'pr-qa-7-win.pvm')
      world.seedBundle(partial, '<clone/>')
      world.store.renameNew(partial, target)
      expect([world.exists(partial), world.store.readConfig(target)]).toEqual([false, '<clone/>'])
    })

    test('renameNew refuses an empty target directory', () => {
      const world = makeWorld()
      const partial = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      const target = join(world.root, 'pr-qa-7-win.pvm')
      world.seedBundle(partial, '<clone/>')
      world.seedDirectory(target)
      expect(vmErrorFrom(() => world.store.renameNew(partial, target)).exitCode).toBe(EXIT.inUse)
      expect([world.exists(partial), world.exists(target)]).toEqual([true, true])
      expect(world.store.readConfig(partial)).toBe('<clone/>')
    })

    test('renameNew refuses a target bundle and keeps its config', () => {
      const world = makeWorld()
      const partial = join(world.root, 'pr-qa-7-win.pvm.partial-41')
      const target = join(world.root, 'pr-qa-7-win.pvm')
      world.seedBundle(partial, '<clone/>')
      world.seedBundle(target, '<existing/>')
      expect(vmErrorFrom(() => world.store.renameNew(partial, target)).exitCode).toBe(EXIT.inUse)
      expect(world.store.readConfig(target)).toBe('<existing/>')
    })

    test('remove deletes a bundle and everything under it, and a missing path is not an error', () => {
      const world = makeWorld()
      const bundle = join(world.root, 'pr-qa-7-win.pvm')
      world.seedBundle(bundle, '<clone/>')
      world.store.remove(bundle)
      world.store.remove(bundle)
      expect(world.exists(bundle)).toBe(false)
    })

    test('partials lists only partial copies in the directory', () => {
      const world = makeWorld()
      world.seedBundle(join(world.root, 'pr-qa-7-win.pvm.partial-41'), '<a/>')
      world.seedBundle(join(world.root, 'pr-qa-8-win.pvm.partial-9'), '<b/>')
      world.seedBundle(join(world.root, 'pr-qa-7-win.pvm'), '<c/>')
      expect(world.store.partials(world.root).sort()).toEqual([join(world.root, 'pr-qa-7-win.pvm.partial-41'), join(world.root, 'pr-qa-8-win.pvm.partial-9')])
    })

    test('backups lists only the step copies of the one bundle', () => {
      const world = makeWorld()
      const bundle = join(world.root, 'pr-qa-base-win-1.pvm')
      world.seedBundle(bundle, '<base/>')
      world.seedBundle(`${bundle}.backup-41`, '<a/>')
      world.seedBundle(join(world.root, 'pr-qa-base-win-2.pvm.backup-9'), '<b/>')
      world.seedBundle(`${bundle}.backup-x`, '<c/>')
      expect(world.store.backups(bundle)).toEqual([`${bundle}.backup-41`])
      expect(world.store.backups(join(world.root, 'missing', 'x.pvm'))).toEqual([])
    })

    test('partials of a missing directory is empty', () => {
      const world = makeWorld()
      expect(world.store.partials(join(world.root, 'missing'))).toEqual([])
    })

    test('readConfig of a missing bundle fails with EXIT.ioErr', () => {
      const world = makeWorld()
      expect(vmErrorFrom(() => world.store.readConfig(join(world.root, 'missing.pvm'))).exitCode).toBe(EXIT.ioErr)
    })
  })
}

describe('createFileBundleStore', () => {
  test('copyOnWrite copies every file of the bundle', () => {
    const root = mkdtempSync(join(tmpdir(), 'vm-bundles-'))
    const base = join(root, 'pr-qa-base-win-1.pvm')
    mkdirSync(join(base, 'harddisk.hdd'), {recursive: true})
    writeFileSync(join(base, 'config.pvs'), '<base/>')
    writeFileSync(join(base, 'harddisk.hdd', 'data.hds'), 'disk')
    createFileBundleStore().copyOnWrite(base, join(root, 'copy.pvm'))
    expect(readdirSync(join(root, 'copy.pvm')).sort()).toEqual(['config.pvs', 'harddisk.hdd'])
    expect(readFileSync(join(root, 'copy.pvm', 'harddisk.hdd', 'data.hds'), 'utf8')).toBe('disk')
    rmSync(root, {recursive: true, force: true})
  })
})
