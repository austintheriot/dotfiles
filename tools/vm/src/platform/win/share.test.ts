import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {HOME} from '../../host-home'
import {vmErrorFrom} from '../../test-support/vm-error'
import {XFER_ROOT, fileShareFiles, shareFor} from './share'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

let dir = ''
let root = ''
let outside = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vm-share-'))
  root = join(dir, 'xfer')
  outside = join(dir, 'outside')
  mkdirSync(root)
  mkdirSync(outside)
})

afterEach(() => {
  rmSync(dir, {recursive: true, force: true})
})

describe('shareFor', () => {
  test('shareFor gives the host folder and the guest UNC path for a VM', () => {
    expect(XFER_ROOT).toBe(join(HOME, '.cache', 'vm', 'xfer'))
    expect(shareFor('pr-qa-7-win')).toEqual({hostDir: join(XFER_ROOT, 'pr-qa-7-win'), guestUnc: '\\\\Mac\\vm-xfer\\pr-qa-7-win'})
  })

  test('shareFor refuses a VM name that is not one path component', () => {
    for (const vm of ['', '..', 'a/b', 'a\\b', '.hidden']) expect(vmErrorFrom(() => shareFor(vm)).exitCode).toBe(EXIT.software)
  })
})

describe('fileShareFiles', () => {
  test('share files are written by temp plus rename and never follow a link', () => {
    const files = fileShareFiles(root)
    const runDir = join(root, 'pr-qa-7-win', 'runs', 'vm-1')

    files.write(join(runDir, 'cmd.ps1'), encode('first'))
    const linkedCopy = join(outside, 'hard-link')
    linkSync(join(runDir, 'cmd.ps1'), linkedCopy)
    files.write(join(runDir, 'cmd.ps1'), encode('second'))
    expect(readFileSync(linkedCopy, 'utf8')).toBe('first')
    expect(decode(files.read(join(runDir, 'cmd.ps1')))).toBe('second')

    const target = join(outside, 'target')
    writeFileSync(target, 'untouched')
    symlinkSync(target, join(runDir, 'stdin'))
    expect(vmErrorFrom(() => files.read(join(runDir, 'stdin'))).exitCode).toBe(EXIT.unavailable)
    files.write(join(runDir, 'stdin'), encode('replaced'))
    expect(readFileSync(target, 'utf8')).toBe('untouched')
    expect(lstatSync(join(runDir, 'stdin')).isSymbolicLink()).toBe(false)
    expect(decode(files.read(join(runDir, 'stdin')))).toBe('replaced')

    symlinkSync(outside, join(root, 'pr-qa-8-win'))
    expect(vmErrorFrom(() => files.write(join(root, 'pr-qa-8-win', 'runs', 'cmd.ps1'), encode('escaped'))).exitCode).toBe(EXIT.unavailable)
    expect(readdirSync(outside).sort()).toEqual(['hard-link', 'target'])

    expect(readdirSync(runDir).sort()).toEqual(['cmd.ps1', 'stdin'])
  })

  test('a path outside the root is refused for every operation', () => {
    const files = fileShareFiles(root)
    const escaped = join(root, '..', 'outside', 'file')
    expect(vmErrorFrom(() => files.write(escaped, encode('x'))).exitCode).toBe(EXIT.software)
    expect(vmErrorFrom(() => files.read(escaped)).exitCode).toBe(EXIT.software)
    expect(vmErrorFrom(() => files.modifiedMs(escaped)).exitCode).toBe(EXIT.software)
    expect(vmErrorFrom(() => files.list(outside)).exitCode).toBe(EXIT.software)
    expect(vmErrorFrom(() => files.remove(root)).exitCode).toBe(EXIT.software)
    expect(readdirSync(outside)).toEqual([])
  })

  test('a missing file reads as undefined, and a missing folder lists as empty', () => {
    const files = fileShareFiles(root)
    expect(files.read(join(root, 'none'))).toBeUndefined()
    expect(files.modifiedMs(join(root, 'none'))).toBeUndefined()
    expect(files.list(join(root, 'none'))).toEqual([])
  })

  test('list names a folder entries, modifiedMs reads the modification time, and remove deletes a folder tree', () => {
    const files = fileShareFiles(root)
    const runs = join(root, 'pr-qa-7-win', 'runs')
    files.write(join(runs, 'vm-1', 'exit'), encode('{}'))
    files.write(join(runs, 'vm-2', 'exit'), encode('{}'))
    expect(files.list(runs).sort()).toEqual(['vm-1', 'vm-2'])
    expect(files.modifiedMs(join(runs, 'vm-1', 'exit'))).toBe(lstatSync(join(runs, 'vm-1', 'exit')).mtimeMs)
    files.remove(join(runs, 'vm-1'))
    expect(files.list(runs)).toEqual(['vm-2'])
    files.remove(join(runs, 'vm-1'))
  })

  test('a write failure leaves no temp file', () => {
    const files = fileShareFiles(root)
    const runDir = join(root, 'pr-qa-7-win', 'runs', 'vm-1')
    mkdirSync(join(runDir, 'exit'), {recursive: true})
    writeFileSync(join(runDir, 'exit', 'keep'), 'x')
    const error = vmErrorFrom(() => files.write(join(runDir, 'exit'), encode('{}')))
    expect(error).toBeInstanceOf(VmError)
    expect(readdirSync(runDir)).toEqual(['exit'])
  })

  test('writeFrom fills the temp file through its descriptor and renames it over a planted link', () => {
    const files = fileShareFiles(root)
    const inbox = join(root, 'pr-qa-7-win', 'inbox')
    const target = join(outside, 'target')
    writeFileSync(target, 'untouched')
    mkdirSync(inbox, {recursive: true})
    symlinkSync(target, join(inbox, 'tool.ps1'))

    files.writeFrom(join(inbox, 'tool.ps1'), fd => void writeSync(fd, 'streamed'))

    expect(readFileSync(join(inbox, 'tool.ps1'), 'utf8')).toBe('streamed')
    expect(readFileSync(target, 'utf8')).toBe('untouched')
    expect(readdirSync(inbox)).toEqual(['tool.ps1'])
  })

  test('regularFileSize reads a size, is undefined when missing, and refuses a link or a folder', () => {
    const files = fileShareFiles(root)
    const pull = join(root, 'pr-qa-7-win', 'pull', 'one')
    files.write(join(pull, 'file'), encode('12345'))
    mkdirSync(join(pull, 'folder'))
    symlinkSync(join(outside), join(pull, 'link'))

    expect(files.regularFileSize(join(pull, 'file'))).toBe(5)
    expect(files.regularFileSize(join(pull, 'none'))).toBeUndefined()
    expect(vmErrorFrom(() => files.regularFileSize(join(pull, 'link'))).message).toContain('symbolic link')
    expect(vmErrorFrom(() => files.regularFileSize(join(pull, 'folder'))).message).toContain('not a regular file')
  })

  test('readInto copies a share file into a descriptor and returns the byte count', () => {
    const files = fileShareFiles(root)
    const source = join(root, 'pr-qa-7-win', 'pull', 'one', 'file')
    files.write(source, encode('pulled bytes'))
    const target = join(outside, 'pulled')
    const fd = openSync(target, 'a')
    try {
      expect(files.readInto(source, fd, 12)).toBe(12)
    } finally {
      closeSync(fd)
    }
    expect(readFileSync(target, 'utf8')).toBe('pulled bytes')
  })

  test('readInto stops a share file that holds more than the expected bytes, names the bound, and copies no byte past it', () => {
    const files = fileShareFiles(root)
    const source = join(root, 'pr-qa-7-win', 'pull', 'one', 'file')
    files.write(source, encode('a guest that kept appending'))
    const target = join(outside, 'pulled')
    const fd = openSync(target, 'a')
    try {
      const error = vmErrorFrom(() => files.readInto(source, fd, 5))
      expect(error.exitCode).toBe(EXIT.ioErr)
      expect(error.message).toContain('more than the expected 5 bytes')
    } finally {
      closeSync(fd)
    }
    expect(readFileSync(target).length).toBeLessThanOrEqual(5)
  })

  test('readInto refuses a file under a folder that links out of the share, and writes nothing', () => {
    const files = fileShareFiles(root)
    writeFileSync(join(outside, 'file'), 'host secret')
    mkdirSync(join(root, 'pr-qa-7-win', 'pull'), {recursive: true})
    symlinkSync(outside, join(root, 'pr-qa-7-win', 'pull', 'one'))
    const target = join(dir, 'pulled')
    const fd = openSync(target, 'a')
    try {
      expect(vmErrorFrom(() => files.readInto(join(root, 'pr-qa-7-win', 'pull', 'one', 'file'), fd, 1)).exitCode).toBe(EXIT.unavailable)
    } finally {
      closeSync(fd)
    }
    expect(readFileSync(target, 'utf8')).toBe('')
  })

  test('removeIfContained removes a real folder, and keeps a link or a file under a linked folder', () => {
    const files = fileShareFiles(root)
    const pull = join(root, 'pr-qa-7-win', 'pull')
    files.write(join(pull, 'one', 'file'), encode('x'))
    writeFileSync(join(outside, 'kept'), 'k')
    symlinkSync(outside, join(pull, 'two'))
    mkdirSync(join(root, 'pr-qa-7-win', 'checkout'))
    symlinkSync(outside, join(root, 'pr-qa-7-win', 'checkout', 'linked'))

    expect(files.removeIfContained(join(pull, 'one'))).toEqual({removed: true})
    expect(files.removeIfContained(join(pull, 'two')).removed).toBe(false)
    expect(files.removeIfContained(join(root, 'pr-qa-7-win', 'checkout', 'linked', 'kept')).removed).toBe(false)
    expect(files.removeIfContained(join(pull, 'none'))).toEqual({removed: true})
    expect(readdirSync(pull)).toEqual(['two'])
    expect(readdirSync(outside)).toEqual(['kept'])
  })

  test('readInto refuses a file the open reached through a folder the guest swapped to a link and back, and writes nothing', () => {
    const pullDir = join(root, 'pr-qa-7-win', 'pull', 'one')
    const realKept = join(dir, 'real-kept')
    writeFileSync(join(outside, 'file'), 'host secret')
    const swapAroundOpen = (open: (full: string) => number) => (full: string): number => {
      renameSync(pullDir, realKept)
      symlinkSync(outside, pullDir)
      try {
        return open(full)
      } finally {
        unlinkSync(pullDir)
        renameSync(realKept, pullDir)
      }
    }
    const files = fileShareFiles(root, {openForRead: swapAroundOpen})
    files.write(join(pullDir, 'file'), encode('guest bytes'))
    const target = join(dir, 'pulled')
    const fd = openSync(target, 'a')
    try {
      expect(vmErrorFrom(() => files.readInto(join(pullDir, 'file'), fd, 1)).exitCode).toBe(EXIT.unavailable)
    } finally {
      closeSync(fd)
    }
    expect(readFileSync(target, 'utf8')).toBe('')
  })
})
