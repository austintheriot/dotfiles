import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT, PULL_DIR} from './config'
import {confinedPullDir, readInbox, writeNoFollow} from './host-files'
import {fileTargetDecision, inboxDir, pullTargetDecision} from './host-paths'
import {vmErrorFrom} from './test-support/vm-error'

const ROOTS = ['/tmp/pr-review-qa', '/Users/qa/projects']

describe('inboxDir', () => {
  test('names the inbox of one VM under the pull directory', () => {
    expect(inboxDir('pr-qa-7-mac')).toBe(join(PULL_DIR, 'pr-qa-7-mac', 'inbox'))
  })
})

describe('pullTargetDecision', () => {
  test('allows a directory under the pull directory', () => {
    expect(pullTargetDecision({canonicalDir: '/tmp/pr-review-qa/unit-1', isDirectory: true, allowedRoots: ROOTS})).toEqual({ok: true, dir: '/tmp/pr-review-qa/unit-1'})
  })

  test('allows an allowed root itself', () => {
    expect(pullTargetDecision({canonicalDir: '/tmp/pr-review-qa', isDirectory: true, allowedRoots: ROOTS}).ok).toBe(true)
  })

  test('allows a directory under a host root', () => {
    expect(pullTargetDecision({canonicalDir: '/Users/qa/projects/review/shots', isDirectory: true, allowedRoots: ROOTS}).ok).toBe(true)
  })

  test('refuses a directory outside every root and names the roots', () => {
    const decision = pullTargetDecision({canonicalDir: '/Users/qa/Documents', isDirectory: true, allowedRoots: ROOTS})
    expect(decision.ok).toBe(false)
    expect(decision.ok ? '' : decision.reason).toContain('/tmp/pr-review-qa, /Users/qa/projects')
  })

  test('refuses a sibling whose name starts with a root name', () => {
    expect(pullTargetDecision({canonicalDir: '/Users/qa/projects-old', isDirectory: true, allowedRoots: ROOTS}).ok).toBe(false)
  })

  test('refuses a .git or .claude path segment under an allowed root', () => {
    for (const canonicalDir of ['/Users/qa/projects/x/.git/hooks', '/Users/qa/projects/x/.claude/hooks', '/Users/qa/projects/x/.git']) {
      const decision = pullTargetDecision({canonicalDir, isDirectory: true, allowedRoots: ROOTS})
      expect(decision.ok ? 'allowed' : decision.reason).toContain('.git or .claude')
    }
  })

  test('allows a segment that only contains .git in its name', () => {
    expect(pullTargetDecision({canonicalDir: '/Users/qa/projects/x.github', isDirectory: true, allowedRoots: ROOTS}).ok).toBe(true)
  })

  test('refuses a target that is not a directory', () => {
    const decision = pullTargetDecision({canonicalDir: '/tmp/pr-review-qa/shot.png', isDirectory: false, allowedRoots: ROOTS})
    expect(decision.ok ? 'allowed' : decision.reason).toContain('not a directory')
  })

  test('refuses everything when no root is allowed', () => {
    expect(pullTargetDecision({canonicalDir: '/tmp/pr-review-qa', isDirectory: true, allowedRoots: []}).ok).toBe(false)
  })
})

describe('fileTargetDecision', () => {
  test('allows a new file and an existing regular file', () => {
    expect(fileTargetDecision({existing: 'none'})).toEqual({ok: true})
    expect(fileTargetDecision({existing: 'regular'})).toEqual({ok: true})
  })

  test('refuses a symlink and any other kind of file', () => {
    expect(fileTargetDecision({existing: 'symlink'}).ok).toBe(false)
    expect(fileTargetDecision({existing: 'other'}).ok).toBe(false)
  })
})

type Tree = {base: string; pullRoot: string; home: string; outside: string; cleanup: () => void}

function makeTree(): Tree {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vm-host-paths-')))
  const pullRoot = join(base, 'pull')
  const home = join(base, 'home')
  const outside = join(base, 'outside')
  for (const dir of [pullRoot, join(home, '.claude'), join(home, 'projects'), outside]) mkdirSync(dir, {recursive: true})
  return {base, pullRoot, home, outside, cleanup: () => rmSync(base, {recursive: true, force: true})}
}

describe('confinedPullDir', () => {
  test('without --to, creates the pull directory and returns it', () => {
    const tree = makeTree()
    try {
      const root = join(tree.base, 'fresh-pull')
      expect(confinedPullDir(undefined, [], root)).toBe(root)
    } finally {
      tree.cleanup()
    }
  })

  test('accepts a --to directory under a host root, with ~/ expanded', () => {
    const tree = makeTree()
    try {
      expect(confinedPullDir(join(tree.home, 'projects'), ['~/projects'], tree.pullRoot, tree.home)).toBe(join(tree.home, 'projects'))
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a --to symlink that resolves into ~/.claude, even when home is a host root', () => {
    const tree = makeTree()
    try {
      const link = join(tree.pullRoot, 'link')
      symlinkSync(join(tree.home, '.claude'), link)
      for (const hostRoots of [[], ['~/']]) {
        const error = vmErrorFrom(() => confinedPullDir(link, hostRoots, tree.pullRoot, tree.home))
        expect(error.exitCode).toBe(EXIT.usage)
        expect(error.message).toContain(join(tree.home, '.claude'))
      }
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a .. path that climbs out of the pull directory', () => {
    const tree = makeTree()
    try {
      const error = vmErrorFrom(() => confinedPullDir(join(tree.pullRoot, '..', 'outside'), [], tree.pullRoot, tree.home))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain(tree.outside)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a --to directory that does not exist, and creates nothing', () => {
    const tree = makeTree()
    try {
      const missing = join(tree.pullRoot, 'missing')
      const error = vmErrorFrom(() => confinedPullDir(missing, [], tree.pullRoot, tree.home))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain('does not exist')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a --to that is a file', () => {
    const tree = makeTree()
    try {
      const file = join(tree.pullRoot, 'file.txt')
      writeFileSync(file, 'x')
      expect(vmErrorFrom(() => confinedPullDir(file, [], tree.pullRoot, tree.home)).message).toContain('not a directory')
    } finally {
      tree.cleanup()
    }
  })
})

describe('writeNoFollow', () => {
  test('writes a new file through a temp file and leaves no temp file behind', () => {
    const tree = makeTree()
    try {
      const target = join(tree.pullRoot, 'shot.png')
      writeNoFollow(target, temp => writeFileSync(temp, 'bytes'))
      expect(readFileSync(target, 'utf8')).toBe('bytes')
      expect(Bun.spawnSync(['ls', '-A', tree.pullRoot]).stdout.toString().trim()).toBe('shot.png')
    } finally {
      tree.cleanup()
    }
  })

  test('replaces an existing regular file', () => {
    const tree = makeTree()
    try {
      const target = join(tree.pullRoot, 'shot.png')
      writeFileSync(target, 'old')
      writeNoFollow(target, temp => writeFileSync(temp, 'new'))
      expect(readFileSync(target, 'utf8')).toBe('new')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses an existing symlink at the target name and does not follow it', () => {
    const tree = makeTree()
    try {
      const victim = join(tree.outside, 'victim')
      writeFileSync(victim, 'keep')
      const target = join(tree.pullRoot, 'shot.png')
      symlinkSync(victim, target)
      const filled: string[] = []
      const error = vmErrorFrom(() => writeNoFollow(target, temp => void filled.push(temp)))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(filled).toEqual([])
      expect(readFileSync(victim, 'utf8')).toBe('keep')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a directory at the target name', () => {
    const tree = makeTree()
    try {
      const target = join(tree.pullRoot, 'shot.png')
      mkdirSync(target)
      expect(vmErrorFrom(() => writeNoFollow(target, temp => writeFileSync(temp, 'x'))).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('removes the temp file when filling it fails', () => {
    const tree = makeTree()
    try {
      const target = join(tree.pullRoot, 'shot.png')
      expect(() =>
        writeNoFollow(target, temp => {
          writeFileSync(temp, 'partial')
          throw new Error('guest read failed')
        })
      ).toThrow('guest read failed')
      expect(Bun.spawnSync(['ls', '-A', tree.pullRoot]).stdout.toString().trim()).toBe('')
    } finally {
      tree.cleanup()
    }
  })
})

describe('readInbox', () => {
  const VM = 'pr-qa-7-mac'
  const inboxOf = (tree: Tree) => join(tree.pullRoot, VM, 'inbox')

  test('returns the path of a regular file in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      writeFileSync(join(inboxOf(tree), 'shot.png'), 'x')
      expect(readInbox(VM, 'shot.png', tree.pullRoot)).toBe(join(inboxOf(tree), 'shot.png'))
    } finally {
      tree.cleanup()
    }
  })

  test('exits 66 when the file is not in the inbox', () => {
    const tree = makeTree()
    try {
      const error = vmErrorFrom(() => readInbox(VM, 'shot.png', tree.pullRoot))
      expect(error.exitCode).toBe(EXIT.noInput)
      expect(error.message).toContain(inboxOf(tree))
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a symlink in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      writeFileSync(join(tree.outside, 'secret'), 'x')
      symlinkSync(join(tree.outside, 'secret'), join(inboxOf(tree), 'shot.png'))
      expect(vmErrorFrom(() => readInbox(VM, 'shot.png', tree.pullRoot)).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a directory in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(join(inboxOf(tree), 'shot.png'), {recursive: true})
      expect(vmErrorFrom(() => readInbox(VM, 'shot.png', tree.pullRoot)).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses an inbox that is a symlink to another directory', () => {
    const tree = makeTree()
    try {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      writeFileSync(join(tree.outside, 'shot.png'), 'x')
      symlinkSync(tree.outside, inboxOf(tree))
      const error = vmErrorFrom(() => readInbox(VM, 'shot.png', tree.pullRoot))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain(tree.outside)
    } finally {
      tree.cleanup()
    }
  })
})
