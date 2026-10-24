import {slotCount, type WinCapacity} from '../../admission'
import type {WinBaseFacts, WinHostFacts} from '../../doctor-core'
import {errorText} from '../../errors'
import type {BaseImageState} from '../../image/steps'
import {baseName} from '../../naming'
import type {PlatformFacts} from '../../vm-types'
import {isolationDecision, LAUNCH_ALLOWANCE} from './isolation'
import type {IPrlctl, PrlVm} from './prlctl'

export type WinDoctorDeps = {
  prlctl: IPrlctl
  capacity: WinCapacity
  parallels: () => WinHostFacts['parallels']
  networkReady: () => boolean
  freeBytes: () => number
  tools: () => WinHostFacts['tools']
  // Undefined when the guest cannot answer, such as a suspended base.
  activation: (vm: PrlVm) => boolean | undefined
  suspendedDays: (vm: PrlVm) => number | undefined
  imageState: (base: string) => BaseImageState
  // True when constants.ts pins a loopback driver.
  loopbackPinned: boolean
}

const attempt = <Value>(read: () => Value): Value | undefined => {
  try {
    return read()
  } catch {
    return undefined
  }
}

// Fails closed: a sharing read that throws is reported as an enabled item, so the isolation row fails.
function isolationOf(prlctl: IPrlctl, vm: PrlVm): WinBaseFacts['isolation'] {
  try {
    return isolationDecision(prlctl.sharing(vm.uuid), LAUNCH_ALLOWANCE)
  } catch (error) {
    return {ok: false, enabled: [`could not read the sharing: ${errorText(error)}`]}
  }
}

function loopbackOf(deps: WinDoctorDeps, base: string): WinBaseFacts['loopbackDriver'] {
  if (!deps.loopbackPinned) return 'not-pinned'
  return deps.imageState(base).steps.audio === undefined ? 'missing' : 'present'
}

function baseFacts(deps: WinDoctorDeps, slot: number, vms: readonly PrlVm[]): WinBaseFacts {
  const base = baseName('win', slot)
  const vm = vms.find(candidate => candidate.name === base)
  if (vm === undefined) return {slot, exists: false, state: 'missing', suspendedDays: undefined, activated: undefined, isolation: {ok: true}, loopbackDriver: deps.loopbackPinned ? 'missing' : 'not-pinned'}
  return {
    slot,
    exists: true,
    state: vm.state,
    suspendedDays: vm.state === 'suspended' ? attempt(() => deps.suspendedDays(vm)) : undefined,
    activated: attempt(() => deps.activation(vm)),
    isolation: isolationOf(deps.prlctl, vm),
    loopbackDriver: loopbackOf(deps, base)
  }
}

export function winDoctorFacts(deps: WinDoctorDeps): PlatformFacts {
  const vms = attempt(() => deps.prlctl.list()) ?? []
  const slots = Array.from({length: slotCount(deps.capacity)}, (_, index) => index + 1)
  return {
    platform: 'win',
    facts: {
      parallels: deps.parallels(),
      bases: slots.map(slot => baseFacts(deps, slot, vms)),
      capacity: deps.capacity,
      networkReady: deps.networkReady(),
      freeBytes: deps.freeBytes(),
      tools: deps.tools()
    }
  }
}
