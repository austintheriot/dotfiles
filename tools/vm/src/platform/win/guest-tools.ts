import {createHash} from 'node:crypto'
import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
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

const GUEST_DIR = join(import.meta.dir, '..', '..', '..', 'guest', 'win')

const TEST_OR_FAKE = /\.test\.ts$|^fake-/

// Covers the files in guest/win only. A change in a src module that a tool imports does not move the stamp.
export function guestToolsStamp(dir: string = GUEST_DIR): string {
  const hash = createHash('sha256')
  for (const file of readdirSync(dir).filter(name => name.endsWith('.ts') && !TEST_OR_FAKE.test(name)).sort()) hash.update(file).update('\0').update(readFileSync(join(dir, file))).update('\0')
  return hash.digest('hex')
}

const compile = async (name: WinToolName, outFile: string): Promise<void> => {
  const argv = ['bun', 'build', '--compile', `--target=${targetFor(name)}`, join(GUEST_DIR, `${name}.ts`), '--outfile', outFile]
  const child = Bun.spawn(argv, {stdout: 'pipe', stderr: 'pipe'})
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new VmError(`bun build failed for ${name} with exit code ${code}: ${(stderr || stdout).trim()}`, EXIT.software)
}

export const buildWinTools = async (outDir: string): Promise<Record<WinToolName, BuiltWinTool>> => {
  mkdirSync(outDir, {recursive: true})
  const built = await Promise.all(
    WIN_TOOL_NAMES.map(async (name): Promise<[WinToolName, BuiltWinTool]> => {
      const path = join(outDir, `${name}.exe`)
      await compile(name, path)
      try {
        const patched = withPeSubsystem(new Uint8Array(readFileSync(path)), subsystemFor(name))
        writeFileSync(path, patched)
        return [name, {path, sha256: createHash('sha256').update(patched).digest('hex')}]
      } catch (error) {
        if (error instanceof VmError) throw error
        throw new VmError(`could not patch ${path}: ${errorText(error)}`, EXIT.software, {cause: error})
      }
    })
  )
  return {
    'vm-launcher': pick(built, 'vm-launcher'),
    'vm-relay': pick(built, 'vm-relay'),
    'vm-session': pick(built, 'vm-session'),
    'vm-recorder': pick(built, 'vm-recorder')
  }
}

const pick = (built: [WinToolName, BuiltWinTool][], name: WinToolName): BuiltWinTool => {
  const found = built.find(([builtName]) => builtName === name)
  if (found === undefined) throw new VmError(`internal error: ${name} was not built`, EXIT.software)
  return found[1]
}
