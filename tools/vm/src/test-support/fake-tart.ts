import type {Clock, StartTartRun, TartRun} from '../platform/mac/boot'
import type {RunOptions, RunResult, Runner} from '../proc'

export type TartFailures = {
  list: 'works' | 'fails' | 'cannot-start' | 'hangs'
  clone: 'works' | 'hangs'
  stop: 'works' | 'hangs' | 'killed-once' | 'killed-once-then-hangs'
  delete: 'works' | 'fails' | 'fails-after-removing' | 'hangs' | 'killed-once'
  launch: 'works' | 'exits-at-limit' | 'exits' | 'hangs'
  agent: 'answers' | 'silent' | 'hangs'
  rename: 'works' | 'hangs'
}

export type FakeTart = {
  table: Map<string, string>
  failures: TartFailures
  runner: Runner
  startRun: StartTartRun
  clock: Clock
  runs: Map<string, TartRun>
  launched: {vm: string; flags: string[]}[]
  bounds: TartBound[]
}

type BoundVerb = 'list' | 'clone' | 'stop' | 'delete' | 'exec' | 'rename'
export type TartBound = {verb: BoundVerb; timeoutMs: number | undefined}

const MAC_GUEST_LIMIT = 2

const LOGS: Record<TartFailures['launch'], string> = {
  works: '',
  'exits-at-limit': 'The number of VMs exceeds the system limit (other running VMs: pr-qa-64956-mac)\n',
  exits: 'Error: the disk image of the VM is locked\n',
  hangs: ''
}

const exited = (code: number, stdout = '', stderr = ''): RunResult => ({code, stdout, stderr})

// A hung command ends only through the bound the caller gives, the way Bun.spawnSync kills it at its timeout.
function hangUntilBound(command: string[], options: RunOptions | undefined, time: {elapsedMs: number}): RunResult {
  if (options?.timeoutMs === undefined) throw new Error(`the fake tart hangs forever on ${command.join(' ')}: the caller gave no time bound`)
  time.elapsedMs += options.timeoutMs
  return {code: 1, stdout: '', stderr: '', timedOut: true}
}

export function createFakeTart(vms: Record<string, string>, failures: Partial<TartFailures> = {}): FakeTart {
  const table = new Map(Object.entries(vms))
  const toggles: TartFailures = {list: 'works', clone: 'works', stop: 'works', delete: 'works', launch: 'works', agent: 'answers', rename: 'works', ...failures}
  const runs = new Map<string, TartRun>()
  const launched: {vm: string; flags: string[]}[] = []
  const bounds: TartBound[] = []
  const time = {elapsedMs: 0}
  const clock: Clock = {
    now: () => time.elapsedMs,
    sleep: ms => void (time.elapsedMs += ms),
    wait: ms => {
      time.elapsedMs += ms
      return new Promise(resolve => setImmediate(resolve))
    }
  }

  // A working launch shows the VM running at once. tart stop ends the run, like the real runner, and a run
  // past the macOS guest limit exits with the limit text.
  const startRun: StartTartRun = (vm, flags) => {
    launched.push({vm, flags: [...flags]})
    const atLimit = [...table.values()].filter(state => state === 'running').length >= MAC_GUEST_LIMIT
    const outcome = atLimit && toggles.launch === 'works' ? 'exits-at-limit' : toggles.launch
    const state = {alive: outcome === 'works' || outcome === 'hangs'}
    if (outcome === 'works') table.set(vm, 'running')
    const tartRun: TartRun = {isAlive: () => state.alive, kill: () => void (state.alive = false), logText: () => LOGS[outcome]}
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

  const rename = (vm: string, to: string): RunResult => {
    const state = table.get(vm)
    if (state === undefined) return exited(1, '', `the specified VM "${vm}" does not exist\n`)
    if (table.has(to)) return exited(1, '', `the VM "${to}" already exists\n`)
    table.delete(vm)
    table.set(to, state)
    return exited(0)
  }

  const toggleOf = (verb: BoundVerb): string => toggles[verb === 'exec' ? 'agent' : verb]
  const killed = new Set<BoundVerb>()

  // A killed command ran 1 s before a signal ended it, so a retry has 1 s less of its bound.
  const killedOnce = (verb: BoundVerb): boolean => {
    if (!toggleOf(verb).startsWith('killed-once') || killed.has(verb)) return false
    killed.add(verb)
    time.elapsedMs += 1000
    return true
  }

  const hangs = (verb: BoundVerb): boolean => toggleOf(verb) === 'hangs' || (toggleOf(verb) === 'killed-once-then-hangs' && killed.has(verb))

  const runner: Runner = (command, options) => {
    const [program, verb, ...rest] = command
    if (program === 'tart' && (verb === 'list' || verb === 'clone' || verb === 'stop' || verb === 'delete' || verb === 'exec' || verb === 'rename')) {
      bounds.push({verb, timeoutMs: options?.timeoutMs})
      if (killedOnce(verb)) return {code: 1, stdout: '', stderr: '', signal: 'SIGINT'}
      if (hangs(verb)) return hangUntilBound(command, options, time)
    }
    if (program === 'tart' && verb === 'list' && rest.join(' ') === '--format json') return list()
    if (program === 'tart' && verb === 'stop' && rest.length === 1 && rest[0] !== undefined) return stop(rest[0])
    if (program === 'tart' && verb === 'clone' && rest.length === 2 && rest[1] !== undefined) return clone(rest[1])
    if (program === 'tart' && verb === 'exec' && rest.length === 2 && rest[0] !== undefined && rest[1] === 'true') return exec(rest[0])
    if (program === 'tart' && verb === 'delete' && rest.length === 1 && rest[0] !== undefined) return remove(rest[0])
    if (program === 'tart' && verb === 'rename' && rest.length === 2 && rest[0] !== undefined && rest[1] !== undefined) return rename(rest[0], rest[1])
    throw new Error(`the fake tart does not answer: ${command.join(' ')}`)
  }

  return {table, failures: toggles, runner, startRun, clock, runs, launched, bounds}
}
