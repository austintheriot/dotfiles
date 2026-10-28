import {describe, expect, test} from 'bun:test'
import type {Command} from './args'
import {VmError} from './errors'
import {commandVm, detailFor, diagnosisOf, printRunLog, runLogLine, runLogPath, withRunLog, type IRunLogStore, type RunLogEntry} from './run-log'

const id = {pr: 65642, platform: 'win' as const}
const entry = (overrides: Partial<RunLogEntry> = {}): RunLogEntry => ({at: '2026-10-28T12:00:00.000Z', vm: 'pr-qa-65642-win', verb: 'exec', pid: 10, ppid: 9, exit: 0, durationMs: 1500, ...overrides})

class MemoryStore implements IRunLogStore {
  readonly files = new Map<string, string>()
  append(path: string, line: string): void {
    this.files.set(path, (this.files.get(path) ?? '') + line)
  }
  read(path: string): string | undefined {
    return this.files.get(path)
  }
}

describe('runLogLine', () => {
  test('is one JSON line that parses back to the entry', () => {
    const line = runLogLine(entry())
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1).includes('\n')).toBe(false)
    expect(JSON.parse(line)).toEqual(entry())
  })
})

describe('detailFor', () => {
  test('an exec keeps only the hash and the length of its command line', () => {
    const command: Command = {kind: 'exec', id, commandLine: 'echo secret-token-123', target: {platform: 'win', token: 'standard'}}
    const detail = detailFor(command)
    expect(detail?.commandChars).toBe(21)
    expect(detail?.commandSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(detail?.token).toBe('standard')
    expect(runLogLine({...entry(), ...(detail === undefined ? {} : {detail})})).not.toContain('secret-token-123')
  })

  test('a script exec names the script', () => {
    const command: Command = {kind: 'exec', id, commandLine: '', target: {platform: 'win', token: 'elevated', script: {name: 'launch.ps1', args: ['secret-arg']}}}
    expect(detailFor(command)?.script).toBe('launch.ps1')
    expect(JSON.stringify(detailFor(command))).not.toContain('secret-arg')
  })

  test('a command with no command line has no detail', () => {
    expect(detailFor({kind: 'push', id, name: 'token.txt'})).toBeUndefined()
    expect(detailFor({kind: 'down', id, force: false})).toBeUndefined()
  })
})

describe('diagnosisOf', () => {
  test('keeps the first line, cut to 300 characters', () => {
    expect(diagnosisOf('first\nsecond')).toBe('first')
    expect(diagnosisOf('x'.repeat(400))).toHaveLength(300)
    expect(diagnosisOf('')).toBeUndefined()
  })
})

describe('printRunLog', () => {
  test('prints the stored lines', () => {
    const store = new MemoryStore()
    const path = runLogPath('/logs', 'pr-qa-65642-win')
    store.append(path, runLogLine(entry()))
    const out: string[] = []
    expect(printRunLog(store, path, text => out.push(text))).toEqual({ok: true})
    expect(out.join('')).toBe(runLogLine(entry()))
  })

  test('a VM with no log is a missing input that names the path', () => {
    const result = printRunLog(new MemoryStore(), '/logs/pr-qa-1-win.jsonl', () => {})
    expect(result).toEqual({ok: false, reason: 'vm: no run log at /logs/pr-qa-1-win.jsonl'})
  })
})

describe('commandVm', () => {
  test('names the VM of a per-VM command, and nothing for an image command', () => {
    expect(commandVm({kind: 'down', id, force: false})).toBe('pr-qa-65642-win')
    expect(commandVm({kind: 'image-provision', platform: 'win'})).toBeUndefined()
  })
})

describe('withRunLog', () => {
  const setup = () => {
    const store = new MemoryStore()
    const warnings: string[] = []
    const ticks = [1000, 2500]
    const deps = {store, root: '/logs', now: () => ticks.shift() ?? 0, iso: () => '2026-10-28T12:00:00.000Z', pid: 10, ppid: 9, warn: (line: string) => warnings.push(line)}
    const lines = () => (store.read('/logs/pr-qa-65642-win.jsonl') ?? '').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line))
    return {store, deps, warnings, lines}
  }

  test('records the exit code and the duration of a command', async () => {
    const world = setup()
    expect(await withRunLog({kind: 'down', id, force: false}, world.deps, async () => 0)).toBe(0)
    expect(world.lines()).toEqual([{at: '2026-10-28T12:00:00.000Z', vm: 'pr-qa-65642-win', verb: 'down', pid: 10, ppid: 9, exit: 0, durationMs: 1500}])
  })

  test('records a failed command with its exit code and first error line, then rethrows', async () => {
    const world = setup()
    const failing = withRunLog({kind: 'pull', id, path: 'C:\\x', name: 'x'}, world.deps, async () => {
      throw new VmError('vm: the guest run was lost\nmore detail', 69)
    })
    expect(failing).rejects.toThrow('the guest run was lost')
    await failing.catch(() => {})
    expect(world.lines()[0]).toMatchObject({verb: 'pull', exit: 69, diagnosis: 'vm: the guest run was lost'})
  })

  test('records the duration in whole milliseconds', async () => {
    const world = setup()
    const ticks = [1000.25, 4182.6434]
    await withRunLog({kind: 'down', id, force: false}, {...world.deps, now: () => ticks.shift() ?? 0}, async () => 0)
    expect(world.lines()[0]?.durationMs).toBe(3182)
  })

  test('a store that cannot write warns and keeps the exit code', async () => {
    const world = setup()
    const broken = {...world.deps, store: {append: () => { throw new Error('disk full') }, read: () => undefined}}
    expect(await withRunLog({kind: 'down', id, force: false}, broken, async () => 3)).toBe(3)
    expect(world.warnings).toEqual(['vm could not write the run log /logs/pr-qa-65642-win.jsonl: disk full'])
  })

  test('a command with no VM is not logged', async () => {
    const world = setup()
    expect(await withRunLog({kind: 'image-provision', platform: 'win'}, world.deps, async () => 0)).toBe(0)
    expect(world.store.files.size).toBe(0)
  })
})
