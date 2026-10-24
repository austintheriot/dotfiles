import {createHash} from 'node:crypto'
import {existsSync, readFileSync, writeFileSync} from 'node:fs'
import {dirname, join, relative, resolve} from 'node:path'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {withPeSubsystem, type PeSubsystem} from './pe'

export const WIN_TOOL_NAMES = ['vm-launcher', 'vm-relay', 'vm-session', 'vm-recorder'] as const
export type WinToolName = (typeof WIN_TOOL_NAMES)[number]
export type BuiltWinTool = {path: string; sha256: string}

export type WinBunTarget = 'bun-windows-x64' | 'bun-windows-aarch64'

// vm-session reaches user32 through bun:ffi for input, and the aarch64 Windows build has no bun:ffi ("TinyCC is disabled").
const X64_TOOLS: ReadonlySet<WinToolName> = new Set(['vm-launcher', 'vm-session'])

export const targetFor = (name: WinToolName): WinBunTarget => (X64_TOOLS.has(name) ? 'bun-windows-x64' : 'bun-windows-aarch64')

// vm-relay runs as SYSTEM in session 0, which has no desktop, so it needs no window guard, and prlctl carries stdio only for a console program.
export const subsystemFor = (name: WinToolName): PeSubsystem => (name === 'vm-relay' ? 'console' : 'gui')

const VM_ROOT = join(import.meta.dir, '..', '..', '..')
const GUEST_DIR = join(VM_ROOT, 'guest', 'win')
const LOCKFILE = join(VM_ROOT, 'bun.lock')
const toolEntry = (name: WinToolName) => join(GUEST_DIR, `${name}.ts`)

const transpiler = new Bun.Transpiler({loader: 'ts'})

function resolveRelative(from: string, specifier: string): string {
  const base = resolve(dirname(from), specifier)
  const found = [base, `${base}.ts`, join(base, 'index.ts')].find(candidate => candidate.endsWith('.ts') && existsSync(candidate))
  if (found === undefined) throw new VmError(`${from} imports ${specifier}, and vm cannot find that file to hash it`, EXIT.software)
  return found
}

const relativeImports = (file: string): string[] =>
  transpiler
    .scanImports(readFileSync(file, 'utf8'))
    .map(entry => entry.path)
    .filter(specifier => specifier.startsWith('.'))
    .map(specifier => resolveRelative(file, specifier))

function importGraph(pending: readonly string[], seen: ReadonlySet<string>): ReadonlySet<string> {
  const [next, ...rest] = pending
  if (next === undefined) return seen
  if (seen.has(next)) return importGraph(rest, seen)
  return importGraph([...rest, ...relativeImports(next)], new Set([...seen, next]))
}

// Hashes every local file the entries reach through relative imports, so a change in a shared src module moves the hash.
// Packages are covered by the lockfile in guestToolSourceKey.
export function sourceGraphHash(root: string, entries: readonly string[]): string {
  const hash = createHash('sha256')
  for (const file of [...importGraph(entries, new Set())].sort()) hash.update(relative(root, file)).update('\0').update(readFileSync(file)).update('\0')
  return hash.digest('hex')
}

// Everything that decides the bytes of a build: the sources, the Bun that compiles them, the packages, and each target and subsystem.
export function guestToolSourceKey(): string {
  return createHash('sha256')
    .update(sourceGraphHash(VM_ROOT, WIN_TOOL_NAMES.map(toolEntry)))
    .update(Bun.version)
    .update(readFileSync(LOCKFILE))
    .update(JSON.stringify(WIN_TOOL_NAMES.map(name => [name, targetFor(name), subsystemFor(name)])))
    .digest('hex')
}

export type CompileTool = (name: WinToolName, outFile: string) => void

export const compileArgv = (name: WinToolName, outFile: string): string[] => [process.execPath, 'build', '--compile', `--target=${targetFor(name)}`, toolEntry(name), '--outfile', outFile]

export const compileWinTool: CompileTool = (name, outFile) => {
  const child = Bun.spawnSync(compileArgv(name, outFile), {stdout: 'pipe', stderr: 'pipe'})
  if (child.exitCode !== 0) throw new VmError(`bun build failed for ${name} with exit code ${child.exitCode}: ${(child.stderr.toString() || child.stdout.toString()).trim()}`, EXIT.software)
}

export function buildWinTool(name: WinToolName, outFile: string, compile: CompileTool): BuiltWinTool {
  compile(name, outFile)
  try {
    const patched = withPeSubsystem(new Uint8Array(readFileSync(outFile)), subsystemFor(name))
    writeFileSync(outFile, patched)
    return {path: outFile, sha256: createHash('sha256').update(patched).digest('hex')}
  } catch (error) {
    if (error instanceof VmError) throw error
    throw new VmError(`could not patch ${outFile}: ${errorText(error)}`, EXIT.software, {cause: error})
  }
}
