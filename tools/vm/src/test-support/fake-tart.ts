import type {RunResult, Runner} from '../proc'

export type TartFailures = {list: 'works' | 'fails' | 'cannot-start'; delete: 'works' | 'fails' | 'fails-after-removing'}

export type FakeTart = {table: Map<string, string>; failures: TartFailures; runner: Runner}

const exited = (code: number, stdout = '', stderr = ''): RunResult => ({code, stdout, stderr})

export function createFakeTart(vms: Record<string, string>, failures: Partial<TartFailures> = {}): FakeTart {
  const table = new Map(Object.entries(vms))
  const toggles: TartFailures = {list: 'works', delete: 'works', ...failures}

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
    if (program === 'tart' && verb === 'delete' && rest.length === 1 && rest[0] !== undefined) return remove(rest[0])
    throw new Error(`the fake tart does not answer: ${command.join(' ')}`)
  }

  return {table, failures: toggles, runner}
}
