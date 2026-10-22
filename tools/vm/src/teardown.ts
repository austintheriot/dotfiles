export type Acquired = {clone: boolean; partialCopy?: string; share?: string; inbox?: string; slot?: number; lease: boolean; guestTasks: boolean}

export type Release =
  | {kind: 'stop-guest-tasks'}
  | {kind: 'destroy-clone'}
  | {kind: 'delete-partial'; path: string}
  | {kind: 'delete-share'; path: string}
  | {kind: 'delete-inbox'; path: string}
  | {kind: 'release-slot'; slot: number}
  | {kind: 'delete-lease'}

export const NOTHING_ACQUIRED: Acquired = {clone: false, lease: false, guestTasks: false}

const when = (held: boolean, release: Release): Release[] => (held ? [release] : [])
const atPath = (path: string | undefined, release: (path: string) => Release): Release[] => (path === undefined ? [] : [release(path)])

// The order is the spec's teardown table. The slot comes after the clone, so no other vm up can take a slot while its clone still exists.
export const teardownPlan = (acquired: Acquired): Release[] => [
  ...when(acquired.guestTasks, {kind: 'stop-guest-tasks'}),
  ...when(acquired.clone, {kind: 'destroy-clone'}),
  ...atPath(acquired.partialCopy, path => ({kind: 'delete-partial', path})),
  ...atPath(acquired.share, path => ({kind: 'delete-share', path})),
  ...atPath(acquired.inbox, path => ({kind: 'delete-inbox', path})),
  ...(acquired.slot === undefined ? [] : [{kind: 'release-slot', slot: acquired.slot} satisfies Release]),
  ...when(acquired.lease, {kind: 'delete-lease'})
]

// The slot and the lease name the clone. When the clone cannot be destroyed, they stay, so admission keeps counting it and vm down can still find it.
export const heldByClone = (release: Release): boolean => release.kind === 'release-slot' || release.kind === 'delete-lease'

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
    case 'release-slot':
      return `release Windows slot ${release.slot} of ${vm}`
    case 'delete-lease':
      return `delete the lease of ${vm}`
    default:
      return release satisfies never
  }
}
