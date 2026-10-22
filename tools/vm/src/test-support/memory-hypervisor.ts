import {EXIT} from '../config'
import {VmError} from '../errors'
import type {IHypervisor} from '../platform/types'
import type {VmState} from '../vm-types'

export type MemoryHypervisor = {table: Map<string, VmState>; hypervisor: IHypervisor}

// A working hypervisor for a platform this build does not register yet: a launch shows the VM running at once.
export function createMemoryHypervisor(vms: Record<string, VmState>): MemoryHypervisor {
  const table = new Map(Object.entries(vms))
  const hypervisor: IHypervisor = {
    listVms: () => [...table].map(([name, state]) => ({name, state})),
    clone: (_base, vm) => {
      if (table.has(vm)) throw new VmError(`${vm} already exists`, EXIT.unavailable)
      table.set(vm, 'stopped')
    },
    launch: vm => {
      if (!table.has(vm)) throw new VmError(`${vm} does not exist`, EXIT.unavailable)
      table.set(vm, 'running')
    },
    waitForAgent: async () => {},
    stop: vm => {
      if (!table.has(vm)) return {ok: false, detail: `${vm} does not exist`}
      table.set(vm, 'stopped')
      return {ok: true}
    },
    destroy: vm => {
      if (table.get(vm) === 'running') throw new VmError(`${vm} is running`, EXIT.unavailable)
      table.delete(vm)
    },
    rename: (vm, to) => {
      const state = table.get(vm)
      if (state === undefined) throw new VmError(`${vm} does not exist`, EXIT.unavailable)
      if (table.has(to)) throw new VmError(`${to} already exists`, EXIT.unavailable)
      table.delete(vm)
      table.set(to, state)
    }
  }
  return {table, hypervisor}
}
