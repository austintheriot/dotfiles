import {describe, expect, test} from 'bun:test'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {z} from 'zod'
import {readHostImageState, recordMarker, updateBaseImageState} from './host-state'

function stateWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'vm-host-state-'))
  return {file: join(dir, 'vm-image-state.json'), cleanup: () => rmSync(dir, {recursive: true, force: true})}
}

const marker = (at: string) => ({at, inputs: {}})

// A copy of the schema the installed v1 vm parses the state file with (/Users/austin/tools/vm/src/image/base-image.ts).
const V1_STEPS = ['provision', 'grant', 'approve', 'warm', 'signin']
const V1Marker = z.object({at: z.string(), inputs: z.record(z.string())})
const V1HostImageState = z.object({
  steps: z.record(V1Marker).transform(steps => Object.fromEntries(Object.entries(steps).filter(([step]) => V1_STEPS.includes(step)))),
  google: z.object({state: z.enum(['signed-in', 'signed-out', 'unknown']), at: z.string()}).optional()
})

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

  test('the written file parses under the installed v1 schema with the same mac markers and Google state', () => {
    const world = stateWorld()
    try {
      recordMarker('pr-qa-base-mac', 'approve', marker('a'), world.file)
      recordMarker('pr-qa-base-win-1', 'logon', marker('w'), world.file)
      updateBaseImageState('pr-qa-base-mac', entry => ({...entry, google: {state: 'signed-in', at: 'g'}}), world.file)
      const v1 = V1HostImageState.safeParse(JSON.parse(readFileSync(world.file, 'utf8')))
      expect(v1.success ? v1.data : v1.error.message).toEqual({steps: {approve: marker('a')}, google: {state: 'signed-in', at: 'g'}})
    } finally {
      world.cleanup()
    }
  })

  test('an audio marker, which v1 does not know, keeps the file readable by v1 and reads back under pr-qa-base-mac', () => {
    const world = stateWorld()
    try {
      recordMarker('pr-qa-base-mac', 'grant', marker('g'), world.file)
      recordMarker('pr-qa-base-mac', 'audio', marker('a'), world.file)
      const v1 = V1HostImageState.safeParse(JSON.parse(readFileSync(world.file, 'utf8')))
      expect(v1.success ? v1.data : v1.error.message).toEqual({steps: {grant: marker('g')}})
      expect(readHostImageState(world.file).bases).toEqual({'pr-qa-base-mac': {steps: {grant: marker('g'), audio: marker('a')}}})
    } finally {
      world.cleanup()
    }
  })

  test('a v1 write after a new write reads back under pr-qa-base-mac', () => {
    const world = stateWorld()
    try {
      recordMarker('pr-qa-base-mac', 'approve', marker('a'), world.file)
      const v1 = V1HostImageState.parse(JSON.parse(readFileSync(world.file, 'utf8')))
      writeFileSync(world.file, JSON.stringify({...v1, steps: {...v1.steps, grant: marker('v1')}}))
      expect(readHostImageState(world.file).bases).toEqual({'pr-qa-base-mac': {steps: {approve: marker('a'), grant: marker('v1')}}})
    } finally {
      world.cleanup()
    }
  })

  test('the reader prefers the keyed bases over the top-level mirror', () => {
    const world = stateWorld()
    try {
      writeFileSync(world.file, JSON.stringify({bases: {'pr-qa-base-mac': {steps: {grant: marker('keyed')}}}, steps: {grant: marker('mirror')}}))
      expect(readHostImageState(world.file).bases).toEqual({'pr-qa-base-mac': {steps: {grant: marker('keyed')}}})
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
