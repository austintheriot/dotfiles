import {LEGACY_BASE, MAC_BASE} from './naming'
import type {HypervisorVm} from './vm-types'

export type BaseMigration = {kind: 'none'} | {kind: 'rename'; from: typeof LEGACY_BASE; to: typeof MAC_BASE} | {kind: 'refuse'; command: string}

const listed = (vms: readonly HypervisorVm[], name: string): boolean => vms.some(vm => vm.name === name && vm.state !== 'missing')

// Only vm image build renames, because it owns the base. Every other command that needs the base names the rename and stops.
export function baseMigration(vms: readonly HypervisorVm[], purpose: 'build' | 'use'): BaseMigration {
  if (!listed(vms, LEGACY_BASE) || listed(vms, MAC_BASE)) return {kind: 'none'}
  return purpose === 'build' ? {kind: 'rename', from: LEGACY_BASE, to: MAC_BASE} : {kind: 'refuse', command: `tart rename ${LEGACY_BASE} ${MAC_BASE}`}
}
