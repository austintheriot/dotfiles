import {describe, expect, test} from 'bun:test'
import {parseTartList} from './tart'

describe('parseTartList', () => {
  test('returns every VM, bases and OCI images included', () => {
    const json = JSON.stringify([
      {Name: 'pr-qa-1165', State: 'stopped', Source: 'local'},
      {Name: 'pr-qa-64420', State: 'running', Source: 'local'},
      {Name: 'pr-qa-base', State: 'suspended', Source: 'local'},
      {Name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', State: 'stopped', Source: 'OCI'}
    ])
    expect(parseTartList(json)).toEqual([
      {name: 'pr-qa-1165', state: 'stopped', source: 'local'},
      {name: 'pr-qa-64420', state: 'running', source: 'local'},
      {name: 'pr-qa-base', state: 'suspended', source: 'local'},
      {name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', state: 'stopped', source: 'OCI'}
    ])
  })

  test('maps a state it does not know to transitioning', () => {
    expect(parseTartList(JSON.stringify([{Name: 'pr-qa-1', State: 'restoring'}]))).toEqual([{name: 'pr-qa-1', state: 'transitioning'}])
  })

  test('refuses output that is not a VM list', () => {
    expect(() => parseTartList('{}')).toThrow('tart list')
    expect(() => parseTartList('[{"Name": 3}]')).toThrow('tart list')
  })
})
