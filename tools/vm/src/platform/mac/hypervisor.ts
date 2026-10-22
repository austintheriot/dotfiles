import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {run, type RunResult, type Runner} from '../../proc'
import type {IHypervisor} from '../types'
import type {HypervisorVm} from '../../vm-types'
import {startTartRun, SYSTEM_CLOCK, tartRunFlags, watchAgent, watchLaunch, type Clock, type StartTartRun, type TartRun} from './boot'
import {readTartList} from './tart'

function runTartList(runner: Runner): RunResult {
  try {
    return runner(['tart', 'list', '--format', 'json'])
  } catch (error) {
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
      const cloned = runner(['tart', 'clone', base, vm], {stderr: 'inherit'})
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
      const stopped = runner(['tart', 'stop', vm])
      return stopped.code === 0 ? {ok: true} : {ok: false, detail: stopped.stderr}
    },
    destroy(vm) {
      const deleted = runner(['tart', 'delete', vm])
      if (deleted.code === 0) return
      const failure = new VmError(`tart delete ${vm} failed: ${deleted.stderr.trim()}`, 1)
      if (confirmStillListed(vm, failure)) throw failure
    }
  }
}
