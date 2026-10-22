import {describe, expect, test} from 'bun:test'
import {readdirSync, readFileSync} from 'node:fs'
import {join, relative} from 'node:path'
import {homeFromPasswordEntry} from './host-home'

const SRC = import.meta.dir

const productionFiles = (dir: string): string[] =>
  readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'test-support' ? [] : productionFiles(path)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : []
  })

const realHome = (): string => {
  const entry = Bun.spawnSync(['/usr/bin/id', '-P'], {env: {}}).stdout.toString()
  return entry.trim().split(':').at(-2) ?? ''
}

describe('homeFromPasswordEntry', () => {
  test('reads the home field from the right, so a colon in the full name does not move it', () => {
    expect(homeFromPasswordEntry('qa:********:501:20::0:0:QA User:/Users/qa:/bin/zsh\n')).toBe('/Users/qa')
    expect(homeFromPasswordEntry('qa:********:501:20::0:0:QA: the user:/Users/qa:/bin/zsh')).toBe('/Users/qa')
  })

  test('rejects an entry with too few fields or a relative home', () => {
    expect(homeFromPasswordEntry('')).toBeUndefined()
    expect(homeFromPasswordEntry('qa:x:501')).toBeUndefined()
    expect(homeFromPasswordEntry('qa:********:501:20::0:0:QA:home/qa:/bin/zsh')).toBeUndefined()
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
