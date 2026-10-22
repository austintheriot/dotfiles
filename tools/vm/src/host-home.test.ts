import {describe, expect, test} from 'bun:test'
import {readdirSync, readFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {passwordEntry} from './host-home'

const SRC = import.meta.dir

const productionFiles = (dir: string): string[] =>
  readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'test-support' ? [] : productionFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })

const realEntry = (): string[] => Bun.spawnSync(['/usr/bin/id', '-P'], {env: {}}).stdout.toString().trim().split(':')
const realHome = (): string => realEntry().at(-2) ?? ''
const realUserName = (): string => realEntry()[0] ?? ''

describe('passwordEntry', () => {
  test('reads the user name from the left and the home from the right, so a colon in the full name moves neither', () => {
    expect(passwordEntry('qa:********:501:20::0:0:QA User:/Users/qa:/bin/zsh\n')).toEqual({userName: 'qa', home: '/Users/qa'})
    expect(passwordEntry('qa:********:501:20::0:0:QA: the user:/Users/qa:/bin/zsh')).toEqual({userName: 'qa', home: '/Users/qa'})
  })

  test('rejects an entry with too few fields, a relative home, or an empty user name', () => {
    expect(passwordEntry('')).toBeUndefined()
    expect(passwordEntry('qa:x:501')).toBeUndefined()
    expect(passwordEntry('qa:********:501:20::0:0:QA:home/qa:/bin/zsh')).toBeUndefined()
    expect(passwordEntry(':********:501:20::0:0:QA:/Users/qa:/bin/zsh')).toBeUndefined()
  })
})

const importedInChild = (module: string, expression: string, env: Record<string, string>) => {
  const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `import * as imported from ${JSON.stringify(join(SRC, module))}; process.stdout.write(String(${expression}))`], {
    env: {...process.env, ...env},
    stdout: 'pipe',
    stderr: 'pipe'
  })
  return {stdout: new TextDecoder().decode(result.stdout), stderr: new TextDecoder().decode(result.stderr)}
}

describe('the user name', () => {
  test('comes from the password database, not from the $USER the caller sets', () => {
    expect(realUserName()).not.toBe('mallory')
    expect(importedInChild('host-home.ts', 'imported.USER_NAME', {USER: 'mallory', LOGNAME: 'mallory'})).toEqual({stdout: realUserName(), stderr: ''})
  })

  test('names the Keychain account of the session key, also when the caller sets $USER', () => {
    expect(importedInChild('image/session-store.ts', 'imported.sessionKeyItem().account', {USER: 'mallory', LOGNAME: 'mallory'})).toEqual({stdout: realUserName(), stderr: ''})
  })

  test('no production file calls userInfo(), which reads $USER and $HOME', () => {
    const callers = productionFiles(SRC).filter(path => /\buserInfo\s*\(/.test(readFileSync(path, 'utf8')))
    expect(callers.map(path => relative(SRC, path))).toEqual([])
  })
})

describe('the home directory', () => {
  test('comes from the password database, not from the $HOME the caller sets', () => {
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '-e', `import {HOME} from ${JSON.stringify(join(SRC, 'host-home.ts'))}; process.stdout.write(HOME)`], {
      env: {...process.env, HOME: '/tmp/vm-not-home'},
      stdout: 'pipe',
      stderr: 'pipe'
    })
    expect(new TextDecoder().decode(result.stderr)).toBe('')
    expect(new TextDecoder().decode(result.stdout)).toBe(realHome())
  })

  test('no production file calls homedir(), which reads $HOME', () => {
    const callers = productionFiles(SRC).filter(path => /\bhomedir\s*\(/.test(readFileSync(path, 'utf8')))
    expect(callers.map(path => relative(SRC, path))).toEqual([])
  })
})
