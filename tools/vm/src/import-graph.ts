import {readFileSync, statSync} from 'node:fs'
import {dirname, join, normalize} from 'node:path'

const TOOL_ROOT = join(import.meta.dir, '..')

export type ModuleException = {file: string; module: string}

export type GraphRules = {label: string; forbiddenFiles: readonly string[]; forbiddenPrefixes: readonly string[]; forbiddenModules: readonly string[]}

const FROM_CLAUSE = /\b(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]*?\s+)?from\s*['"]([^'"]+)['"]/g
const BARE_IMPORT = /\bimport\s*['"]([^'"]+)['"]/g
const DYNAMIC_IMPORT = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const LEFTOVER_IMPORT = /^\s*import\b(?!\s*[.(])/m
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

const isForbiddenFile = (path: string, rules: GraphRules) => rules.forbiddenFiles.includes(path) || rules.forbiddenPrefixes.some(prefix => path.startsWith(prefix))

export type Finding = {core: string; message: string; moduleUse?: ModuleException}

export function findProblems(core: string, rules: GraphRules, readSource: ReadSource, isDirectory: IsDirectory = () => false): Finding[] {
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
      if (rules.forbiddenModules.includes(builtinName(specifier))) {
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
      if (isForbiddenFile(target, rules)) {
        findings.push({core, message: `${core} reaches ${rules.label}: ${chainTo(file, target)}`, moduleUse: {file, module: target}})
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

export function applyExceptions(findings: Finding[], exceptions: ModuleException[], listName: string): string[] {
  const unexcused = findings.filter(finding => finding.moduleUse === undefined || !isExcused(finding.moduleUse, exceptions))
  const stale = exceptions.filter(exception => !findings.some(finding => finding.moduleUse !== undefined && sameException(exception, finding.moduleUse)))
  return [...unexcused.map(finding => finding.message), ...stale.map(exception => `stale exception: ${exception.file} no longer imports ${exception.module}, so remove it from ${listName}`)]
}

export const readFromDisk: ReadSource = path => {
  const full = join(TOOL_ROOT, path)
  const stats = statSync(full, {throwIfNoEntry: false})
  return stats?.isFile() ? readFileSync(full, 'utf8') : undefined
}

export const isDirectoryOnDisk: IsDirectory = path => statSync(join(TOOL_ROOT, path), {throwIfNoEntry: false})?.isDirectory() === true
