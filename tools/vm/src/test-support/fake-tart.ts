import type {Clock, StartTartRun, TartRun} from '../platform/mac/boot'
import type {RunResult, Runner} from '../proc'

export type TartFailures = {
  list: 'works' | 'fails' | 'cannot-start'
  delete: 'works' | 'fails' | 'fails-after-removing'
  launch: 'works' | 'exits-at-limit' | 'exits' | 'hangs'
  agent: 'answers' | 'silent'
}

export type FakeTart = {
  table: Map<string, string>
  failures: TartFailures
  runner: Runner
  startRun: StartTartRun
  clock: Clock
  runs: Map<string, TartRun>
  launched: {vm: string; flags: string[]}[]
}

const LOGS: Record<TartFailures['launch'], string> = {
  works: '',
  'exits-at-limit': 'Error: the number of VMs exceeds the system limit\n',
  exits: 'Error: the disk image of the VM is locked\n',
  hangs: ''
}

const exited = (code: number, stdout = '', stderr = ''): RunResult => ({code, stdout, stderr})

export function createFakeTart(vms: Record<string, string>, failures: Partial<TartFailures> = {}): FakeTart {
  const table = new Map(Object.entries(vms))
  const toggles: TartFailures = {list: 'works', delete: 'works', launch: 'works', agent: 'answers', ...failures}
  const runs = new Map<string, TartRun>()
  const launched: {vm: string; flags: string[]}[] = []
  const time = {elapsedMs: 0}
  const clock: Clock = {now: () => time.elapsedMs, sleep: ms => void (time.elapsedMs += ms)}

  // A working launch shows the VM running at once. tart stop ends the run, like the real runner.
  const startRun: StartTartRun = (vm, flags) => {
    launched.push({vm, flags: [...flags]})
    const state = {alive: toggles.launch === 'works' || toggles.launch === 'hangs'}
    if (toggles.launch === 'works') table.set(vm, 'running')
    const tartRun: TartRun = {isAlive: () => state.alive, kill: () => void (state.alive = false), logText: () => LOGS[toggles.launch]}
    runs.set(vm, tartRun)
    return tartRun
  }

  const exec = (vm: string): RunResult => (toggles.agent === 'answers' && table.get(vm) === 'running' ? exited(0) : exited(1, '', `the VM "${vm}" is not running\n`))

  const list = (): RunResult => {
    if (toggles.list === 'cannot-start') throw new Error('Executable not found in $PATH: "tart"')
    if (toggles.list === 'fails') return exited(1, '', 'tart list: the VM store is locked\n')
    return exited(0, JSON.stringify([...table].map(([name, state]) => ({Name: name, State: state, Source: 'local'}))))
  }

  const remove = (vm: string): RunResult => {
    if (!table.has(vm)) return exited(1, '', `the specified VM "${vm}" does not exist\n`)
    if (toggles.delete === 'fails') return exited(1, '', `failed to delete "${vm}": resource busy\n`)
    table.delete(vm)
    return toggles.delete === 'fails-after-removing' ? exited(1, '', `failed to remove the lock file of "${vm}"\n`) : exited(0)
  }

  const stop = (vm: string): RunResult => {
    if (!table.has(vm)) return exited(1, '', `the specified VM "${vm}" does not exist\n`)
    table.set(vm, 'stopped')
    runs.get(vm)?.kill()
    return exited(0)
  }

  // The fake clones from any base name, so a test need not list the base among its VMs.
  const clone = (vm: string): RunResult => {
    if (table.has(vm)) return exited(1, '', `the VM "${vm}" already exists\n`)
    table.set(vm, 'stopped')
    return exited(0)
  }

  const runner: Runner = command => {
    const [program, verb, ...rest] = command
    if (program === 'tart' && verb === 'list' && rest.join(' ') === '--format json') return list()
    if (program === 'tart' && verb === 'stop' && rest.length === 1 && rest[0] !== undefined) return stop(rest[0])
    if (program === 'tart' && verb === 'clone' && rest.length === 2 && rest[1] !== undefined) return clone(rest[1])
    if (program === 'tart' && verb === 'exec' && rest.length === 2 && rest[0] !== undefined && rest[1] === 'true') return exec(rest[0])
    if (program === 'tart' && verb === 'delete' && rest.length === 1 && rest[0] !== undefined) return remove(rest[0])
    throw new Error(`the fake tart does not answer: ${command.join(' ')}`)
  }

  return {table, failures: toggles, runner, startRun, clock, runs, launched}
}
