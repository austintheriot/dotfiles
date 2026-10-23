import {errorText} from './errors'
import type {HostGuest, IHostGuests} from './host-guests-core'
import {realPrlctl, type IPrlctl, type PrlVm} from './platform/win/prlctl'
import type {HypervisorVm} from './vm-types'

// tart is undefined when the mac platform is not enabled. Then no vm command competes for a macOS guest, so no Tart row is needed.
export type GuestSources = {tart: (() => HypervisorVm[]) | undefined; parallels: () => PrlVm[]}

// Every guest that Tart lists counts as macOS, as the guest limit always counted it.
const tartGuest = (vm: HypervisorVm): HostGuest => ({name: vm.name, hypervisor: 'tart', os: 'macos', state: vm.state})
const parallelsGuest = (vm: PrlVm): HostGuest => ({name: vm.name, hypervisor: 'parallels', os: vm.os, state: vm.state})

type ParallelsListing = {kind: 'listed'; vms: PrlVm[]} | {kind: 'failed'; reason: string}

// A failing Parallels must not block Tart: the census counts the Tart guests alone, and the kernel refusal at launch
// (exit 75 and the clone deleted) covers a Parallels macOS guest that it missed. A failing Tart list still throws.
function listParallels(parallels: () => PrlVm[]): ParallelsListing {
  try {
    return {kind: 'listed', vms: parallels()}
  } catch (error) {
    return {kind: 'failed', reason: errorText(error)}
  }
}

export const createHostGuests = (sources: GuestSources): IHostGuests => ({
  census: () => {
    const tart = (sources.tart?.() ?? []).map(tartGuest)
    const parallels = listParallels(sources.parallels)
    if (parallels.kind === 'failed') return {guests: tart, warnings: [`vm: could not list Parallels guests (${parallels.reason}); counting Tart guests only`]}
    return {guests: [...tart, ...parallels.vms.map(parallelsGuest)], warnings: []}
  }
})

const onPath = (command: string): boolean => Bun.which(command) !== null

// A host without prlctl runs no Parallels guest, so it lists none and warns about nothing.
export const installedParallelsGuests =
  (installed: (command: string) => boolean = onPath, prlctl: () => IPrlctl = () => realPrlctl) =>
  (): PrlVm[] =>
    installed('prlctl') ? prlctl().list() : []
