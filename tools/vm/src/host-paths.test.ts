import {describe, expect, test} from 'bun:test'
import {linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT, PULL_DIR} from './config'
import {confinedPullDir, requireFileName, withInboxFile, writeNoFollow} from './host-files'
import type {IGuest} from './platform/types'
import {withTruncatingRetry} from './platform/mac/agent-retry'
import type {RunResult} from './proc'
import {COPY_COMPLETE, type CopyComplete} from './vm-types'
import {fileNameDecision, fileTargetDecision, inboxDir, inboxFileDecision, pullTargetDecision, realDirectoryDecision} from './host-paths'
import {vmErrorFrom} from './test-support/vm-error'

const ROOTS = ['/tmp/pr-review-qa', '/Users/qa/projects']

describe('inboxDir', () => {
  test('names the inbox of one VM under the pull directory', () => {
    expect(inboxDir('pr-qa-7-mac')).toBe(join(PULL_DIR, 'pr-qa-7-mac', 'inbox'))
  })
})

describe('pullTargetDecision', () => {
  test('allows a directory under the pull directory', () => {
    const decision = pullTargetDecision({canonicalDir: '/tmp/pr-review-qa/unit-1', isDirectory: true, allowedRoots: ROOTS})
    expect(decision.ok ? String(decision.dir) : decision.reason).toBe('/tmp/pr-review-qa/unit-1')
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

  test('refuses a .GIT or .Claude segment in any letter case, because APFS ignores case', () => {
    for (const canonicalDir of ['/Users/qa/projects/x/.GIT/hooks', '/Users/qa/projects/x/.Claude']) {
      expect(pullTargetDecision({canonicalDir, isDirectory: true, allowedRoots: ROOTS}).ok).toBe(false)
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


describe('fileNameDecision', () => {
  test('allows a plain file name', () => {
    for (const name of ['shot.png', 'x.github']) {
      const decision = fileNameDecision(name)
      expect(decision.ok ? String(decision.name) : decision.reason).toBe(name)
    }
  })

  test('refuses an empty name, a dot name, and a name with a slash, NUL, or line break', () => {
    for (const name of ['', '.', '..', 'a/b', '../x', 'a\0b', 'a\nb', 'a\rb']) expect(fileNameDecision(name).ok).toBe(false)
  })

  test('refuses .git and .claude as the file name in any letter case', () => {
    for (const name of ['.git', '.GIT', '.Git', '.claude', '.CLAUDE']) {
      const decision = fileNameDecision(name)
      expect(decision.ok ? 'allowed' : decision.reason).toContain('.git or .claude')
    }
  })
})

describe('realDirectoryDecision', () => {
  test('allows a real directory that this user owns', () => {
    expect(realDirectoryDecision({path: '/tmp/pr-review-qa', kind: 'directory', ownedBySelf: true})).toEqual({ok: true})
  })

  test('refuses a symlink, another kind of file, a missing path, and a directory another user owns', () => {
    expect(realDirectoryDecision({path: '/p', kind: 'symlink', ownedBySelf: true}).ok).toBe(false)
    expect(realDirectoryDecision({path: '/p', kind: 'other', ownedBySelf: true}).ok).toBe(false)
    expect(realDirectoryDecision({path: '/p', kind: 'none', ownedBySelf: false}).ok).toBe(false)
    expect(realDirectoryDecision({path: '/p', kind: 'directory', ownedBySelf: false}).ok).toBe(false)
  })
})

describe('inboxFileDecision', () => {
  const INBOX = '/tmp/pr-review-qa/pr-qa-7-mac/inbox'
  const good = {kind: 'regular', links: 1, sameFile: true, resolvedDir: INBOX, expectedDir: INBOX} as const

  test('allows a regular file with one link that resolves into the inbox', () => {
    expect(inboxFileDecision(good)).toEqual({ok: true})
  })

  test('refuses a file that is not regular', () => {
    expect(inboxFileDecision({...good, kind: 'other'}).ok).toBe(false)
  })

  test('refuses a hard link, because it can point at a file the sandbox hides', () => {
    const decision = inboxFileDecision({...good, links: 2})
    expect(decision.ok ? 'allowed' : decision.reason).toContain('hard link')
  })

  test('refuses a file that was swapped between the checks', () => {
    expect(inboxFileDecision({...good, sameFile: false}).ok).toBe(false)
  })

  test('refuses a file that resolves outside the inbox', () => {
    const decision = inboxFileDecision({...good, resolvedDir: '/Users/qa/.ssh'})
    expect(decision.ok ? 'allowed' : decision.reason).toContain('/Users/qa/.ssh')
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
      expect(String(confinedPullDir(undefined, [], root))).toBe(root)
    } finally {
      tree.cleanup()
    }
  })

  test('accepts a --to directory under a host root, with ~/ expanded', () => {
    const tree = makeTree()
    try {
      expect(String(confinedPullDir(join(tree.home, 'projects'), ['~/projects'], tree.pullRoot, tree.home))).toBe(join(tree.home, 'projects'))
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

  test('refuses a pull directory that is a symlink, with and without --to', () => {
    const tree = makeTree()
    try {
      const root = join(tree.base, 'linked-pull')
      symlinkSync(tree.outside, root)
      for (const to of [undefined, root]) {
        const error = vmErrorFrom(() => confinedPullDir(to, [], root, tree.home))
        expect(error.exitCode).toBe(EXIT.usage)
        expect(error.message).toContain('symlink')
      }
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

const tempFilesIn = (dir: string) => readdirSync(dir).filter(entry => entry.includes('.vm-'))

const writing = (bytes: string) => (fd: number): CopyComplete => {
  writeSync(fd, bytes)
  return COPY_COMPLETE
}

const AGENT_ERROR: RunResult = {code: 1, stdout: '', stderr: 'Error: GRPC.GRPCConnectionPoolError(wrapped: ...)'}

describe('writeNoFollow', () => {
  test('writes a new file through a temp file, mode 0600, and leaves no temp file behind', () => {
    const tree = makeTree()
    try {
      const target = writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), writing('bytes'))
      expect(target).toBe(join(tree.pullRoot, 'shot.png'))
      expect(readFileSync(target, 'utf8')).toBe('bytes')
      expect(lstatSync(target).mode & 0o777).toBe(0o600)
      expect(readdirSync(tree.pullRoot)).toEqual(['shot.png'])
    } finally {
      tree.cleanup()
    }
  })

  test('restores the working directory, also after a refusal', () => {
    const tree = makeTree()
    const before = process.cwd()
    try {
      const dir = confinedPullDir(undefined, [], tree.pullRoot)
      writeNoFollow(dir, requireFileName('shot.png'), writing('bytes'))
      expect(process.cwd()).toBe(before)
      mkdirSync(join(tree.pullRoot, 'taken'))
      vmErrorFrom(() => writeNoFollow(dir, requireFileName('taken'), writing('x')))
      expect(process.cwd()).toBe(before)
    } finally {
      tree.cleanup()
    }
  })

  test('replaces an existing regular file', () => {
    const tree = makeTree()
    try {
      writeFileSync(join(tree.pullRoot, 'shot.png'), 'old')
      writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), writing('new'))
      expect(readFileSync(join(tree.pullRoot, 'shot.png'), 'utf8')).toBe('new')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses an existing symlink at the target name and does not follow it', () => {
    const tree = makeTree()
    try {
      const victim = join(tree.outside, 'victim')
      writeFileSync(victim, 'keep')
      symlinkSync(victim, join(tree.pullRoot, 'shot.png'))
      const filled: number[] = []
      const error = vmErrorFrom(() =>
        writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), fd => {
          filled.push(fd)
          return COPY_COMPLETE
        })
      )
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
      mkdirSync(join(tree.pullRoot, 'shot.png'))
      expect(vmErrorFrom(() => writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), writing('x'))).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('a temp file swapped for a symlink during the fill never writes through the symlink, and nothing is renamed', () => {
    const tree = makeTree()
    try {
      const victim = join(tree.outside, 'victim')
      writeFileSync(victim, 'keep')
      const error = vmErrorFrom(() =>
        writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), fd => {
          const [temp] = tempFilesIn(tree.pullRoot)
          if (temp === undefined) throw new Error('no temp file to swap')
          unlinkSync(join(tree.pullRoot, temp))
          symlinkSync(victim, join(tree.pullRoot, temp))
          return writing('guest bytes')(fd)
        })
      )
      expect(error.exitCode).toBe(EXIT.usage)
      expect(readFileSync(victim, 'utf8')).toBe('keep')
      expect(lstatSync(join(tree.pullRoot, 'shot.png'), {throwIfNoEntry: false})).toBeUndefined()
    } finally {
      tree.cleanup()
    }
  })

  test('a pull directory swapped for a symlink during the fill is refused before the rename', () => {
    const tree = makeTree()
    try {
      const dir = join(tree.pullRoot, 'unit')
      mkdirSync(dir)
      const canonical = confinedPullDir(dir, [], tree.pullRoot)
      const error = vmErrorFrom(() =>
        writeNoFollow(canonical, requireFileName('shot.png'), fd => {
          renameSync(dir, join(tree.pullRoot, 'moved'))
          symlinkSync(tree.outside, dir)
          return writing('guest bytes')(fd)
        })
      )
      expect(error.exitCode).toBe(EXIT.usage)
      expect(readdirSync(tree.outside)).toEqual([])
    } finally {
      tree.cleanup()
    }
  })

  test('a pull directory swapped for a symlink before the create and back during the fill leaves nothing in the symlink target', () => {
    const tree = makeTree()
    try {
      const dir = join(tree.pullRoot, 'unit')
      const moved = join(tree.pullRoot, 'moved')
      mkdirSync(dir)
      const canonical = confinedPullDir(dir, [], tree.pullRoot)
      renameSync(dir, moved)
      symlinkSync(tree.outside, dir)
      const swapBack = () => {
        if (lstatSync(dir).isSymbolicLink()) {
          unlinkSync(dir)
          renameSync(moved, dir)
        }
      }
      try {
        const error = vmErrorFrom(() =>
          writeNoFollow(canonical, requireFileName('evil.plist'), fd => {
            swapBack()
            return writing('guest bytes')(fd)
          })
        )
        expect(error.exitCode).toBe(EXIT.usage)
      } finally {
        swapBack()
      }
      expect(readdirSync(tree.outside)).toEqual([])
      expect(readdirSync(dir)).toEqual([])
    } finally {
      tree.cleanup()
    }
  })

  test('a transient guest error after a partial write leaves only the retried bytes', () => {
    const tree = makeTree()
    try {
      const target = writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), fd => {
        const attempts = [
          () => {
            writeSync(fd, 'stale partial bytes')
            return AGENT_ERROR
          },
          () => {
            writeSync(fd, 'OK')
            return {code: 0, stdout: '', stderr: ''}
          }
        ]
        let attempt = 0
        const copied = withTruncatingRetry(() => attempts[attempt++]?.() ?? AGENT_ERROR, fd, () => {})
        expect(copied.code).toBe(0)
        return COPY_COMPLETE
      })
      expect(readFileSync(target, 'utf8')).toBe('OK')
    } finally {
      tree.cleanup()
    }
  })

  test('removes the temp file when filling it fails', () => {
    const tree = makeTree()
    try {
      expect(() =>
        writeNoFollow(confinedPullDir(undefined, [], tree.pullRoot), requireFileName('shot.png'), fd => {
          writeSync(fd, 'partial')
          throw new Error('guest read failed')
        })
      ).toThrow('guest read failed')
      expect(readdirSync(tree.pullRoot)).toEqual([])
    } finally {
      tree.cleanup()
    }
  })
})

describe('the copy contracts are synchronous and need proven inputs', () => {
  test('tsc refuses an async fill, an async guest pull, an unchecked directory, and an unchecked inbox name', () => {
    // @ts-expect-error an async fill would let writeNoFollow rename and close before the copy ends
    const asyncFill: Parameters<typeof writeNoFollow>[2] = async () => COPY_COMPLETE
    // @ts-expect-error an async guest pull would let writeNoFollow rename and close before the copy ends
    const asyncPull: IGuest['pull'] = async () => COPY_COMPLETE
    // @ts-expect-error a plain string has not passed confinedPullDir
    const uncheckedDir: Parameters<typeof writeNoFollow>[0] = '/tmp'
    // @ts-expect-error a plain string has not passed fileNameDecision
    const uncheckedName: Parameters<IGuest['push']>[1]['name'] = 'shot.png'
    expect([typeof asyncFill, typeof asyncPull, String(uncheckedDir), String(uncheckedName)]).toEqual(['function', 'function', '/tmp', 'shot.png'])
  })
})

describe('withInboxFile', () => {
  const VM = 'pr-qa-7-mac'
  const inboxOf = (tree: Tree) => join(tree.pullRoot, VM, 'inbox')
  const readThrough = (tree: Tree, name: string) => withInboxFile(VM, name, tree.pullRoot, file => readFileSync(file.fd, 'utf8'))

  test('hands over an open file of a regular file in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      writeFileSync(join(inboxOf(tree), 'shot.png'), 'inbox bytes')
      expect(withInboxFile(VM, 'shot.png', tree.pullRoot, file => ({name: String(file.name), bytes: readFileSync(file.fd, 'utf8')}))).toEqual({name: 'shot.png', bytes: 'inbox bytes'})
    } finally {
      tree.cleanup()
    }
  })

  test('reads the file it checked, even when the name is swapped for a symlink after the checks', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      const name = join(inboxOf(tree), 'shot.png')
      writeFileSync(name, 'inbox bytes')
      writeFileSync(join(tree.outside, 'secret'), 'secret')
      const read = withInboxFile(VM, 'shot.png', tree.pullRoot, file => {
        unlinkSync(name)
        symlinkSync(join(tree.outside, 'secret'), name)
        return readFileSync(file.fd, 'utf8')
      })
      expect(read).toBe('inbox bytes')
    } finally {
      tree.cleanup()
    }
  })

  test('exits 66 when the file is not in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      const error = vmErrorFrom(() => readThrough(tree, 'shot.png'))
      expect(error.exitCode).toBe(EXIT.noInput)
      expect(error.message).toContain(inboxOf(tree))
    } finally {
      tree.cleanup()
    }
  })

  test('exits 66 when the inbox does not exist', () => {
    const tree = makeTree()
    try {
      expect(vmErrorFrom(() => readThrough(tree, 'shot.png')).exitCode).toBe(EXIT.noInput)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a name that is a path before it touches the file system', () => {
    const tree = makeTree()
    try {
      for (const name of ['../shot.png', 'a\nb', '.git']) expect(vmErrorFrom(() => readThrough(tree, name)).exitCode).toBe(EXIT.usage)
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
      expect(vmErrorFrom(() => readThrough(tree, 'shot.png')).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a hard link to a file outside the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      writeFileSync(join(tree.outside, 'secret'), 'x')
      linkSync(join(tree.outside, 'secret'), join(inboxOf(tree), 'shot.png'))
      const error = vmErrorFrom(() => readThrough(tree, 'shot.png'))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain('hard link')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a FIFO without blocking on it', () => {
    const tree = makeTree()
    try {
      mkdirSync(inboxOf(tree), {recursive: true})
      expect(Bun.spawnSync(['mkfifo', join(inboxOf(tree), 'shot.png')]).exitCode).toBe(0)
      expect(vmErrorFrom(() => readThrough(tree, 'shot.png')).exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a directory in the inbox', () => {
    const tree = makeTree()
    try {
      mkdirSync(join(inboxOf(tree), 'shot.png'), {recursive: true})
      expect(vmErrorFrom(() => readThrough(tree, 'shot.png')).exitCode).toBe(EXIT.usage)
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
      const error = vmErrorFrom(() => readThrough(tree, 'shot.png'))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain('symlink')
    } finally {
      tree.cleanup()
    }
  })

  test('refuses a pull directory that is a symlink, even when the inbox under it is real', () => {
    const tree = makeTree()
    try {
      mkdirSync(join(tree.outside, VM, 'inbox'), {recursive: true})
      writeFileSync(join(tree.outside, VM, 'inbox', 'shot.png'), 'x')
      const root = join(tree.base, 'linked-pull')
      symlinkSync(tree.outside, root)
      const error = vmErrorFrom(() => withInboxFile(VM, 'shot.png', root, file => file.name))
      expect(error.exitCode).toBe(EXIT.usage)
    } finally {
      tree.cleanup()
    }
  })
})
