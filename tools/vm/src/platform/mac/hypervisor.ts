import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {output, run} from '../../proc'
import type {IHypervisor} from '../types'
import {bootVm} from './boot'
import {parseTartList} from './tart'

const listVms = () => parseTartList(output(['tart', 'list', '--format', 'json']))

export function createMacHypervisor(): IHypervisor {
  return {
    listVms,
    clone(base, vm) {
      const cloned = run(['tart', 'clone', base, vm], {stderr: 'inherit'})
      if (cloned.code !== 0) throw new VmError(`tart clone ${base} ${vm} failed`, EXIT.unavailable)
    },
    start(vm, options) {
      bootVm(vm, {window: options.window, softnet: options.network === 'isolated'})
    },
    stop(vm) {
      const stopped = run(['tart', 'stop', vm])
      return stopped.code === 0 ? {ok: true} : {ok: false, detail: stopped.stderr}
    },
    destroy(vm) {
      const deleted = run(['tart', 'delete', vm])
      if (deleted.code === 0 || !listVms().some(entry => entry.name === vm)) return
      throw new VmError(`tart delete ${vm} failed: ${deleted.stderr.trim()}`, 1)
    }
  }
}
