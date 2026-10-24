import type {VmState} from './vm-types'

export type GuestOs = 'macos' | 'windows' | 'linux' | 'other'
export type GuestHypervisor = 'tart' | 'parallels'
export type HostGuest = {name: string; hypervisor: GuestHypervisor; os: GuestOs; state: VmState}
// One VM as the Parallels list names it, Windows or not.
export type ParallelsGuest = {name: string; os: GuestOs; state: VmState}

// warnings are lines for stderr about a source that the census left out.
export type HostCensus = {guests: HostGuest[]; warnings: string[]}

export interface IHostGuests {
  census(): HostCensus
}

// A paused or transitioning VM still holds its guest process, and a suspended one has given it up.
export const holdsGuest = (state: VmState): boolean => state === 'running' || state === 'paused' || state === 'transitioning'

// The kernel limit counts every macOS guest on the host, whichever hypervisor runs it.
export const macGuestsHeld = (guests: readonly HostGuest[], own: string): HostGuest[] => guests.filter(guest => guest.os === 'macos' && guest.name !== own && holdsGuest(guest.state))

const LINUX_PREFIXES = ['linux', 'ubuntu', 'debian', 'fedora', 'centos', 'redhat', 'rhel', 'opensuse', 'suse', 'kali', 'mint', 'arch', 'alma', 'rocky']

// Expects the OS field of `prlctl list --info --json`.
export function parseGuestOs(value: string | undefined): GuestOs {
  const os = (value ?? '').toLowerCase()
  if (os === 'macosx') return 'macos'
  if (os.startsWith('win')) return 'windows'
  return LINUX_PREFIXES.some(prefix => os.startsWith(prefix)) ? 'linux' : 'other'
}

// Spike S3 recorded the Tart text once, from tart run, so the match keeps only its stable part and ignores case.
// The Parallels text is not measured yet.
const GUEST_LIMIT_REFUSALS = ['exceeds the system limit']

export const isGuestLimitRefusal = (stderr: string): boolean => GUEST_LIMIT_REFUSALS.some(text => stderr.toLowerCase().includes(text))
