import {slotCount, type WinCapacity} from '../../admission'
import type {NetworkStatus, Readable, WinActivation, WinBaseFacts, WinHostFacts} from '../../doctor-core'
import {errorText} from '../../errors'
import type {BaseImageState} from '../../image/steps'
import {baseName} from '../../naming'
import type {PlatformFacts} from '../../vm-types'
import {isolationDecision, LAUNCH_ALLOWANCE} from './isolation'
import type {IPrlctl, PrlVm} from './prlctl'

export type WinDoctorDeps = {
  prlctl: IPrlctl
  capacity: WinCapacity
  parallels: () => Extract<WinHostFacts['parallels'], {version: string}>
  networkStatus: () => NetworkStatus
  tools: () => Extract<WinHostFacts['tools'], {built: boolean}>
  // Runs only in a running base, under its base lock. Undefined when the guest cannot answer.
  activation: (vm: PrlVm) => boolean | undefined
  // The release, or undefined while an image step holds the base. A query inside a base during a step can make the step
  // find the guest busy and restore the base from its backup, so doctor never waits for the lock and never queries without it.
  tryLockBase: (base: string) => (() => void) | undefined
  suspendedDays: (vm: PrlVm) => number | undefined
  imageState: (base: string) => BaseImageState
  // True when constants.ts pins a loopback driver.
  loopbackPinned: boolean
}

const readOf = <Value>(read: () => Value): Readable<Value> => {
  try {
    return read()
  } catch (error) {
    return {error: errorText(error)}
  }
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

function activationOf(deps: WinDoctorDeps, vm: PrlVm): WinActivation {
  if (vm.state !== 'running') return 'not-running'
  const release = deps.tryLockBase(vm.name)
  if (release === undefined) return 'busy'
  try {
    const activated = attempt(() => deps.activation(vm))
    return activated === undefined ? 'unknown' : activated ? 'activated' : 'not-activated'
  } finally {
    release()
  }
}

function baseFacts(deps: WinDoctorDeps, slot: number, vms: readonly PrlVm[]): WinBaseFacts {
  const base = baseName('win', slot)
  const vm = vms.find(candidate => candidate.name === base)
  if (vm === undefined) return {slot, exists: false, state: 'missing', suspendedDays: undefined, activation: 'unknown', isolation: {ok: true}, loopbackDriver: deps.loopbackPinned ? 'missing' : 'not-pinned'}
  return {
    slot,
    exists: true,
    state: vm.state,
    suspendedDays: vm.state === 'suspended' ? attempt(() => deps.suspendedDays(vm)) : undefined,
    activation: activationOf(deps, vm),
    isolation: isolationOf(deps.prlctl, vm),
    loopbackDriver: loopbackOf(deps, base)
  }
}

export function winDoctorFacts(deps: WinDoctorDeps): PlatformFacts {
  const slots = Array.from({length: slotCount(deps.capacity)}, (_, index) => index + 1)
  return {
    platform: 'win',
    facts: {
      parallels: readOf(deps.parallels),
      bases: readOf(() => {
        const vms = deps.prlctl.list()
        return slots.map(slot => baseFacts(deps, slot, vms))
      }),
      capacity: deps.capacity,
      network: readOf(deps.networkStatus),
      tools: readOf(deps.tools)
    }
  }
}
