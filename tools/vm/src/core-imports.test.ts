import {describe, expect, test} from 'bun:test'
import {existsSync, readFileSync} from 'node:fs'
import {dirname, join, normalize} from 'node:path'

const TOOL_ROOT = join(import.meta.dir, '..')

export const CORE_FILES = [
  'src/args.ts',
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

const FORBIDDEN_FILES = ['src/proc.ts', 'src/boot.ts', 'src/leases.ts', 'src/commands.ts']
const FORBIDDEN_PREFIXES = ['src/platform/']
const FORBIDDEN_MODULES = ['node:child_process', 'child_process']

const FROM_CLAUSE = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]*?\s+)?from\s*['"]([^'"]+)['"]/g
const BARE_IMPORT = /\bimport\s*['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const LEFTOVER_IMPORT = /^\s*import\s*(?!\.|\()/m
const LEFTOVER_FROM = /\bfrom\s*['"]/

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
  return {ok: true, specifiers}
}

export type ReadSource = (path: string) => string | undefined

export function resolveSpecifier(from: string, specifier: string, readSource: ReadSource): string | undefined {
  const base = normalize(join(dirname(from), specifier))
  return [base, `${base}.ts`, join(base, 'index.ts')].find(candidate => readSource(candidate) !== undefined)
}

const isForbiddenFile = (path: string) => FORBIDDEN_FILES.includes(path) || FORBIDDEN_PREFIXES.some(prefix => path.startsWith(prefix))

export type Finding = {core: string; message: string}

export function findProblems(core: string, readSource: ReadSource): Finding[] {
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
      if (FORBIDDEN_MODULES.includes(specifier)) {
        findings.push({core, message: `${core} reaches ${specifier}: ${chainTo(file, specifier)}`})
        continue
      }
      if (!specifier.startsWith('.')) continue
      const target = resolveSpecifier(file, specifier, readSource)
      if (target === undefined) {
        findings.push({core, message: `${core}: ${file} imports ${specifier}, which does not resolve to a file`})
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

const readFromDisk: ReadSource = path => {
  const full = join(TOOL_ROOT, path)
  return existsSync(full) ? readFileSync(full, 'utf8') : undefined
}

describe('core files never import platform code', () => {
  test('no core file reaches platform code, directly or through its imports', () => {
    const findings = CORE_FILES.flatMap(core => findProblems(core, readFromDisk))
    expect(findings.map(finding => finding.message)).toEqual([])
  })

  test('every core file that exists is read by the walker', () => {
    const existing = CORE_FILES.filter(core => readFromDisk(core) !== undefined)
    expect(existing.length).toBeGreaterThan(0)
    for (const core of existing) expect(parseSpecifiers(readFromDisk(core) ?? '').ok).toBe(true)
  })
})

describe('the import walker', () => {
  const files = (entries: Record<string, string>): ReadSource => path => entries[path]

  test('reports the full chain to a forbidden file', () => {
    const read = files({
      'src/lease.ts': `import {a} from './mid'`,
      'src/mid.ts': `export {b} from './deep/index'`,
      'src/deep/index.ts': `import {run} from '../proc'`,
      'src/proc.ts': `export const run = 1`
    })
    expect(findProblems('src/lease.ts', read).map(finding => finding.message)).toEqual([
      'src/lease.ts reaches platform code: src/lease.ts -> src/mid.ts -> src/deep/index.ts -> src/proc.ts'
    ])
  })

  test('flags node:child_process and anything under src/platform/', () => {
    const read = files({
      'src/a.ts': `import {spawn} from 'node:child_process'\nimport type {Vm} from './platform/mac/tart'`,
      'src/platform/mac/tart.ts': ''
    })
    expect(findProblems('src/a.ts', read).map(finding => finding.message)).toEqual([
      'src/a.ts reaches node:child_process: src/a.ts -> node:child_process',
      'src/a.ts reaches platform code: src/a.ts -> src/platform/mac/tart.ts'
    ])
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

  test('fails on a relative import that resolves to no file', () => {
    const read = files({'src/lease.ts': `import {a} from './missing'`})
    expect(findProblems('src/lease.ts', read).map(finding => finding.message)).toEqual(['src/lease.ts: src/lease.ts imports ./missing, which does not resolve to a file'])
  })

  test('skips a core file that does not exist yet', () => {
    expect(findProblems('src/naming.ts', files({}))).toEqual([])
  })

  test('survives an import cycle', () => {
    const read = files({'src/a.ts': `import './b'`, 'src/b.ts': `import './a'`})
    expect(findProblems('src/a.ts', read)).toEqual([])
  })
})
