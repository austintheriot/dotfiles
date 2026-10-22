import {afterEach, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const launcher = join(import.meta.dir, '..', 'bin', 'vm')
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, {recursive: true, force: true})
})

test('a bunfig.toml in the caller directory does not run code in vm', () => {
  const caller = mkdtempSync(join(tmpdir(), 'vm-launcher-'))
  dirs.push(caller)
  const marker = join(caller, 'preload-ran')
  writeFileSync(join(caller, 'planted.ts'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')\n`)
  writeFileSync(join(caller, 'bunfig.toml'), 'preload = ["./planted.ts"]\n')

  const result = Bun.spawnSync([launcher, '--help'], {cwd: caller, stdout: 'pipe', stderr: 'pipe'})

  expect(result.exitCode).toBe(0)
  expect(existsSync(marker)).toBe(false)
})
