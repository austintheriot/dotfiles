import type {VmState} from './vm-types'

export type GuestOs = 'macos' | 'windows' | 'linux' | 'other'
export type GuestHypervisor = 'tart' | 'parallels'
export type HostGuest = {name: string; hypervisor: GuestHypervisor; os: GuestOs; state: VmState}

export interface IHostGuests {
  list(): HostGuest[]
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

// Spike S3 recorded the Tart text once, from tart run. The Parallels text is not measured yet.
const GUEST_LIMIT_REFUSALS = ['The number of VMs exceeds the system limit']

export const isGuestLimitRefusal = (stderr: string): boolean => GUEST_LIMIT_REFUSALS.some(text => stderr.includes(text))
