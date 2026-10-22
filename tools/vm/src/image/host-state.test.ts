import {describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readHostImageState, recordMarker, updateBaseImageState} from './host-state'

function stateWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'vm-host-state-'))
  return {file: join(dir, 'vm-image-state.json'), cleanup: () => rmSync(dir, {recursive: true, force: true})}
}

const marker = (at: string) => ({at, inputs: {}})

describe('host image state per base', () => {
  test('markers written for two bases are both kept', () => {
    const world = stateWorld()
    try {
      recordMarker('pr-qa-base-mac', 'grant', marker('2026-10-14T10:00:00.000Z'), world.file)
      recordMarker('pr-qa-base-win-1', 'logon', marker('2026-10-14T11:00:00.000Z'), world.file)
      expect(readHostImageState(world.file)).toEqual({
        bases: {
          'pr-qa-base-mac': {steps: {grant: marker('2026-10-14T10:00:00.000Z')}},
          'pr-qa-base-win-1': {steps: {logon: marker('2026-10-14T11:00:00.000Z')}}
        }
      })
    } finally {
      world.cleanup()
    }
  })

  test('a Google state for one base leaves the other base alone', () => {
    const world = stateWorld()
    try {
      recordMarker('pr-qa-base-win-1', 'logon', marker('x'), world.file)
      updateBaseImageState('pr-qa-base-mac', entry => ({...entry, google: {state: 'signed-in', at: 'y'}}), world.file)
      expect(readHostImageState(world.file).bases).toEqual({
        'pr-qa-base-win-1': {steps: {logon: marker('x')}},
        'pr-qa-base-mac': {steps: {}, google: {state: 'signed-in', at: 'y'}}
      })
    } finally {
      world.cleanup()
    }
  })

  test('a file in the old single-base shape keeps its steps under pr-qa-base-mac after a write', () => {
    const world = stateWorld()
    try {
      writeFileSync(world.file, JSON.stringify({steps: {approve: marker('old')}, google: {state: 'signed-out', at: 'z'}}))
      recordMarker('pr-qa-base-mac', 'grant', marker('new'), world.file)
      expect(readHostImageState(world.file)).toEqual({
        bases: {'pr-qa-base-mac': {steps: {approve: marker('old'), grant: marker('new')}, google: {state: 'signed-out', at: 'z'}}}
      })
    } finally {
      world.cleanup()
    }
  })

  test('reads an empty state when the file is missing or broken', () => {
    const world = stateWorld()
    try {
      expect(readHostImageState(world.file)).toEqual({bases: {}})
      writeFileSync(world.file, '{')
      expect(readHostImageState(world.file)).toEqual({bases: {}})
    } finally {
      world.cleanup()
    }
  })
})
