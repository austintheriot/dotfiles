import {afterEach, expect, test} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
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

const realHome = (): string => Bun.spawnSync(['/usr/bin/id', '-P'], {env: {}}).stdout.toString().trim().split(':').at(-2) ?? ''

function plantedCaller() {
  const caller = mkdtempSync(join(tmpdir(), 'vm-launcher-'))
  dirs.push(caller)
  const bin = join(caller, 'bin')
  const fakeHome = join(caller, 'home')
  const markers = {preload: join(caller, 'preload-ran'), bun: join(caller, 'fake-bun-ran'), tart: join(caller, 'fake-tart-ran')}
  mkdirSync(bin)
  mkdirSync(fakeHome)
  writeFileSync(join(caller, 'planted.ts'), `require('node:fs').writeFileSync(${JSON.stringify(markers.preload)}, 'x')\n`)
  for (const [name, marker] of [['bun', markers.bun], ['tart', markers.tart]] as const) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexit 0\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const env = {HOME: fakeHome, PATH: `${bin}:/usr/bin:/bin`, BUN_OPTIONS: `--preload ${join(caller, 'planted.ts')}`, DYLD_INSERT_LIBRARIES: join(caller, 'planted.dylib')}
  return {caller, fakeHome, markers, env}
}

test('the launcher passes no caller variable outside its allowlist, so BUN_OPTIONS, PATH, and HOME from the caller do nothing', () => {
  const planted = plantedCaller()

  const help = Bun.spawnSync([launcher, '--help'], {cwd: planted.caller, env: planted.env, stdout: 'pipe', stderr: 'pipe'})

  expect({code: help.exitCode, stderr: help.stderr.toString()}).toEqual({code: 0, stderr: ''})
  expect(Object.values(planted.markers).filter(marker => existsSync(marker))).toEqual([])
})

test('vm reports the home from the password database, not the HOME the caller set', () => {
  const planted = plantedCaller()

  const pulled = Bun.spawnSync([launcher, 'pull', '7', 'mac', '/tmp/shot.png', '--to', '/tmp'], {cwd: planted.caller, env: planted.env, stdout: 'pipe', stderr: 'pipe'})

  const stderr = pulled.stderr.toString()
  expect(pulled.exitCode).toBe(64)
  expect(stderr).toContain(`It writes the file to ${join(realHome(), 'Library/Caches/vm/drop/pr-qa-7-mac/shot.png')}`)
  expect(stderr).not.toContain(planted.fakeHome)
  expect(Object.values(planted.markers).filter(marker => existsSync(marker))).toEqual([])
})

test('an allowlisted variable reaches vm unchanged, quotes and spaces included', () => {
  const planted = plantedCaller()
  const value = `/tmp/a b'c"$(touch ${planted.markers.preload})`

  const result = Bun.spawnSync([launcher, 'exec', '7', 'mac', 'true'], {cwd: planted.caller, env: {...planted.env, VM_PROFILE: value}, stdout: 'pipe', stderr: 'pipe'})

  expect(result.exitCode).toBe(78)
  expect(result.stderr.toString()).toContain(`refuses VM_PROFILE (set to ${value})`)
  expect(existsSync(planted.markers.preload)).toBe(false)
})
