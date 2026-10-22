import {rmSync} from 'node:fs'
import {EXIT} from './config'
import {errorText, VmError} from './errors'
import {removeFonts, removeInbox, removeVmDirectory} from './host-files'
import type {Holdings, ILeaseLock, ILeaseStore} from './leases'
import {vmName, type VmId} from './naming'
import type {IHypervisor} from './platform/types'
import type {ISlotStore} from './slots'
import {heldByClone, teardownPlan, type Release} from './teardown'

export type TeardownShell = {store: ILeaseStore; slots: ISlotStore}
export type TeardownTarget = {vm: string; hypervisor: IHypervisor; held: Holdings}
export type TeardownFailure = {release: Release; code: number; reason: string}

// A stop that runs past its bound throws, and the delete does not run, because tart cannot delete a running VM.
// A stop that fails fast, such as for a VM that is already stopped or gone, leaves the VM to the delete.
// A crash between a slot take and the release of a stale slot can leave two slot files that name one VM, so the release frees every one of them.
function perform(release: Release, target: TeardownTarget, shell: TeardownShell): void {
  const {vm, hypervisor, held} = target
  switch (release.kind) {
    case 'stop-guest-tasks':
      throw new VmError(`${vm}: this build has no way to stop guest tasks`, EXIT.unavailable)
    case 'destroy-clone':
      hypervisor.stop(vm)
      hypervisor.destroy(vm)
      return
    case 'delete-partial':
    case 'delete-share':
      rmSync(release.path, {recursive: true, force: true})
      return
    case 'delete-inbox':
      removeInbox(release.path)
      return
    case 'delete-fonts':
      removeFonts(release.path)
      return
    case 'remove-vm-dir':
      removeVmDirectory(release.path)
      return
    case 'release-slot':
      held.slots.forEach(slot => shell.slots.release(slot))
      return
    case 'delete-lease':
      held.leases.forEach(stored => shell.store.release(stored))
      return
    default:
      return release satisfies never
  }
}

function failureOf(release: Release, action: () => void): TeardownFailure[] {
  try {
    action()
    return []
  } catch (error) {
    return [{release, code: error instanceof VmError ? error.exitCode : EXIT.unavailable, reason: errorText(error)}]
  }
}

// Runs every release in plan order and goes on past a failed one, except that the slot and the lease stay while the clone does.
// The caller holds whatever lock its command needs. This function takes none.
export function applyTeardown(plan: readonly Release[], target: TeardownTarget, shell: TeardownShell): TeardownFailure[] {
  return plan.reduce<TeardownFailure[]>((failures, release) => {
    const cloneStays = failures.some(failure => failure.release.kind === 'destroy-clone')
    if (cloneStays && heldByClone(release)) return failures
    return [...failures, ...failureOf(release, () => perform(release, target, shell))]
  }, [])
}

export const cloneFailureIn = (failures: readonly TeardownFailure[]): TeardownFailure | undefined => failures.find(failure => failure.release.kind === 'destroy-clone')

// The per-VM lock keeps a down or a restart of the same VM id out while the release runs. A process that already holds a
// per-VM lock would wait on its own lock or run without the lock of this VM, so it is refused, and the lock order stays:
// the admission lock first, then at most one per-VM lock.
export function releaseHeld(id: VmId, hypervisor: IHypervisor, held: Holdings, shell: {lock: ILeaseLock} & TeardownShell): TeardownFailure[] {
  const plan = teardownPlan(held.acquired)
  if (plan.length === 0) return []
  if (shell.lock.holdsAny()) throw new VmError(`the teardown of ${vmName(id)} broke the lock order: this process already holds a per-VM lock`, EXIT.unavailable)
  return shell.lock.hold(id, () => applyTeardown(plan, {vm: vmName(id), hypervisor, held}, shell))
}
