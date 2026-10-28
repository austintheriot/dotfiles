import {describe, expect, test} from 'bun:test'
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {dropRootFor, EXIT} from './config'
import {dropChain} from './host-paths'
import {dropDir, inspectDirectory, pruneDrop} from './host-files'
import {vmErrorFrom} from './test-support/vm-error'

const DAY_MS = 24 * 60 * 60 * 1000
const VM = 'pr-qa-7-mac'

type HomeTree = {home: string; drop: string; outside: string; cleanup: () => void}

function homeTree(): HomeTree {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vm-drop-')))
  const home = join(base, 'home')
  const outside = join(base, 'outside')
  mkdirSync(join(home, 'Library', 'Caches'), {recursive: true})
  mkdirSync(outside)
  return {home, drop: dropRootFor(home), outside, cleanup: () => rmSync(base, {recursive: true, force: true})}
}

describe('dropDir', () => {
  test('creates the drop root and the VM directory with mode 0700 and returns the VM directory', () => {
    const tree = homeTree()
    try {
      expect(String(dropDir(tree.home, VM))).toBe(join(tree.drop, VM))
      expect(lstatSync(tree.drop).mode & 0o777).toBe(0o700)
      expect(lstatSync(join(tree.drop, VM)).mode & 0o777).toBe(0o700)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses with 74 and names the path when any directory from home to the drop root is a symlink', () => {
    for (const level of ['Library', 'Library/Caches', 'Library/Caches/vm', 'Library/Caches/vm/drop', `Library/Caches/vm/drop/${VM}`]) {
      const tree = homeTree()
      try {
        const path = join(tree.home, level)
        rmSync(path, {recursive: true, force: true})
        mkdirSync(join(path, '..'), {recursive: true})
        mkdirSync(join(tree.outside, 'target', VM), {recursive: true})
        symlinkSync(join(tree.outside, 'target'), path)
        const error = vmErrorFrom(() => dropDir(tree.home, VM))
        expect({level, code: error.exitCode}).toEqual({level, code: EXIT.ioErr})
        expect(error.message).toContain(path)
      } finally {
        tree.cleanup()
      }
    }
  })

  test('refuses with 74 when a directory on the chain is a file', () => {
    const tree = homeTree()
    try {
      mkdirSync(join(tree.home, 'Library', 'Caches', 'vm'))
      writeFileSync(tree.drop, 'not a directory')
      const error = vmErrorFrom(() => dropDir(tree.home, VM))
      expect(error.exitCode).toBe(EXIT.ioErr)
      expect(error.message).toContain(tree.drop)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses with 74 when another user owns any directory from home to the VM directory', () => {
    const tree = homeTree()
    try {
      for (const path of dropChain(tree.home, join(tree.drop, VM))) {
        const foreign = (checked: string) => (checked === path ? {...inspectDirectory(checked), uid: 0} : inspectDirectory(checked))
        const error = vmErrorFrom(() => dropDir(tree.home, VM, undefined, foreign))
        expect({path, code: error.exitCode}).toEqual({path, code: EXIT.ioErr})
        expect(error.message).toContain(`refusing ${path}: another user owns it`)
      }
    } finally {
      tree.cleanup()
    }
  })
})

describe('pruneDrop', () => {
  const now = new Date(Date.now() + 30 * DAY_MS)
  const age = (path: string, days: number): void => {
    const time = new Date(now.getTime() - days * DAY_MS)
    utimesSync(path, time, time)
  }

  test('removes entries older than 7 days by the given clock and keeps newer ones', () => {
    const tree = homeTree()
    try {
      dropDir(tree.home, 'pr-qa-1-mac')
      writeFileSync(join(tree.drop, 'pr-qa-1-mac', 'shot.png'), 'old')
      dropDir(tree.home, 'pr-qa-2-mac-video')
      dropDir(tree.home, 'pr-qa-3-mac')
      age(join(tree.drop, 'pr-qa-1-mac'), 8)
      age(join(tree.drop, 'pr-qa-2-mac-video'), 6)
      age(join(tree.drop, 'pr-qa-3-mac'), 30)
      pruneDrop(tree.home, now)
      expect(readdirSync(tree.drop).sort()).toEqual(['pr-qa-2-mac-video'])
    } finally {
      tree.cleanup()
    }
  })

  test('removes an old symlink as a link and keeps its target', () => {
    const tree = homeTree()
    try {
      dropDir(tree.home, VM)
      writeFileSync(join(tree.outside, 'keep.txt'), 'keep')
      symlinkSync(tree.outside, join(tree.drop, 'link'))
      pruneDrop(tree.home, new Date(Date.now() + 8 * DAY_MS))
      expect(existsSync(join(tree.drop, 'link'))).toBe(false)
      expect(lstatSync(join(tree.drop, 'link'), {throwIfNoEntry: false})).toBeUndefined()
      expect(readFileSync(join(tree.outside, 'keep.txt'), 'utf8')).toBe('keep')
    } finally {
      tree.cleanup()
    }
  })

  test('creates an empty drop root when none exists', () => {
    const tree = homeTree()
    try {
      pruneDrop(tree.home, now)
      expect(readdirSync(tree.drop)).toEqual([])
    } finally {
      tree.cleanup()
    }
  })
})
