import {describe, expect, test} from 'bun:test'
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {run} from '../../proc'
import {macExecScript} from './guest'

describe('macExecScript', () => {
  test('puts the command line verbatim after a cd that exits when it fails', () => {
    const script = macExecScript('a; b')
    const newline = script.indexOf('\n')
    expect(script.slice(newline + 1)).toBe('a; b')
    const guard = script.slice(0, newline)
    expect(guard).toMatch(/\|\| \{.*exit 66 \}$/)
    expect(guard).not.toContain('&&')
  })

  test('exits 66 and names the missing checkout on stderr, so the code has a visible reason', () => {
    const home = mkdtempSync(join(tmpdir(), 'vm-exec-home-'))
    try {
      const result = run(['/bin/zsh', '-f', '-c', macExecScript('print ran')], {env: {HOME: home}})
      expect({code: result.code, stdout: result.stdout}).toEqual({code: EXIT.noInput, stdout: ''})
      expect(result.stderr).toContain('vm: ~/wt does not exist in this VM, so the command did not run\n')
    } finally {
      rmSync(home, {recursive: true, force: true})
    }
  })

  test('runs the command in the checkout when it exists', () => {
    const home = mkdtempSync(join(tmpdir(), 'vm-exec-home-'))
    try {
      mkdirSync(join(home, 'wt'))
      const result = run(['/bin/zsh', '-f', '-c', macExecScript('print -r -- $PWD:t')], {env: {HOME: home}})
      expect({code: result.code, stdout: result.stdout, stderr: result.stderr}).toEqual({code: 0, stdout: 'wt\n', stderr: ''})
    } finally {
      rmSync(home, {recursive: true, force: true})
    }
  })
})
