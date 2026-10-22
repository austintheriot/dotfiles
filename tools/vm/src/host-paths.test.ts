import {describe, expect, test} from 'bun:test'
import {join} from 'node:path'
import {PULL_DIR} from './config'
import {fileNameDecision, fileTargetDecision, inboxDir, inboxFileDecision, pullTargetDecision, realDirectoryDecision, replaceTargetDecision, singleLinkFileDecision} from './host-paths'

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

  test('refuses a hard link, because its other name can sit outside the directory', () => {
    const decision = fileTargetDecision({existing: 'hardlink'})
    expect(decision.ok ? 'allowed' : decision.reason).toContain('hard link')
  })
})

describe('replaceTargetDecision', () => {
  test('replaces every name that a rename replaces without writing its file', () => {
    for (const existing of ['none', 'regular', 'hardlink', 'symlink'] as const) expect(replaceTargetDecision({existing})).toEqual({ok: true})
  })

  test('refuses a directory, a FIFO, or any other kind of file', () => {
    expect(replaceTargetDecision({existing: 'other'}).ok).toBe(false)
  })
})

describe('singleLinkFileDecision', () => {
  test('allows a regular file with one link', () => {
    expect(singleLinkFileDecision({kind: 'regular', links: 1})).toEqual({ok: true})
  })

  test('refuses a FIFO, a directory, or any other file that is not regular', () => {
    expect(singleLinkFileDecision({kind: 'other', links: 1}).ok).toBe(false)
  })

  test('refuses a hard link', () => {
    const decision = singleLinkFileDecision({kind: 'regular', links: 2})
    expect(decision.ok ? 'allowed' : decision.reason).toContain('hard link')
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
