import {describe, expect, test} from 'bun:test'
import {existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT, fontsDir} from './config'
import {createInbox, removeFonts, removeInbox, removeVmDirectory} from './host-files'
import {inboxDir} from './host-paths'
import {vmErrorFrom} from './test-support/vm-error'

const VM = 'pr-qa-7-mac'

type Tree = {pullRoot: string; outside: string; base: string}

function withTree(body: (tree: Tree) => void): void {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'vm-host-files-')))
  const outside = join(base, 'outside')
  mkdirSync(outside)
  try {
    body({pullRoot: join(base, 'pull'), outside, base})
  } finally {
    rmSync(base, {recursive: true, force: true})
  }
}

const modeOf = (path: string): number => lstatSync(path).mode & 0o777

describe('createInbox', () => {
  test('creates the inbox as a real directory with mode 0700, and the pull directory above it', () => {
    withTree(tree => {
      const inbox = createInbox(VM, tree.pullRoot)
      expect(inbox).toBe(inboxDir(VM, tree.pullRoot))
      expect(lstatSync(inbox).isDirectory()).toBe(true)
      expect(modeOf(inbox)).toBe(0o700)
    })
  })

  test('keeps an inbox that already exists, with its files, and sets it to mode 0700', () => {
    withTree(tree => {
      mkdirSync(inboxDir(VM, tree.pullRoot), {recursive: true, mode: 0o755})
      writeFileSync(join(inboxDir(VM, tree.pullRoot), 'shot.png'), 'x')
      createInbox(VM, tree.pullRoot)
      expect(modeOf(inboxDir(VM, tree.pullRoot))).toBe(0o700)
      expect(existsSync(join(inboxDir(VM, tree.pullRoot), 'shot.png'))).toBe(true)
    })
  })

  test('refuses a symlink at the inbox path and leaves its target alone', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      symlinkSync(tree.outside, inboxDir(VM, tree.pullRoot))
      const error = vmErrorFrom(() => createInbox(VM, tree.pullRoot))
      expect(error.exitCode).toBe(EXIT.usage)
      expect(error.message).toContain('symlink')
      expect(modeOf(tree.outside)).not.toBe(0o700)
    })
  })

  test('refuses a VM directory that is a symlink', () => {
    withTree(tree => {
      mkdirSync(tree.pullRoot)
      symlinkSync(tree.outside, join(tree.pullRoot, VM))
      expect(vmErrorFrom(() => createInbox(VM, tree.pullRoot)).exitCode).toBe(EXIT.usage)
      expect(existsSync(join(tree.outside, 'inbox'))).toBe(false)
    })
  })

  test('refuses a pull directory that is a symlink', () => {
    withTree(tree => {
      symlinkSync(tree.outside, tree.pullRoot)
      expect(vmErrorFrom(() => createInbox(VM, tree.pullRoot)).exitCode).toBe(EXIT.usage)
      expect(existsSync(join(tree.outside, VM))).toBe(false)
    })
  })
})

describe('removeInbox', () => {
  test('deletes the inbox and every file in it', () => {
    withTree(tree => {
      const inbox = createInbox(VM, tree.pullRoot)
      writeFileSync(join(inbox, 'shot.png'), 'x')
      mkdirSync(join(inbox, 'nested'))
      removeInbox(inbox)
      expect(existsSync(inbox)).toBe(false)
      expect(existsSync(join(tree.pullRoot, VM))).toBe(true)
    })
  })

  test('does nothing when the inbox, its VM directory, or the pull directory does not exist', () => {
    withTree(tree => {
      removeInbox(inboxDir(VM, tree.pullRoot))
      mkdirSync(tree.pullRoot)
      removeInbox(inboxDir(VM, tree.pullRoot))
      mkdirSync(join(tree.pullRoot, VM))
      removeInbox(inboxDir(VM, tree.pullRoot))
      expect(existsSync(inboxDir(VM, tree.pullRoot))).toBe(false)
    })
  })

  test('deletes a symlink at the inbox path, never the directory it names', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      writeFileSync(join(tree.outside, 'keep'), 'x')
      symlinkSync(tree.outside, inboxDir(VM, tree.pullRoot))
      removeInbox(inboxDir(VM, tree.pullRoot))
      expect(existsSync(inboxDir(VM, tree.pullRoot))).toBe(false)
      expect(existsSync(join(tree.outside, 'keep'))).toBe(true)
    })
  })

  test('never follows a symlink inside the inbox', () => {
    withTree(tree => {
      const inbox = createInbox(VM, tree.pullRoot)
      writeFileSync(join(tree.outside, 'keep'), 'x')
      symlinkSync(tree.outside, join(inbox, 'link'))
      removeInbox(inbox)
      expect(existsSync(inbox)).toBe(false)
      expect(existsSync(join(tree.outside, 'keep'))).toBe(true)
    })
  })

  test('refuses, and deletes nothing, when the VM directory is a symlink', () => {
    withTree(tree => {
      mkdirSync(tree.pullRoot)
      mkdirSync(join(tree.outside, 'inbox'))
      symlinkSync(tree.outside, join(tree.pullRoot, VM))
      expect(vmErrorFrom(() => removeInbox(inboxDir(VM, tree.pullRoot))).exitCode).toBe(EXIT.usage)
      expect(existsSync(join(tree.outside, 'inbox'))).toBe(true)
    })
  })

  test('refuses a path that is not an inbox', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM, 'fonts'), {recursive: true})
      expect(vmErrorFrom(() => removeInbox(join(tree.pullRoot, VM, 'fonts'))).exitCode).toBe(EXIT.unavailable)
      expect(existsSync(join(tree.pullRoot, VM, 'fonts'))).toBe(true)
    })
  })
})

describe('removeFonts', () => {
  test('deletes the fonts directory of one VM and leaves the other VM and the pulled files alone', () => {
    withTree(tree => {
      for (const vm of ['pr-qa-1', 'pr-qa-2']) {
        mkdirSync(fontsDir(vm, tree.pullRoot), {recursive: true})
        writeFileSync(join(fontsDir(vm, tree.pullRoot), 'ui.woff2'), 'font')
      }
      writeFileSync(join(tree.pullRoot, 'pr-qa-1-shot.png'), 'png')
      removeFonts(fontsDir('pr-qa-1', tree.pullRoot))
      expect(existsSync(fontsDir('pr-qa-1', tree.pullRoot))).toBe(false)
      expect(existsSync(join(fontsDir('pr-qa-2', tree.pullRoot), 'ui.woff2'))).toBe(true)
      expect(existsSync(join(tree.pullRoot, 'pr-qa-1-shot.png'))).toBe(true)
    })
  })

  test('deletes a symlink at the fonts path and keeps its target', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      writeFileSync(join(tree.outside, 'keep.woff2'), 'font')
      symlinkSync(tree.outside, fontsDir(VM, tree.pullRoot))
      removeFonts(fontsDir(VM, tree.pullRoot))
      expect(existsSync(fontsDir(VM, tree.pullRoot))).toBe(false)
      expect(existsSync(join(tree.outside, 'keep.woff2'))).toBe(true)
    })
  })

  test('refuses with 64 and deletes nothing when the VM directory is a symlink', () => {
    withTree(tree => {
      mkdirSync(tree.pullRoot)
      mkdirSync(join(tree.outside, 'fonts'))
      symlinkSync(tree.outside, join(tree.pullRoot, VM))
      expect(vmErrorFrom(() => removeFonts(fontsDir(VM, tree.pullRoot))).exitCode).toBe(EXIT.usage)
      expect(existsSync(join(tree.outside, 'fonts'))).toBe(true)
    })
  })

  test('refuses with 69 a path that is not the fonts directory of a VM', () => {
    withTree(tree => {
      expect(vmErrorFrom(() => removeFonts(join(tree.pullRoot, VM, 'inbox'))).exitCode).toBe(EXIT.unavailable)
    })
  })

  test('succeeds when the VM has no fonts directory', () => {
    withTree(tree => {
      mkdirSync(tree.pullRoot)
      removeFonts(fontsDir('pr-qa-1', tree.pullRoot))
      expect(readdirSync(tree.pullRoot)).toEqual([])
    })
  })
})

describe('removeVmDirectory', () => {
  test('deletes the empty directory of the VM and keeps the image summary and the videos beside it', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      writeFileSync(join(tree.pullRoot, `${VM}-image.txt`), 'image\n')
      mkdirSync(join(tree.pullRoot, `${VM}-video`))
      removeVmDirectory(join(tree.pullRoot, VM))
      expect(readdirSync(tree.pullRoot).sort()).toEqual([`${VM}-image.txt`, `${VM}-video`])
    })
  })

  test('keeps the directory of the VM, and what is in it, when it is not empty', () => {
    withTree(tree => {
      mkdirSync(join(tree.pullRoot, VM), {recursive: true})
      writeFileSync(join(tree.pullRoot, VM, 'left.txt'), 'x')
      removeVmDirectory(join(tree.pullRoot, VM))
      expect(readdirSync(join(tree.pullRoot, VM))).toEqual(['left.txt'])
    })
  })

  test('keeps a symlink at the path of the VM directory and its target', () => {
    withTree(tree => {
      mkdirSync(tree.pullRoot)
      symlinkSync(tree.outside, join(tree.pullRoot, VM))
      removeVmDirectory(join(tree.pullRoot, VM))
      expect(lstatSync(join(tree.pullRoot, VM)).isSymbolicLink()).toBe(true)
      expect(existsSync(tree.outside)).toBe(true)
    })
  })

  test('does nothing when the pull directory or the VM directory does not exist', () => {
    withTree(tree => {
      removeVmDirectory(join(tree.pullRoot, VM))
      mkdirSync(tree.pullRoot)
      removeVmDirectory(join(tree.pullRoot, VM))
      expect(readdirSync(tree.pullRoot)).toEqual([])
    })
  })

  test('refuses with 64 when the pull directory is a symlink', () => {
    withTree(tree => {
      mkdirSync(join(tree.outside, VM))
      symlinkSync(tree.outside, tree.pullRoot)
      expect(vmErrorFrom(() => removeVmDirectory(join(tree.pullRoot, VM))).exitCode).toBe(EXIT.usage)
      expect(existsSync(join(tree.outside, VM))).toBe(true)
    })
  })
})
