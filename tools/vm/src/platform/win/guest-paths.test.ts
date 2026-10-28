import {describe, expect, test} from 'bun:test'
import {GUEST_USER_NAME_ALLOWANCE, checkoutProblems, parseGuestPath, windowsPath} from './guest-paths'

const accepted = (text: string) => {
  const parsed = parseGuestPath(text)
  if (!parsed.ok) throw new Error(`expected ${text} to parse: ${parsed.reason}`)
  return parsed
}

const rejection = (text: string): string => {
  const parsed = parseGuestPath(text)
  if (parsed.ok) throw new Error(`expected ${text} to be refused`)
  return parsed.reason
}

describe('parseGuestPath', () => {
  test('a relative path with either separator is under the user profile', () => {
    expect(accepted('logs\\app.log')).toEqual({ok: true, root: '', segments: ['logs', 'app.log'], name: 'app.log'})
    expect(accepted('logs/app.log')).toEqual({ok: true, root: '', segments: ['logs', 'app.log'], name: 'app.log'})
  })

  test('a leading ~ names the user profile, as on mac', () => {
    expect(accepted('~/xfer')).toEqual({ok: true, root: '', segments: ['xfer'], name: 'xfer'})
  })

  test('a drive path keeps its drive as the root', () => {
    expect(accepted('c:/Users/Public/shot.png')).toEqual({ok: true, root: 'C:\\', segments: ['Users', 'Public', 'shot.png'], name: 'shot.png'})
    expect(windowsPath(accepted('C:\\Temp\\out.txt'))).toBe('C:\\Temp\\out.txt')
  })

  test('a UNC path keeps its server and share as the root', () => {
    const parsed = accepted('\\\\Mac\\vm-xfer\\pr-qa-1-win\\file.bin')
    expect(parsed).toEqual({ok: true, root: '\\\\Mac\\vm-xfer\\', segments: ['pr-qa-1-win', 'file.bin'], name: 'file.bin'})
    expect(windowsPath(parsed)).toBe('\\\\Mac\\vm-xfer\\pr-qa-1-win\\file.bin')
  })

  test('refuses empty text and empty segments', () => {
    expect(rejection('')).toContain('empty')
    expect(rejection('logs\\\\app.log')).toContain('empty')
    expect(rejection('C:\\Temp\\')).toContain('empty')
  })

  test('refuses . and .. segments', () => {
    expect(rejection('..\\secrets.txt')).toContain('..')
    expect(rejection('C:\\Temp\\.\\x')).toContain("'.'")
  })

  test('refuses reserved device names in any segment, with or without an extension, in any case', () => {
    expect(rejection('CON')).toContain('reserved')
    expect(rejection('logs\\nul.txt')).toContain('reserved')
    expect(rejection('C:\\com1\\x.txt')).toContain('reserved')
    expect(rejection('Aux .log')).toContain('reserved')
  })

  test('refuses a drive-relative path, a rooted path with no drive, a bare root, and a device path', () => {
    expect(rejection('C:Temp\\x')).toContain('drive')
    expect(rejection('\\Temp\\x')).toContain('drive')
    expect(rejection('C:\\')).toContain('names no file')
    expect(rejection('\\\\?\\C:\\x')).toContain('?')
    expect(rejection('\\\\server')).toContain('share')
  })

  test('refuses characters Windows forbids in a name, including a stream separator', () => {
    expect(rejection('notes.txt:hidden')).toContain(':')
    expect(rejection('a|b')).toContain('|')
    expect(rejection('a\u0001b')).toContain('control')
  })

  test('refuses a segment that ends in a dot or a space, which Windows would drop', () => {
    expect(rejection('logs.\\x')).toContain('ends')
  })
})

describe('checkoutProblems', () => {
  const none = new Set<string>()
  const prefixLength = 'C:\\Users\\'.length + GUEST_USER_NAME_ALLOWANCE + '\\wt\\'.length

  test('names aux.txt as a reserved name, also inside a folder', () => {
    expect(checkoutProblems(['src/main.ts', 'docs/aux.txt', 'con/readme.md'], none)).toEqual([
      {path: 'docs/aux.txt', reason: 'reserved-name'},
      {path: 'con/readme.md', reason: 'reserved-name'}
    ])
  })

  test('names both paths of a case-only pair, and a pair that differs only in a folder', () => {
    expect(checkoutProblems(['README.md', 'readme.md', 'ok.txt'], none)).toEqual([
      {path: 'README.md', reason: 'case-collision'},
      {path: 'readme.md', reason: 'case-collision'}
    ])
    expect(checkoutProblems(['Docs/a.md', 'docs/b.md'], none)).toEqual([
      {path: 'Docs/a.md', reason: 'case-collision'},
      {path: 'docs/b.md', reason: 'case-collision'}
    ])
  })

  test('folds the NFC form before it compares case', () => {
    expect(checkoutProblems(['caf\u00e9.txt', 'CAFE\u0301.txt'], none).map(problem => problem.path)).toEqual(['caf\u00e9.txt', 'CAFE\u0301.txt'])
  })

  test('names a 261-character path as too long, passes a 259-character total, and fails a 260-character total', () => {
    const long = 'a'.repeat(261)
    const fits = 'b'.repeat(259 - prefixLength)
    const over = 'c'.repeat(260 - prefixLength)
    expect(checkoutProblems([long, fits, over], none)).toEqual([
      {path: long, reason: 'too-long'},
      {path: over, reason: 'too-long'}
    ])
  })

  test('names a segment with a character Windows forbids, a backslash, a control character, or a trailing dot or space', () => {
    const paths = ['src/a<b.ts', 'src/win\\path.ts', 'bell\u0007.txt', 'logs./out.txt', 'notes /x.txt', 'clean/file.txt']
    expect(checkoutProblems(paths, none)).toEqual([
      {path: 'src/a<b.ts', reason: 'invalid-name'},
      {path: 'src/win\\path.ts', reason: 'invalid-name'},
      {path: 'bell\u0007.txt', reason: 'invalid-name'},
      {path: 'logs./out.txt', reason: 'invalid-name'},
      {path: 'notes /x.txt', reason: 'invalid-name'}
    ])
  })

  test('names a symlink', () => {
    expect(checkoutProblems(['bin/tool', 'bin/link'], new Set(['bin/link']))).toEqual([{path: 'bin/link', reason: 'symlink'}])
  })

  test('names every reason a path has', () => {
    expect(checkoutProblems(['nul', 'NUL'], new Set(['NUL']))).toEqual([
      {path: 'nul', reason: 'reserved-name'},
      {path: 'nul', reason: 'case-collision'},
      {path: 'NUL', reason: 'symlink'},
      {path: 'NUL', reason: 'reserved-name'},
      {path: 'NUL', reason: 'case-collision'}
    ])
  })

  test('a clean list has no problems', () => {
    expect(checkoutProblems(['package.json', 'src/index.ts', 'src/console.ts'], none)).toEqual([])
  })
})
