import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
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
})
