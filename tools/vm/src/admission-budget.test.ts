import {describe, expect, test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {ADMISSION_LISTS, ADMISSION_WAIT_MS, HOLDER_BUDGET_MS, HOLDER_WORST_CASE_MS, RECLAIM_LIMIT, VM_LOCK_POLL_MS, VM_LOCK_TIMEOUT_MS} from './admission-budget'
import {AGENT_PROBE_TIMEOUT_MS, LAUNCH_POLL_MS, LAUNCH_TIMEOUT_MS, PRLCTL_TIMEOUT_MS, TART_CLONE_TIMEOUT_MS, TART_DELETE_TIMEOUT_MS, TART_LIST_TIMEOUT_MS, TART_STOP_TIMEOUT_MS} from './platform/time-bounds'

const README = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8')

const numbersAfter = (pattern: RegExp): number[] => [...README.matchAll(pattern)].map(match => Number(match[1]))

describe('the admission budget', () => {
  test('counts each step a vm up can take under the admission lock, at its bound', () => {
    expect(HOLDER_BUDGET_MS).toEqual({
      vmLockWaits: 2 * (VM_LOCK_TIMEOUT_MS + VM_LOCK_POLL_MS),
      lists: 6 * TART_LIST_TIMEOUT_MS,
      censusParallelsList: PRLCTL_TIMEOUT_MS,
      reclaims: RECLAIM_LIMIT * (TART_LIST_TIMEOUT_MS + TART_STOP_TIMEOUT_MS + TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS),
      replaceOldClone: TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS,
      clone: TART_CLONE_TIMEOUT_MS,
      launch: LAUNCH_TIMEOUT_MS + LAUNCH_POLL_MS + TART_LIST_TIMEOUT_MS,
      abandon: TART_STOP_TIMEOUT_MS + TART_DELETE_TIMEOUT_MS + TART_LIST_TIMEOUT_MS
    })
    expect(ADMISSION_LISTS).toBe(6)
    expect(HOLDER_WORST_CASE_MS).toBe(1_171_000)
    expect(ADMISSION_WAIT_MS).toBe(HOLDER_WORST_CASE_MS + 60_000)
  })
})

describe('the README', () => {
  test('states the admission wait limit that the budget derives, everywhere it names it', () => {
    const stated = [...numbersAfter(/plus 60 s: (\d+) s\b/g), ...numbersAfter(/waited (\d+) s for the admission lock/g)]
    expect(stated).toHaveLength(2)
    expect(stated.every(seconds => seconds * 1000 === ADMISSION_WAIT_MS)).toBe(true)
  })

  test('states the bound of one agent probe, which runs after the admission lock and so is outside the budget', () => {
    expect(numbersAfter(/each probe of the agent has a (\d+) s bound/g)).toEqual([AGENT_PROBE_TIMEOUT_MS / 1000])
  })

  test('states the reclaim limit that one vm up keeps', () => {
    expect(numbersAfter(/tries at most (\d+) reclaims/g)).toEqual([RECLAIM_LIMIT])
  })
})
