import {describe, expect, test} from 'bun:test'
import {
  applyExceptions,
  findProblems as findWithRules,
  isDirectoryOnDisk,
  parseSpecifiers,
  readFromDisk,
  type Finding,
  type GraphRules,
  type IsDirectory,
  type ModuleException,
  type ReadSource
} from './import-graph'

export const CORE_FILES = [
  'src/args.ts',
  'src/vm-types.ts',
  'src/naming.ts',
  'src/base-migration.ts',
  'src/lease.ts',
  'src/admission.ts',
  'src/host-guests-core.ts',
  'src/teardown.ts',
  'src/host-paths.ts',
  'src/profile-core.ts',
  'src/image/steps.ts',
  'src/image/plan.ts',
  'src/doctor-core.ts',
  'src/recording-core.ts',
  'src/host-cpu.ts',
  'src/platform/win/pe.ts',
  'src/platform/win/exec-core.ts',
  'src/platform/win/tail.ts',
  'src/platform/win/pvs.ts',
  'src/platform/win/guest-paths.ts',
  'src/platform/win/isolation.ts',
  'src/platform/win/pf.ts',
  'src/platform/win/relay-core.ts',
  'src/platform/win/chrome-policy.ts',
  'src/platform/win/input-core.ts',
  'src/platform/win/capture-core.ts',
  'src/platform/win/audio.ts',
  'src/platform/win/steps.ts',
  'src/platform/win/quiescence.ts',
  'src/platform/win/logon-core.ts',
  'video/cli-core.ts',
  'video/core.ts',
  'video/timeline.ts',
  'video/render.ts',
  'video/overlays.ts',
  'video/recording-state.ts'
]

export const LATER_TASK_FILES = ['video/cli-core.ts']

const CORE_RULES: GraphRules = {
  label: 'platform code',
  forbiddenFiles: ['src/proc.ts', 'src/leases.ts', 'src/commands.ts'],
  forbiddenPrefixes: ['src/platform/'],
  forbiddenModules: ['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'os']
}

export const MODULE_EXCEPTIONS: ModuleException[] = [
  {file: 'video/render.ts', module: 'node:fs'},
  {file: 'video/render.ts', module: 'node:os'},
  {file: 'video/overlays.ts', module: 'node:fs'},
  {file: 'video/overlays.ts', module: 'node:os'},
  {file: 'video/recording-state.ts', module: 'node:fs'}
]

const findProblems = (core: string, readSource: ReadSource, isDirectory?: IsDirectory) => findWithRules(core, CORE_RULES, readSource, isDirectory)

describe('core files never import platform code', () => {
  test('no core file reaches platform code or a forbidden module, beyond the pinned exceptions', () => {
    const findings = CORE_FILES.flatMap(core => findProblems(core, readFromDisk, isDirectoryOnDisk))
    expect(applyExceptions(findings, MODULE_EXCEPTIONS, 'MODULE_EXCEPTIONS')).toEqual([])
  })

  test('every core file exists unless a later task creates it', () => {
    const missing = CORE_FILES.filter(core => !LATER_TASK_FILES.includes(core) && readFromDisk(core) === undefined)
    expect(missing).toEqual([])
  })

  test('the later-task list names only core files', () => {
    expect(LATER_TASK_FILES.filter(file => !CORE_FILES.includes(file))).toEqual([])
  })

  test('every core file that exists is read by the walker', () => {
    const existing = CORE_FILES.filter(core => readFromDisk(core) !== undefined)
    expect(existing.length).toBeGreaterThan(0)
    for (const core of existing) expect(parseSpecifiers(readFromDisk(core) ?? '').ok).toBe(true)
  })
})

describe('the import walker', () => {
  const files = (entries: Record<string, string>): ReadSource => path => entries[path]
  const messages = (findings: Finding[]) => findings.map(finding => finding.message)

  test('reports the full chain to a forbidden file', () => {
    const read = files({
      'src/lease.ts': `import {a} from './mid'`,
      'src/mid.ts': `export {b} from './deep/index'`,
      'src/deep/index.ts': `import {run} from '../proc'`,
      'src/proc.ts': `export const run = 1`
    })
    expect(messages(findProblems('src/lease.ts', read))).toEqual([
      'src/lease.ts reaches platform code: src/lease.ts -> src/mid.ts -> src/deep/index.ts -> src/proc.ts'
    ])
  })

  test('flags node:child_process and anything under src/platform/', () => {
    const read = files({
      'src/a.ts': `import {spawn} from 'node:child_process'\nimport type {Vm} from './platform/mac/tart'`,
      'src/platform/mac/tart.ts': ''
    })
    expect(messages(findProblems('src/a.ts', read))).toEqual([
      'src/a.ts reaches node:child_process: src/a.ts -> node:child_process',
      'src/a.ts reaches platform code: src/a.ts -> src/platform/mac/tart.ts'
    ])
  })

  test('flags every forbidden builtin, with or without the node: prefix', () => {
    const modules = ['node:fs', 'fs', 'node:fs/promises', 'node:net', 'http', 'node:https']
    const found = modules.map(module => findProblems('src/a.ts', files({'src/a.ts': `import x from '${module}'`})).map(finding => finding.moduleUse?.module))
    expect(found).toEqual([['node:fs'], ['node:fs'], ['node:fs/promises'], ['node:net'], ['node:http'], ['node:https']])
  })

  test('allows node:path', () => {
    expect(findProblems('src/a.ts', files({'src/a.ts': `import {join} from 'node:path'`}))).toEqual([])
  })

  test('flags node:os, because homedir() reads $HOME, which the caller sets', () => {
    expect(findProblems('src/a.ts', files({'src/a.ts': `import {homedir} from 'node:os'`})).map(finding => finding.moduleUse?.module)).toEqual(['node:os'])
  })

  test('reads multi-line imports and exports', () => {
    const source = `import {\n  one,\n  two\n} from './x'\nexport type {\n  Three\n} from './y'\nimport './z'\nconst lazy = import('./w')`
    expect(parseSpecifiers(source)).toEqual({ok: true, specifiers: ['./x', './y', './z', './w']})
  })

  test('ignores import.meta and bare packages', () => {
    expect(parseSpecifiers(`import {z} from 'zod'\nconst dir = import.meta.dir`)).toEqual({ok: true, specifiers: ['zod']})
  })

  test('ignores a line that starts with an identifier beginning with import', () => {
    expect(parseSpecifiers(`import {a} from './a'\n    importCookies(vm)\nimporter()`)).toEqual({ok: true, specifiers: ['./a']})
  })

  test('fails on an import statement it cannot read', () => {
    expect(parseSpecifiers(`import x = require('./x')`).ok).toBe(false)
    const read = files({'src/lease.ts': `import x = require('./proc')`})
    expect(findProblems('src/lease.ts', read)).toHaveLength(1)
  })

  test('fails on a dynamic import with a variable', () => {
    expect(parseSpecifiers('const load = (name: string) => import(name)').ok).toBe(false)
  })

  test('fails on a dynamic import with a template literal', () => {
    expect(parseSpecifiers('const load = (name: string) => import(`./${name}`)').ok).toBe(false)
  })

  test('fails on a require call', () => {
    expect(parseSpecifiers(`const fs = require('node:fs')`).ok).toBe(false)
    expect(parseSpecifiers(`const lazy = module.require ('x')`).ok).toBe(false)
  })

  test('fails on a relative import that resolves to no file', () => {
    const read = files({'src/lease.ts': `import {a} from './missing'`})
    expect(messages(findProblems('src/lease.ts', read))).toEqual(['src/lease.ts: src/lease.ts imports ./missing, but it does not resolve to a file'])
  })

  test('fails with a clear message on a specifier that resolves to a directory', () => {
    const read = files({'src/lease.ts': `import {a} from './dir'`})
    const isDirectory: IsDirectory = path => path === 'src/dir'
    expect(messages(findProblems('src/lease.ts', read, isDirectory))).toEqual(['src/lease.ts: src/lease.ts imports ./dir, but src/dir is a directory with no index.ts, not a file'])
  })

  test('skips a core file that does not exist yet', () => {
    expect(findProblems('src/naming.ts', files({}))).toEqual([])
  })

  test('survives an import cycle', () => {
    const read = files({'src/a.ts': `import './b'`, 'src/b.ts': `import './a'`})
    expect(findProblems('src/a.ts', read)).toEqual([])
  })
})

describe('the module exceptions', () => {
  const fsUse = {file: 'video/render.ts', module: 'node:fs'}
  const read: ReadSource = path => (path === 'video/render.ts' ? `import {existsSync} from 'node:fs'` : undefined)

  test('excuse a listed import', () => {
    expect(applyExceptions(findProblems('video/render.ts', read), [fsUse], 'MODULE_EXCEPTIONS')).toEqual([])
  })

  test('do not excuse an unlisted import', () => {
    expect(applyExceptions(findProblems('video/render.ts', read), [], 'MODULE_EXCEPTIONS')).toEqual(['video/render.ts reaches node:fs: video/render.ts -> node:fs'])
  })

  test('fail when a listed import is gone, so the list only shrinks', () => {
    const clean: ReadSource = path => (path === 'video/render.ts' ? `export const x = 1` : undefined)
    expect(applyExceptions(findProblems('video/render.ts', clean), [fsUse], 'MODULE_EXCEPTIONS')).toEqual([
      'stale exception: video/render.ts no longer imports node:fs, so remove it from MODULE_EXCEPTIONS'
    ])
  })
})
