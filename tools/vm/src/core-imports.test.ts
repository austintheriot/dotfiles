import {describe, expect, test} from 'bun:test'
import {readFileSync, statSync} from 'node:fs'
import {dirname, join, normalize} from 'node:path'

const TOOL_ROOT = join(import.meta.dir, '..')

export const CORE_FILES = [
  'src/args.ts',
  'src/vm-types.ts',
  'src/naming.ts',
  'src/lease.ts',
  'src/admission.ts',
  'src/teardown.ts',
  'src/host-paths.ts',
  'src/profile-core.ts',
  'src/image/steps.ts',
  'src/image/plan.ts',
  'src/doctor-core.ts',
  'video/cli-core.ts',
  'video/core.ts',
  'video/timeline.ts',
  'video/render.ts',
  'video/overlays.ts',
  'video/recording-state.ts'
]

export const LATER_TASK_FILES = ['src/naming.ts', 'src/admission.ts', 'src/teardown.ts', 'src/host-paths.ts', 'video/cli-core.ts']

const FORBIDDEN_FILES = ['src/proc.ts', 'src/boot.ts', 'src/leases.ts', 'src/commands.ts']
const FORBIDDEN_PREFIXES = ['src/platform/']
const FORBIDDEN_MODULES = ['fs', 'fs/promises', 'child_process', 'net', 'http', 'https']

export type ModuleException = {file: string; module: string}

export const MODULE_EXCEPTIONS: ModuleException[] = [
  {file: 'video/render.ts', module: 'node:fs'},
  {file: 'video/overlays.ts', module: 'node:fs'},
  {file: 'video/recording-state.ts', module: 'node:fs'}
]

const FROM_CLAUSE = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]*?\s+)?from\s*['"]([^'"]+)['"]/g
const BARE_IMPORT = /\bimport\s*['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const LEFTOVER_IMPORT = /^\s*import\s*(?!\.|\()/m
const LEFTOVER_FROM = /\bfrom\s*['"]/
const LEFTOVER_DYNAMIC_IMPORT = /\bimport\s*\(/
const REQUIRE_CALL = /\brequire\s*\(/

export type ParsedSource = {ok: true; specifiers: string[]} | {ok: false; reason: string}

export function parseSpecifiers(source: string): ParsedSource {
  const specifiers: string[] = []
  const rest = [FROM_CLAUSE, BARE_IMPORT, DYNAMIC_IMPORT].reduce((text, pattern) => {
    return text.replace(pattern, (_whole, specifier: string) => {
      specifiers.push(specifier)
      return ''
    })
  }, source)
  if (LEFTOVER_IMPORT.test(rest) || LEFTOVER_FROM.test(rest)) return {ok: false, reason: 'an import statement did not match the walker patterns'}
  if (LEFTOVER_DYNAMIC_IMPORT.test(rest)) return {ok: false, reason: 'a dynamic import() does not take a plain string literal'}
  if (REQUIRE_CALL.test(rest)) return {ok: false, reason: 'a require() call is not an import the walker follows'}
  return {ok: true, specifiers}
}

export type ReadSource = (path: string) => string | undefined

export type IsDirectory = (path: string) => boolean

export const resolveBase = (from: string, specifier: string): string => normalize(join(dirname(from), specifier))

export function resolveSpecifier(from: string, specifier: string, readSource: ReadSource): string | undefined {
  const base = resolveBase(from, specifier)
  return [base, `${base}.ts`, join(base, 'index.ts')].find(candidate => readSource(candidate) !== undefined)
}

const builtinName = (specifier: string): string => specifier.replace(/^node:/, '')

const isForbiddenFile = (path: string) => FORBIDDEN_FILES.includes(path) || FORBIDDEN_PREFIXES.some(prefix => path.startsWith(prefix))

export type Finding = {core: string; message: string; moduleUse?: ModuleException}

export function findProblems(core: string, readSource: ReadSource, isDirectory: IsDirectory = () => false): Finding[] {
  if (readSource(core) === undefined) return []
  const parents = new Map<string, string | undefined>([[core, undefined]])
  const queue = [core]
  const findings: Finding[] = []
  const chainTo = (path: string, last: string): string => {
    const chain: string[] = [last]
    for (let step: string | undefined = path; step !== undefined; step = parents.get(step)) chain.unshift(step)
    return chain.join(' -> ')
  }
  for (const file of queue) {
    const source = readSource(file)
    if (source === undefined) continue
    const parsed = parseSpecifiers(source)
    if (!parsed.ok) {
      findings.push({core, message: `${core}: cannot parse ${file}: ${parsed.reason}`})
      continue
    }
    for (const specifier of parsed.specifiers) {
      if (FORBIDDEN_MODULES.includes(builtinName(specifier))) {
        const module = `node:${builtinName(specifier)}`
        findings.push({core, message: `${core} reaches ${module}: ${chainTo(file, module)}`, moduleUse: {file, module}})
        continue
      }
      if (!specifier.startsWith('.')) continue
      const target = resolveSpecifier(file, specifier, readSource)
      if (target === undefined) {
        const base = resolveBase(file, specifier)
        const reason = isDirectory(base) ? `${base} is a directory with no index.ts, not a file` : 'it does not resolve to a file'
        findings.push({core, message: `${core}: ${file} imports ${specifier}, but ${reason}`})
        continue
      }
      if (isForbiddenFile(target)) {
        findings.push({core, message: `${core} reaches platform code: ${chainTo(file, target)}`})
        continue
      }
      if (parents.has(target)) continue
      parents.set(target, file)
      queue.push(target)
    }
  }
  return findings
}

const sameException = (left: ModuleException, right: ModuleException) => left.file === right.file && left.module === right.module

const isExcused = (use: ModuleException, exceptions: ModuleException[]) => exceptions.some(exception => sameException(exception, use))

export function applyExceptions(findings: Finding[], exceptions: ModuleException[]): string[] {
  const unexcused = findings.filter(finding => finding.moduleUse === undefined || !isExcused(finding.moduleUse, exceptions))
  const stale = exceptions.filter(exception => !findings.some(finding => finding.moduleUse !== undefined && sameException(exception, finding.moduleUse)))
  return [...unexcused.map(finding => finding.message), ...stale.map(exception => `stale exception: ${exception.file} no longer imports ${exception.module}, so remove it from MODULE_EXCEPTIONS`)]
}

const readFromDisk: ReadSource = path => {
  const full = join(TOOL_ROOT, path)
  const stats = statSync(full, {throwIfNoEntry: false})
  return stats?.isFile() ? readFileSync(full, 'utf8') : undefined
}

const isDirectoryOnDisk: IsDirectory = path => statSync(join(TOOL_ROOT, path), {throwIfNoEntry: false})?.isDirectory() === true

describe('core files never import platform code', () => {
  test('no core file reaches platform code or a forbidden module, beyond the pinned exceptions', () => {
    const findings = CORE_FILES.flatMap(core => findProblems(core, readFromDisk, isDirectoryOnDisk))
    expect(applyExceptions(findings, MODULE_EXCEPTIONS)).toEqual([])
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

  test('allows node:path and node:os', () => {
    expect(findProblems('src/a.ts', files({'src/a.ts': `import {join} from 'node:path'\nimport {homedir} from 'node:os'`}))).toEqual([])
  })

  test('reads multi-line imports and exports', () => {
    const source = `import {\n  one,\n  two\n} from './x'\nexport type {\n  Three\n} from './y'\nimport './z'\nconst lazy = import('./w')`
    expect(parseSpecifiers(source)).toEqual({ok: true, specifiers: ['./x', './y', './z', './w']})
  })

  test('ignores import.meta and bare packages', () => {
    expect(parseSpecifiers(`import {z} from 'zod'\nconst dir = import.meta.dir`)).toEqual({ok: true, specifiers: ['zod']})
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
    expect(applyExceptions(findProblems('video/render.ts', read), [fsUse])).toEqual([])
  })

  test('do not excuse an unlisted import', () => {
    expect(applyExceptions(findProblems('video/render.ts', read), [])).toEqual(['video/render.ts reaches node:fs: video/render.ts -> node:fs'])
  })

  test('fail when a listed import is gone, so the list only shrinks', () => {
    const clean: ReadSource = path => (path === 'video/render.ts' ? `export const x = 1` : undefined)
    expect(applyExceptions(findProblems('video/render.ts', clean), [fsUse])).toEqual([
      'stale exception: video/render.ts no longer imports node:fs, so remove it from MODULE_EXCEPTIONS'
    ])
  })
})
