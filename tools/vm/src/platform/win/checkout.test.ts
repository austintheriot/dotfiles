import {afterEach, beforeEach, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {trackedFiles} from './checkout'

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-win-checkout-'))
})

afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

const gitEnv = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}

function gitRepo(): {dir: string; write: (path: string, content: string) => void; git: (...args: string[]) => void} {
  const dir = mkdtempSync(join(root, 'repo-'))
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', '-C', dir, ...args], {env: gitEnv})
    if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`)
  }
  const write = (path: string, content: string) => {
    mkdirSync(join(dir, path, '..'), {recursive: true})
    writeFileSync(join(dir, path), content)
  }
  git('init', '-q')
  return {dir, write, git}
}

test('trackedFiles lists tracked files only, with paths that hold spaces and newlines', () => {
  const repo = gitRepo()
  repo.write('src/a b.ts', 'a\n')
  repo.write('odd\nname.txt', 'b\n')
  repo.write('untracked.txt', 'c\n')
  repo.git('add', '--', 'src/a b.ts', 'odd\nname.txt')

  expect(trackedFiles(repo.dir, [])).toEqual([
    {path: 'odd\nname.txt', symlink: false},
    {path: 'src/a b.ts', symlink: false}
  ])
})

test('trackedFiles flags a symlink that git tracks as one', () => {
  const repo = gitRepo()
  repo.write('target.txt', 't\n')
  symlinkSync('target.txt', join(repo.dir, 'link.txt'))
  repo.git('add', '--', 'target.txt', 'link.txt')

  expect(trackedFiles(repo.dir, [])).toEqual([
    {path: 'link.txt', symlink: true},
    {path: 'target.txt', symlink: false}
  ])
})

test('trackedFiles flags a tracked file that is a symlink on disk now', () => {
  const repo = gitRepo()
  repo.write('config.json', '{}\n')
  repo.git('add', '--', 'config.json')
  rmSync(join(repo.dir, 'config.json'))
  writeFileSync(join(root, 'elsewhere.json'), '{"secret": true}\n')
  symlinkSync(join(root, 'elsewhere.json'), join(repo.dir, 'config.json'))

  expect(trackedFiles(repo.dir, [])).toEqual([{path: 'config.json', symlink: true}])
})

test('trackedFiles keeps to the pathspecs it is given', () => {
  const repo = gitRepo()
  repo.write('app/main.ts', 'm\n')
  repo.write('docs/guide.md', 'g\n')
  repo.git('add', '--', 'app/main.ts', 'docs/guide.md')

  expect(trackedFiles(repo.dir, ['app']).map(file => file.path)).toEqual(['app/main.ts'])
})

test('trackedFiles in a folder that is not a git checkout exits unavailable and names the folder', () => {
  const dir = mkdtempSync(join(root, 'plain-'))

  const error = vmErrorFrom(() => trackedFiles(dir, []))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toContain(dir)
})
