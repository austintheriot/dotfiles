import {describe, expect, test} from 'bun:test'
import {join} from 'node:path'
import {PULL_DIR} from './config'
import {deniedPathDecision, fileNameDecision, fileTargetDecision, hostRootOverlapDecision, inboxDir, inboxFileDecision, pullTargetDecision, pullDenyList, realDirectoryDecision, replaceTargetDecision, singleLinkFileDecision} from './host-paths'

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

  test('allows a name of 238 bytes, so the temp name of 17 more bytes fits the 255-byte limit', () => {
    expect(fileNameDecision('a'.repeat(238)).ok).toBe(true)
  })

  test('refuses a name longer than 238 bytes, counted in UTF-8, and names the limit', () => {
    for (const name of ['a'.repeat(239), 'a'.repeat(255), '\u00e9'.repeat(120)]) {
      const decision = fileNameDecision(name)
      expect(decision.ok ? 'allowed' : decision.reason).toBe(`the file name is ${Buffer.byteLength(name)} bytes, and vm allows at most 238 bytes, so that its temp name fits the 255-byte limit`)
    }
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

const HOME = '/Users/qa'
const VM_ROOT = '/Users/qa/.worktrees/cfg/tools/vm'
const DENIED = pullDenyList({home: HOME, vmRoots: [VM_ROOT]})

describe('pullDenyList', () => {
  test('names the lease directory, the image state file, the vm roots, the install and config directories, and the shell rc files', () => {
    expect(DENIED).toEqual([
      '/Users/qa/.cache/pr-review/vm-leases',
      '/Users/qa/.cache/pr-review/vm-image-state.json',
      '/Users/qa/tools/vm',
      VM_ROOT,
      '/Users/qa/.local/bin',
      '/Users/qa/.bun',
      '/Users/qa/Library/LaunchAgents',
      '/Users/qa/.claude',
      '/Users/qa/.config',
      '/Users/qa/.zshrc',
      '/Users/qa/.zprofile',
      '/Users/qa/.bashrc',
      '/Users/qa/.bash_profile',
      '/Users/qa/.profile'
    ])
  })
})

describe('deniedPathDecision', () => {
  const refused: [string, string][] = [
    ['the lease directory', '/Users/qa/.cache/pr-review/vm-leases'],
    ['a directory inside the lease directory', '/Users/qa/.cache/pr-review/vm-leases/sub'],
    ['the installed vm root', '/Users/qa/tools/vm'],
    ['a directory inside the running vm root', `${VM_ROOT}/src`],
    ['~/.local/bin', '/Users/qa/.local/bin'],
    ['a directory inside ~/.bun', '/Users/qa/.bun/bin'],
    ['~/Library/LaunchAgents', '/Users/qa/Library/LaunchAgents'],
    ['a directory inside ~/.config', '/Users/qa/.config/vm'],
    ['~/.claude in another letter case', '/Users/qa/.CLAUDE/hooks'],
    ['~/Library/LaunchAgents in another letter case', '/users/QA/library/launchagents'],
    ['the image state file', '/Users/qa/.cache/pr-review/vm-image-state.json'],
    ['the image state file in another letter case', '/Users/qa/.cache/PR-review/VM-image-state.json'],
    ['the target file ~/.zshrc', '/Users/qa/.zshrc'],
    ['the target file ~/.bash_profile', '/Users/qa/.bash_profile'],
    ['a path with a trailing slash', '/Users/qa/.bun/'],
    ['a path with a dot segment', '/Users/qa/./.bun'],
    ['a path inside a .git directory', '/Users/qa/projects/app/.git/hooks'],
    ['a .git directory in another letter case', '/Users/qa/projects/app/.Git']
  ]
  for (const [label, path] of refused) {
    test(`refuses ${label}`, () => {
      const decision = deniedPathDecision(path, DENIED)
      expect({label, ok: decision.ok}).toEqual({label, ok: false})
      if (!decision.ok) expect(decision.reason).toStartWith(`refusing ${path}: `)
    })
  }

  const accepted: [string, string][] = [
    ['the pull directory', '/tmp/pr-review-qa'],
    ['a project directory', '/Users/qa/projects/app'],
    ['the home directory', '/Users/qa'],
    ['a sibling whose name starts with a denied name', '/Users/qa/.bunny'],
    ['a file next to an rc file', '/Users/qa/.zshrc.bak'],
    ['a file next to the image state file', '/Users/qa/.cache/pr-review/vm-image-state.json.bak'],
    ['another directory in ~/.cache/pr-review', '/Users/qa/.cache/pr-review/shots'],
    ['a directory named like a .git file', '/Users/qa/projects/app/.github']
  ]
  for (const [label, path] of accepted) {
    test(`accepts ${label}`, () => {
      expect({label, decision: deniedPathDecision(path, DENIED)}).toEqual({label, decision: {ok: true}})
    })
  }

  test('names the denied path in the reason', () => {
    expect(deniedPathDecision('/Users/qa/.bun/bin', DENIED)).toEqual({ok: false, reason: 'refusing /Users/qa/.bun/bin: it is /Users/qa/.bun or inside it, and vm pull never writes there'})
  })
})

describe('hostRootOverlapDecision', () => {
  const refused: [string, string][] = [
    ['a root equal to a denied directory', '/Users/qa/.config'],
    ['a root inside a denied directory', '/Users/qa/.claude/local'],
    ['a root that contains the lease directory', '/Users/qa/.cache/pr-review'],
    ['a root that contains the rc files', '/Users/qa'],
    ['the file system root', '/'],
    ['a root that contains the vm root', '/Users/qa/.worktrees'],
    ['a root equal to the image state file', '/Users/qa/.cache/pr-review/vm-image-state.json'],
    ['a root in another letter case', '/users/qa/.CONFIG/vm'],
    ['a root inside a .git directory', '/Users/qa/projects/app/.git']
  ]
  for (const [label, root] of refused) {
    test(`refuses ${label}`, () => {
      expect({label, ok: hostRootOverlapDecision(root, DENIED).ok}).toEqual({label, ok: false})
    })
  }

  test('names the denied path that a root overlaps', () => {
    expect(hostRootOverlapDecision('/Users/qa/.cache/pr-review', DENIED)).toEqual({ok: false, overlap: '/Users/qa/.cache/pr-review/vm-leases'})
    expect(hostRootOverlapDecision('/Users/qa/app/.git', DENIED)).toEqual({ok: false, overlap: 'a .git directory'})
  })

  for (const root of ['/Users/qa/projects', '/Users/qa/.cache/pr-review/shots', '/tmp/pr-review-qa', '/Users/qa/.bunny']) {
    test(`accepts the root ${root}`, () => {
      expect(hostRootOverlapDecision(root, DENIED)).toEqual({ok: true})
    })
  }
})
