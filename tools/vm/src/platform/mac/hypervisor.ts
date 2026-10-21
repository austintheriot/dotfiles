import {EXIT} from '../../config'
import {errorText, VmError} from '../../errors'
import {run, type RunResult, type Runner} from '../../proc'
import type {IHypervisor} from '../types'
import type {HypervisorVm} from '../../vm-types'
import {bootVm} from './boot'
import {readTartList} from './tart'

function runTartList(runner: Runner): RunResult {
  try {
    return runner(['tart', 'list', '--format', 'json'])
  } catch (error) {
    throw new VmError(`tart list could not start: ${errorText(error)}`, EXIT.unavailable, {cause: error})
  }
}

export function createMacHypervisor(runner: Runner = run): IHypervisor {
  const listVms = (): HypervisorVm[] => readTartList(runTartList(runner))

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
    start(vm, options) {
      bootVm(vm, {window: options.window, softnet: options.network === 'isolated'})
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
