import type {HostGuest, IHostGuests} from './host-guests-core'
import {realPrlctl, type IPrlctl, type PrlVm} from './platform/win/prlctl'
import type {HypervisorVm} from './vm-types'

// tart is undefined when the mac platform is not enabled. Then no vm command competes for a macOS guest, so no Tart row is needed.
export type GuestSources = {tart: (() => HypervisorVm[]) | undefined; parallels: () => PrlVm[]}

// Every guest that Tart lists counts as macOS, as the guest limit always counted it.
const tartGuest = (vm: HypervisorVm): HostGuest => ({name: vm.name, hypervisor: 'tart', os: 'macos', state: vm.state})
const parallelsGuest = (vm: PrlVm): HostGuest => ({name: vm.name, hypervisor: 'parallels', os: vm.os, state: vm.state})

export const createHostGuests = (sources: GuestSources): IHostGuests => ({
  list: () => [...(sources.tart?.() ?? []).map(tartGuest), ...sources.parallels().map(parallelsGuest)]
})

const onPath = (command: string): boolean => Bun.which(command) !== null

// A host without prlctl runs no Parallels guest. A prlctl that fails still throws, so admission never decides on a partial census.
export const installedParallelsGuests =
  (installed: (command: string) => boolean = onPath, prlctl: () => IPrlctl = () => realPrlctl) =>
  (): PrlVm[] =>
    installed('prlctl') ? prlctl().list() : []
