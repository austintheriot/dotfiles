import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {buildWinTool, WIN_TOOL_NAMES, type BuiltWinTool, type CompileTool, type WinToolName} from './guest-tools'

export type CachedTools = {stamp: string; tools: Readonly<Record<WinToolName, BuiltWinTool>>}
export interface IGuestToolCache {
  // The tools built from the current sources, or undefined when they need a build. Never builds.
  current(): CachedTools | undefined
  ensure(): CachedTools
}
export type ToolCacheDeps = {dir: string; sourceKey: () => string; compile: CompileTool}

const MANIFEST = 'manifest.json'
const Manifest = z.object({tools: z.record(z.string())})

const sha256Of = (path: string): string | undefined => {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return undefined
  }
}

// Doctor compares this with the guestTools input of each base, so it names the exact bytes a base was provisioned with.
export const toolsStamp = (tools: Readonly<Record<WinToolName, BuiltWinTool>>): string =>
  createHash('sha256')
    .update(WIN_TOOL_NAMES.map(name => `${name}:${tools[name].sha256}`).join('\n'))
    .digest('hex')

function toolsOf(dir: string, hashes: Readonly<Record<string, string>>): Record<WinToolName, BuiltWinTool> | undefined {
  const toolAt = (name: WinToolName): BuiltWinTool | undefined => {
    const path = join(dir, `${name}.exe`)
    const sha256 = hashes[name]
    return sha256 !== undefined && sha256Of(path) === sha256 ? {path, sha256} : undefined
  }
  const launcher = toolAt('vm-launcher')
  const relay = toolAt('vm-relay')
  const session = toolAt('vm-session')
  const recorder = toolAt('vm-recorder')
  if (launcher === undefined || relay === undefined || session === undefined || recorder === undefined) return undefined
  return {'vm-launcher': launcher, 'vm-relay': relay, 'vm-session': session, 'vm-recorder': recorder}
}

function readEntry(dir: string): CachedTools | undefined {
  try {
    const parsed = Manifest.safeParse(JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')))
    const tools = parsed.success ? toolsOf(dir, parsed.data.tools) : undefined
    return tools === undefined ? undefined : {stamp: toolsStamp(tools), tools}
  } catch {
    return undefined
  }
}

const failure = (action: string, path: string, error: unknown) => new VmError(`could not ${action} ${path}: ${errorText(error)}`, EXIT.ioErr, {cause: error})

// Builds into a directory of its own and renames it into place, so a crash or a second vm building at once never leaves a half entry.
function buildEntry(deps: ToolCacheDeps, target: string): void {
  const partial = `${target}.partial-${process.pid}`
  try {
    rmSync(partial, {recursive: true, force: true})
    mkdirSync(partial, {recursive: true})
    const built = WIN_TOOL_NAMES.map(name => [name, buildWinTool(name, join(partial, `${name}.exe`), deps.compile).sha256] as const)
    writeFileSync(join(partial, MANIFEST), JSON.stringify({tools: Object.fromEntries(built)}))
    rmSync(target, {recursive: true, force: true})
    renameSync(partial, target)
  } catch (error) {
    rmSync(partial, {recursive: true, force: true})
    if (error instanceof VmError) throw error
    throw failure('build the guest tools in', target, error)
  }
}

export function guestToolCache(deps: ToolCacheDeps): IGuestToolCache {
  const entryDir = () => join(deps.dir, deps.sourceKey())
  const current = () => {
    const dir = entryDir()
    return existsSync(dir) ? readEntry(dir) : undefined
  }
  return {
    current,
    ensure: () => {
      const found = current()
      if (found !== undefined) return found
      const dir = entryDir()
      buildEntry(deps, dir)
      const built = readEntry(dir)
      if (built === undefined) throw new VmError(`the guest tools in ${dir} do not match their manifest right after the build`, EXIT.software)
      return built
    }
  }
}
