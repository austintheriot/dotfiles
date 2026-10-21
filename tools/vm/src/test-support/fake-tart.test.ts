import {describe, expect, test} from 'bun:test'
import {createFakeTart} from './fake-tart'

describe('createFakeTart', () => {
  test('lists each VM with Name, State, and Source local, as tart list does', () => {
    const tart = createFakeTart({'pr-qa-1': 'stopped'})
    const listed = tart.runner(['tart', 'list', '--format', 'json'])
    expect(JSON.parse(listed.stdout)).toEqual([{Name: 'pr-qa-1', State: 'stopped', Source: 'local'}])
  })

  test('stops a listed VM, and refuses an unknown one', () => {
    const tart = createFakeTart({'pr-qa-1': 'running'})
    expect(tart.runner(['tart', 'stop', 'pr-qa-1']).code).toBe(0)
    expect(tart.table.get('pr-qa-1')).toBe('stopped')
    expect(tart.runner(['tart', 'stop', 'pr-qa-9']).code).toBe(1)
  })
})
