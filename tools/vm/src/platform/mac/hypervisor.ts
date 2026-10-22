import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {run, type RunOptions, type RunResult, type Runner} from '../../proc'
import type {IHypervisor} from '../types'
import type {HypervisorVm} from '../../vm-types'
import {startTartRun, SYSTEM_CLOCK, tartRunFlags, watchAgent, watchLaunch, type Clock, type StartTartRun, type TartRun} from './boot'
import {readTartList} from './tart'

// Measured in the contract run on 2026-10-21: list 0.03 s, clone 0.06 s, stop 0.44 s, delete 5.7 s at most.
// tart stop itself waits up to 30 s for a clean guest shutdown before it forces one.
export const TART_LIST_TIMEOUT_MS = 30_000
export const TART_CLONE_TIMEOUT_MS = 120_000
export const TART_STOP_TIMEOUT_MS = 90_000
export const TART_DELETE_TIMEOUT_MS = 60_000

// A hung tart under the admission lock would hold every other vm up for as long as it hangs.
function bounded(runner: Runner, command: string[], timeoutMs: number, vm: string | undefined, options: RunOptions = {}): RunResult {
  const result = runner(command, {...options, timeoutMs})
  if (result.timedOut !== true) return result
  const prefix = vm === undefined ? '' : `${vm}: `
  throw new VmError(`${prefix}${command.join(' ')} ran longer than its ${timeoutMs / 1000} s bound, so vm killed it`, EXIT.unavailable)
}

function runTartList(runner: Runner): RunResult {
  try {
    return bounded(runner, ['tart', 'list', '--format', 'json'], TART_LIST_TIMEOUT_MS, undefined)
  } catch (error) {
    if (error instanceof VmError) throw error
    throw new VmError(`tart list could not start: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export type LaunchDeps = {startRun: StartTartRun; clock: Clock}

const SYSTEM_LAUNCH: LaunchDeps = {startRun: startTartRun, clock: SYSTEM_CLOCK}

export function createMacHypervisor(runner: Runner = run, deps: LaunchDeps = SYSTEM_LAUNCH): IHypervisor {
  const listVms = (): HypervisorVm[] => readTartList(runTartList(runner))
  const runs = new Map<string, TartRun>()
  const isRunning = (vm: string): boolean => listVms().some(entry => entry.name === vm && entry.state === 'running')
  const agentAnswers = (vm: string): boolean => {
    try {
      return runner(['tart', 'exec', vm, 'true'], {stdout: 'ignore', stderr: 'ignore'}).code === 0
    } catch {
      return false
    }
  }

  const confirmStillListed = (vm: string, deleteError: VmError): boolean => {
    try {
      return listVms().some(entry => entry.name === vm)
    } catch (error) {
      throw new VmError(deleteError.message, deleteError.exitCode, {cause: error})
    }
  }

  return {
    listVms,
    clone(base, vm) {
      const cloned = bounded(runner, ['tart', 'clone', base, vm], TART_CLONE_TIMEOUT_MS, vm, {stderr: 'inherit'})
      if (cloned.code !== 0) throw new VmError(`tart clone ${base} ${vm} failed`, EXIT.unavailable)
    },
    launch(vm, options) {
      const tartRun = deps.startRun(vm, tartRunFlags({window: options.window, softnet: options.network === 'isolated'}))
      runs.set(vm, tartRun)
      watchLaunch(vm, tartRun, () => isRunning(vm), deps.clock)
    },
    waitForAgent(vm) {
      watchAgent(vm, () => agentAnswers(vm), runs.get(vm), deps.clock)
    },
    stop(vm) {
      const stopped = bounded(runner, ['tart', 'stop', vm], TART_STOP_TIMEOUT_MS, vm)
      return stopped.code === 0 ? {ok: true} : {ok: false, detail: stopped.stderr}
    },
    destroy(vm) {
      const deleted = bounded(runner, ['tart', 'delete', vm], TART_DELETE_TIMEOUT_MS, vm)
      if (deleted.code === 0) return
      const failure = new VmError(`tart delete ${vm} failed: ${deleted.stderr.trim()}`, 1)
      if (confirmStillListed(vm, failure)) throw failure
    }
  }
}
