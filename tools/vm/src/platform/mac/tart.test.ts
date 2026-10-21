import {describe, expect, test} from 'bun:test'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {readTartList} from './tart'

const listed = (stdout: string) => ({code: 0, stdout, stderr: ''})

function refusal(run: () => unknown): VmError {
  try {
    run()
  } catch (error) {
    if (error instanceof VmError) return error
    throw new Error(`expected a VmError, got ${String(error)}`)
  }
  throw new Error('expected readTartList to throw')
}

describe('readTartList', () => {
  test('returns every VM, bases and OCI images included', () => {
    const json = JSON.stringify([
      {Name: 'pr-qa-1165', State: 'stopped', Source: 'local'},
      {Name: 'pr-qa-64420', State: 'running', Source: 'local'},
      {Name: 'pr-qa-base', State: 'suspended', Source: 'local'},
      {Name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', State: 'stopped', Source: 'OCI'}
    ])
    expect(readTartList(listed(json))).toEqual([
      {name: 'pr-qa-1165', state: 'stopped'},
      {name: 'pr-qa-64420', state: 'running'},
      {name: 'pr-qa-base', state: 'suspended'},
      {name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', state: 'stopped'}
    ])
  })

  test('maps a state it does not know to transitioning', () => {
    expect(readTartList(listed(JSON.stringify([{Name: 'pr-qa-1', State: 'restoring'}])))).toEqual([{name: 'pr-qa-1', state: 'transitioning'}])
  })

  test('maps an inherited object key to transitioning, not to a prototype value', () => {
    expect(readTartList(listed(JSON.stringify([{Name: 'pr-qa-1', State: 'constructor'}])))).toEqual([{name: 'pr-qa-1', state: 'transitioning'}])
  })

  test('refuses a failed tart list with exit 69 and its stderr', () => {
    const error = refusal(() => readTartList({code: 1, stdout: '', stderr: 'tart: daemon unreachable\n'}))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toBe('tart list failed: tart: daemon unreachable')
  })

  test('names the exit code when a failed tart list prints no stderr', () => {
    expect(refusal(() => readTartList({code: 2, stdout: '', stderr: ''})).message).toBe('tart list failed: exit 2')
  })

  test('refuses output that is not JSON with exit 69', () => {
    const error = refusal(() => readTartList(listed('not json')))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('tart list returned an unexpected shape')
  })

  test('refuses JSON that is not a VM list with exit 69', () => {
    for (const json of ['{}', '[{"Name": 3}]', '[{"Name": "pr-qa-1"}]']) expect(refusal(() => readTartList(listed(json))).exitCode).toBe(EXIT.unavailable)
  })
})
