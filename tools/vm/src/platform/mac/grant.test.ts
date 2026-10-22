import {describe, expect, test} from 'bun:test'
import {planImageBuild} from '../../image/plan'
import {MAC_STEPS} from '../../image/steps'
import {grantInputs} from './grant'

const AGENT = '/opt/homebrew/bin/tart-guest-agent'
const NOW = new Date('2026-10-22T10:00:00Z')
const marker = (inputs: Record<string, string>) => ({at: '2026-10-21T10:00:00.000Z', inputs})

describe('grantInputs', () => {
  test('makes grant due on a base granted while the base still granted the microphone', () => {
    const current = grantInputs(AGENT, [])
    const before = Object.fromEntries(Object.entries(current).filter(([key]) => key !== 'mediaAccess'))
    expect(planImageBuild(MAC_STEPS, {provision: marker({}), grant: marker(before)}, {grant: current}, {checkout: false, now: NOW}).run).toContain('grant')
  })

  test('makes grant due on a base whose grant revoked the microphone but kept the camera', () => {
    const current = grantInputs(AGENT, [])
    const before = {...Object.fromEntries(Object.entries(current).filter(([key]) => key !== 'mediaAccess')), microphone: 'per-clone'}
    expect(planImageBuild(MAC_STEPS, {provision: marker({}), grant: marker(before)}, {grant: current}, {checkout: false, now: NOW}).run).toContain('grant')
  })

  test('leaves grant done on a base granted with the same inputs', () => {
    const current = grantInputs(AGENT, [])
    expect(planImageBuild(MAC_STEPS, {provision: marker({}), grant: marker(current)}, {grant: current}, {checkout: false, now: NOW}).run).not.toContain('grant')
  })
})
