import {describe, expect, test} from 'bun:test'
import {parseArgs} from './args'
import type {VmCommand} from './commands'
import {EXIT} from './config'
import {buildRegistry} from './platform/registry'
import {execIoFor, hostPlatforms, platformForCommand} from './platforms'

const HOST = {dropRoot: '/Users/qa/Library/Caches/vm/drop'}

async function commandOf(argv: string[]): Promise<VmCommand> {
  const parsed = await parseArgs(argv, {}, HOST)
  if (parsed.kind !== 'run') throw new Error(`expected a command from ${argv.join(' ')}, got ${parsed.stderr}`)
  const {command} = parsed
  if (command.kind === 'doctor' || command.kind === 'list' || command.kind === 'log' || command.kind === 'setup-network') throw new Error(`expected a VM command from ${argv.join(' ')}`)
  return command
}

const MAC = () => ({unavailable: 'stand-in for the mac platform'})

const noPrlctl = {
  installed: () => false,
  build: () => {
    throw new Error('built the win platform on a host without prlctl')
  }
}

describe('the host platforms', () => {
  test('vm up <pr> win on a host without prlctl exits 69 and names Parallels', async () => {
    const registry = buildRegistry(['mac', 'win'], hostPlatforms(MAC, () => ({kind: 'unlicensed'}), noPrlctl))
    const chosen = platformForCommand(registry, await commandOf(['up', '12', 'win', '/tmp/wt']), undefined)
    expect('refuse' in chosen ? chosen : undefined).toEqual({refuse: 'Parallels Desktop Pro is not installed', code: EXIT.unavailable})
  })

  test('a host without prlctl still runs mac commands', async () => {
    const registry = buildRegistry(['mac', 'win'], hostPlatforms(MAC, () => ({kind: 'unlicensed'}), noPrlctl))
    const chosen = platformForCommand(registry, await commandOf(['up', '12', 'mac', '/tmp/wt']), undefined)
    expect('refuse' in chosen ? chosen.refuse : undefined).toBe('stand-in for the mac platform')
  })

  test('only win exec gets the host stdio, because mac exec streams through tart', () => {
    expect(execIoFor('mac')).toBeUndefined()
    expect(execIoFor('win')).toBeDefined()
  })
})
