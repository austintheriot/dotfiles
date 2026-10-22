import {describe, expect, test} from 'bun:test'
import {baseMigration} from './base-migration'
import type {HypervisorVm} from './vm-types'

const vm = (name: string): HypervisorVm => ({name, state: 'stopped'})

describe('baseMigration', () => {
  test('renames the old base for an image build when only the old name exists', () => {
    expect(baseMigration([vm('pr-qa-base'), vm('pr-qa-7-mac')], 'build')).toEqual({kind: 'rename', from: 'pr-qa-base', to: 'pr-qa-base-mac'})
  })

  test('refuses vm up with the exact rename command when only the old name exists', () => {
    expect(baseMigration([vm('pr-qa-base')], 'use')).toEqual({kind: 'refuse', command: 'tart rename pr-qa-base pr-qa-base-mac'})
  })

  for (const purpose of ['build', 'use'] as const) {
    test(`does nothing for ${purpose} when both names exist`, () => {
      expect(baseMigration([vm('pr-qa-base'), vm('pr-qa-base-mac')], purpose)).toEqual({kind: 'none'})
    })

    test(`does nothing for ${purpose} when only the new name exists`, () => {
      expect(baseMigration([vm('pr-qa-base-mac')], purpose)).toEqual({kind: 'none'})
    })

    test(`does nothing for ${purpose} when neither name exists`, () => {
      expect(baseMigration([vm('pr-qa-1-mac')], purpose)).toEqual({kind: 'none'})
    })
  }

  test('counts a listed but missing base as absent', () => {
    expect(baseMigration([{name: 'pr-qa-base', state: 'missing'}], 'build')).toEqual({kind: 'none'})
  })
})
