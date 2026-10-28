import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {EXIT} from '../../config'
import {vmErrorFrom} from '../../test-support/vm-error'
import {pvsElement, withCloneIdentity} from './pvs'

const fixture = readFileSync(join(import.meta.dir, 'fixtures', 'config-suspended.pvs'), 'utf8')

describe('withCloneIdentity', () => {
  test('withCloneIdentity sets the name, the source, and the headless view on the fixture and changes nothing else', () => {
    const expected = fixture
      .replace('<VmName>pr-qa-spike-win</VmName>', '<VmName>pr-qa-7-win</VmName>')
      .replace('<VmDescription></VmDescription>', '<VmDescription>vm-source=pr-qa-base-win-1</VmDescription>')
      .replace('<WindowMode>0</WindowMode>', '<WindowMode>5</WindowMode>')
    expect(expected).not.toBe(fixture)
    expect(withCloneIdentity(fixture, 'pr-qa-7-win', 'pr-qa-base-win-1')).toBe(expected)
  })

  test('replaces a description the base already has', () => {
    const described = withCloneIdentity(fixture, 'pr-qa-base-win-1', 'an older base')
    const clone = withCloneIdentity(described, 'pr-qa-7-win', 'pr-qa-base-win-1')
    expect(pvsElement(clone, 'VmDescription')).toBe('vm-source=pr-qa-base-win-1')
    expect(pvsElement(clone, 'VmName')).toBe('pr-qa-7-win')
  })

  test('escapes XML markup in the values', () => {
    const clone = withCloneIdentity(fixture, 'a<b', 'c&d')
    expect(clone).toContain('<VmName>a&lt;b</VmName>')
    expect(clone).toContain('<VmDescription>vm-source=c&amp;d</VmDescription>')
    expect(pvsElement(clone, 'VmName')).toBe('a<b')
  })

  test('fails with EXIT.dataErr when the config has no VM name', () => {
    const broken = fixture.replace('<VmName>pr-qa-spike-win</VmName>', '')
    expect(vmErrorFrom(() => withCloneIdentity(broken, 'pr-qa-7-win', 'pr-qa-base-win-1')).exitCode).toBe(EXIT.dataErr)
  })

  test('fails with EXIT.dataErr when the config has two descriptions', () => {
    const doubled = fixture.replace('<VmDescription></VmDescription>', '<VmDescription></VmDescription><VmDescription></VmDescription>')
    expect(vmErrorFrom(() => withCloneIdentity(doubled, 'pr-qa-7-win', 'pr-qa-base-win-1')).exitCode).toBe(EXIT.dataErr)
  })
})

describe('pvsElement', () => {
  test('reads the identity fields of the fixture', () => {
    expect(pvsElement(fixture, 'VmName')).toBe('pr-qa-spike-win')
    expect(pvsElement(fixture, 'VmDescription')).toBe('')
    expect(pvsElement(fixture, 'SourceVmUuid')).toBe('{00000000-0000-4000-8000-000000000002}')
    expect(pvsElement(fixture, 'MAC')).toBe('001C42000001')
  })
})
