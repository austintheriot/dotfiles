export type Acquired = {clone: boolean; partialCopy?: string; share?: string; inbox?: string; fonts?: string; vmDir?: string; slot?: number; lease: boolean; guestTasks: boolean}

export type Release =
  | {kind: 'stop-guest-tasks'}
  | {kind: 'destroy-clone'}
  | {kind: 'delete-partial'; path: string}
  | {kind: 'delete-share'; path: string}
  | {kind: 'delete-inbox'; path: string}
  | {kind: 'delete-fonts'; path: string}
  | {kind: 'remove-vm-dir'; path: string}
  | {kind: 'release-slot'; slot: number}
  | {kind: 'delete-lease'}

export const NOTHING_ACQUIRED: Acquired = {clone: false, lease: false, guestTasks: false}

const when = (held: boolean, release: Release): Release[] => (held ? [release] : [])
const atPath = (path: string | undefined, release: (path: string) => Release): Release[] => (path === undefined ? [] : [release(path)])

// The order is the spec's teardown table. The slot comes after the clone, so no other vm up can take a slot while its clone still exists.
// The fonts and the pull directory of the VM follow the inbox, because the pull directory can go only once the inbox and the fonts are gone.
export const teardownPlan = (acquired: Acquired): Release[] => [
  ...when(acquired.guestTasks, {kind: 'stop-guest-tasks'}),
  ...when(acquired.clone, {kind: 'destroy-clone'}),
  ...atPath(acquired.partialCopy, path => ({kind: 'delete-partial', path})),
  ...atPath(acquired.share, path => ({kind: 'delete-share', path})),
  ...atPath(acquired.inbox, path => ({kind: 'delete-inbox', path})),
  ...atPath(acquired.fonts, path => ({kind: 'delete-fonts', path})),
  ...atPath(acquired.vmDir, path => ({kind: 'remove-vm-dir', path})),
  ...(acquired.slot === undefined ? [] : [{kind: 'release-slot', slot: acquired.slot} satisfies Release]),
  ...when(acquired.lease, {kind: 'delete-lease'})
]

// The slot and the lease name the clone. When the clone cannot be destroyed, they stay, so admission keeps counting it and vm down can still find it.
// The fonts stay too, because a recording of the VM that stays still renders with them, and the pull directory holds them.
const HELD_BY_CLONE: readonly Release['kind'][] = ['delete-fonts', 'remove-vm-dir', 'release-slot', 'delete-lease']
export const heldByClone = (release: Release): boolean => HELD_BY_CLONE.includes(release.kind)

export function describeRelease(vm: string, release: Release): string {
  switch (release.kind) {
    case 'stop-guest-tasks':
      return `stop the guest tasks of ${vm}`
    case 'destroy-clone':
      return `delete ${vm}`
    case 'delete-partial':
      return `delete the partial copy ${release.path}`
    case 'delete-share':
      return `delete the transfer share ${release.path}`
    case 'delete-inbox':
      return `delete the inbox ${release.path}`
    case 'delete-fonts':
      return `delete the fonts ${release.path}`
    case 'remove-vm-dir':
      return `delete the pull directory ${release.path}`
    case 'release-slot':
      return `release Windows slot ${release.slot} of ${vm}`
    case 'delete-lease':
      return `delete the lease of ${vm}`
    default:
      return release satisfies never
  }
}

function releasedThing(release: Release): string {
  switch (release.kind) {
    case 'stop-guest-tasks':
      return 'the guest tasks'
    case 'destroy-clone':
      return 'the VM'
    case 'delete-partial':
      return 'the partial copy'
    case 'delete-share':
      return 'the transfer share'
    case 'delete-inbox':
      return 'the inbox'
    case 'delete-fonts':
      return 'the fonts'
    case 'remove-vm-dir':
      return 'the pull directory'
    case 'release-slot':
      return `Windows slot ${release.slot}`
    case 'delete-lease':
      return 'the lease'
    default:
      return release satisfies never
  }
}

const ENGLISH_LIST = new Intl.ListFormat('en', {style: 'long', type: 'conjunction'})

export const releaseSummary = (plan: readonly Release[]): string => ENGLISH_LIST.format(plan.map(releasedThing))
