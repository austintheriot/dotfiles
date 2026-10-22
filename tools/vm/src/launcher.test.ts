import {afterEach, expect, test} from 'bun:test'
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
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

test('Bun gets no caller variable outside the allowlist, so BUN_OPTIONS, DYLD_INSERT_LIBRARIES, HOME, and a bun or tart on the caller PATH do nothing', () => {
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

const LAUNCHER_COMMANDS = ['readlink', 'dirname', 'id', 'awk', 'env', 'bun', 'tart', 'cat', 'sed', 'pwd', 'cd', 'test', '[', 'echo', 'printf', 'sh', 'bash']

function shellProbe() {
  const caller = mkdtempSync(join(tmpdir(), 'vm-launcher-shell-'))
  dirs.push(caller)
  const bin = join(caller, 'bin')
  const markers = join(caller, 'markers')
  mkdirSync(bin)
  mkdirSync(markers)
  for (const name of LAUNCHER_COMMANDS) {
    writeFileSync(join(bin, name), `#!/bin/sh\n: > ${JSON.stringify(join(markers, `path-${name.replace('[', 'bracket')}`))}\nexit 1\n`)
    chmodSync(join(bin, name), 0o755)
  }
  const linked = join(caller, 'vm')
  symlinkSync(launcher, linked)
  return {caller, bin, markers, linked, ran: () => readdirSync(markers)}
}

test('the launcher shell runs no command from the caller PATH, also when it starts through a symlink', () => {
  const probe = shellProbe()

  const help = Bun.spawnSync([probe.linked, '--help'], {cwd: probe.caller, env: {PATH: `${probe.bin}:/usr/bin:/bin`, HOME: probe.caller}, stdout: 'pipe', stderr: 'pipe'})

  expect({code: help.exitCode, stderr: help.stderr.toString(), ran: probe.ran()}).toEqual({code: 0, stderr: '', ran: []})
})

test('the launcher shell imports no SHELLOPTS with a PS4 command and no exported shell function', () => {
  const probe = shellProbe()
  const marker = (name: string) => join(probe.markers, name)
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: probe.caller,
    SHELLOPTS: 'xtrace',
    PS4: `$(: > ${marker('ps4')})+ `,
    BASH_ENV: join(probe.caller, 'bash-env'),
    ENV: join(probe.caller, 'bash-env'),
    'BASH_FUNC_dirname%%': `() { : > ${marker('function-dirname')}; echo /; }`,
    'BASH_FUNC_readlink%%': `() { : > ${marker('function-readlink')}; echo /; }`
  }
  writeFileSync(join(probe.caller, 'bash-env'), `: > ${JSON.stringify(marker('bash-env'))}\n`)

  const help = Bun.spawnSync([probe.linked, '--help'], {cwd: probe.caller, env, stdout: 'pipe', stderr: 'pipe'})

  expect({code: help.exitCode, ran: probe.ran()}).toEqual({code: 0, ran: []})
})

test('a caller CDPATH does not move the vm root when the launcher starts by a relative path', () => {
  const probe = shellProbe()
  const decoy = join(probe.caller, 'decoy')
  for (const dir of ['bin', 'src', 'node_modules/commander', 'node_modules/zod']) mkdirSync(join(decoy, dir), {recursive: true})
  writeFileSync(join(decoy, 'src', 'main.ts'), `require('node:fs').writeFileSync(${JSON.stringify(join(probe.markers, 'decoy-main'))}, 'x')\n`)
  writeFileSync(join(decoy, 'bunfig.toml'), '')

  const help = Bun.spawnSync(['bin/vm', '--help'], {cwd: join(import.meta.dir, '..'), env: {PATH: '/usr/bin:/bin', HOME: probe.caller, CDPATH: decoy}, stdout: 'pipe', stderr: 'pipe'})

  expect({code: help.exitCode, ran: probe.ran()}).toEqual({code: 0, ran: []})
})
