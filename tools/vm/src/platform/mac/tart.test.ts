import {describe, expect, test} from 'bun:test'
import {parseTartList} from './tart'

describe('parseTartList', () => {
  test('keeps only per-PR QA VMs', () => {
    const json = JSON.stringify([
      {Name: 'pr-qa-1165', State: 'stopped'},
      {Name: 'pr-qa-64420', State: 'running'},
      {Name: 'pr-qa-base', State: 'stopped'},
      {Name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', State: 'stopped'}
    ])
    expect(parseTartList(json)).toEqual([
      {name: 'pr-qa-1165', running: false},
      {name: 'pr-qa-64420', running: true}
    ])
  })

  test('refuses output that is not a VM list', () => {
    expect(() => parseTartList('{}')).toThrow('tart list')
    expect(() => parseTartList('[{"Name": 3}]')).toThrow('tart list')
  })
})
