import {describe, expect, test} from 'bun:test'
import {describeRelease, heldByClone, NOTHING_ACQUIRED, releaseSummary, teardownPlan, type Acquired, type Release} from './teardown'

const FULL: Acquired = {
  clone: true,
  partialCopy: '/vms/pr-qa-7-win.pvm.partial-1',
  share: '/home/.cache/vm/xfer/pr-qa-7-win',
  inbox: '/tmp/pr-review-qa/pr-qa-7-win/inbox',
  fonts: '/tmp/pr-review-qa/pr-qa-7-win/fonts',
  vmDir: '/tmp/pr-review-qa/pr-qa-7-win',
  slot: 2,
  lease: true,
  guestTasks: true
}

const TABLE_ORDER: Release['kind'][] = ['stop-guest-tasks', 'destroy-clone', 'delete-partial', 'delete-share', 'delete-inbox', 'delete-fonts', 'remove-vm-dir', 'release-slot', 'delete-lease']

type Flag = 'guestTasks' | 'clone' | 'partialCopy' | 'share' | 'inbox' | 'fonts' | 'vmDir' | 'slot' | 'lease'

const FLAGS: readonly Flag[] = ['guestTasks', 'clone', 'partialCopy', 'share', 'inbox', 'fonts', 'vmDir', 'slot', 'lease']

const RELEASE_OF: Record<Flag, Release> = {
  guestTasks: {kind: 'stop-guest-tasks'},
  clone: {kind: 'destroy-clone'},
  partialCopy: {kind: 'delete-partial', path: '/vms/pr-qa-7-win.pvm.partial-1'},
  share: {kind: 'delete-share', path: '/home/.cache/vm/xfer/pr-qa-7-win'},
  inbox: {kind: 'delete-inbox', path: '/tmp/pr-review-qa/pr-qa-7-win/inbox'},
  fonts: {kind: 'delete-fonts', path: '/tmp/pr-review-qa/pr-qa-7-win/fonts'},
  vmDir: {kind: 'remove-vm-dir', path: '/tmp/pr-review-qa/pr-qa-7-win'},
  slot: {kind: 'release-slot', slot: 2},
  lease: {kind: 'delete-lease'}
}

const withFlag = (acquired: Acquired, flag: Flag): Acquired => {
  switch (flag) {
    case 'guestTasks':
    case 'clone':
    case 'lease':
      return {...acquired, [flag]: true}
    case 'partialCopy':
    case 'share':
    case 'inbox':
    case 'fonts':
    case 'vmDir':
    case 'slot':
      return {...acquired, [flag]: FULL[flag]}
    default:
      return flag satisfies never
  }
}

const subsets = (flags: readonly Flag[]): Flag[][] => flags.reduce<Flag[][]>((sets, flag) => [...sets, ...sets.map(set => [...set, flag])], [[]])

describe('teardownPlan', () => {
  test('releases nothing when nothing was acquired', () => {
    expect(teardownPlan(NOTHING_ACQUIRED)).toEqual([])
  })

  test('releases every resource in the spec table order when everything was acquired', () => {
    expect(teardownPlan(FULL).map(release => release.kind)).toEqual(TABLE_ORDER)
  })

  test('releases the slot only after the clone is destroyed', () => {
    const kinds = teardownPlan(FULL).map(release => release.kind)
    expect(kinds.indexOf('release-slot')).toBeGreaterThan(kinds.indexOf('destroy-clone'))
  })

  test('a refusal after the clone, such as the isolation check, still destroys the clone and releases the slot and the lease', () => {
    expect(teardownPlan({...NOTHING_ACQUIRED, clone: true, slot: 1, lease: true})).toEqual([{kind: 'destroy-clone'}, {kind: 'release-slot', slot: 1}, {kind: 'delete-lease'}])
  })

  test('for every subset of acquired resources, the plan has one release per resource, in table order, and no others', () => {
    const all = subsets(FLAGS)
    expect(all).toHaveLength(2 ** FLAGS.length)
    for (const set of all) {
      const acquired = set.reduce(withFlag, NOTHING_ACQUIRED)
      const expected = FLAGS.filter(flag => set.includes(flag)).map(flag => RELEASE_OF[flag])
      expect({set, plan: teardownPlan(acquired)}).toEqual({set, plan: expected})
    }
  })
})

describe('heldByClone', () => {
  test('names the fonts, the pull directory, the slot, and the lease, which must stay while the clone stays, and nothing else', () => {
    expect(teardownPlan(FULL).filter(heldByClone).map(release => release.kind)).toEqual(['delete-fonts', 'remove-vm-dir', 'release-slot', 'delete-lease'])
  })
})

describe('describeRelease', () => {
  test('names what each release frees, for a warning that starts with "could not"', () => {
    expect(teardownPlan(FULL).map(release => describeRelease('pr-qa-7-win', release))).toEqual([
      'stop the guest tasks of pr-qa-7-win',
      'delete pr-qa-7-win',
      'delete the partial copy /vms/pr-qa-7-win.pvm.partial-1',
      'delete the transfer share /home/.cache/vm/xfer/pr-qa-7-win',
      'delete the inbox /tmp/pr-review-qa/pr-qa-7-win/inbox',
      'delete the fonts /tmp/pr-review-qa/pr-qa-7-win/fonts',
      'delete the pull directory /tmp/pr-review-qa/pr-qa-7-win',
      'release Windows slot 2 of pr-qa-7-win',
      'delete the lease of pr-qa-7-win'
    ])
  })
})

describe('teardownPlan with slot 0', () => {
  test('releases slot 0, because slot 0 is a slot and not the absence of one', () => {
    expect(teardownPlan({...NOTHING_ACQUIRED, slot: 0})).toEqual([{kind: 'release-slot', slot: 0}])
  })
})

describe('releaseSummary', () => {
  test('names each thing the plan releases, in plan order, as one list', () => {
    expect(releaseSummary(teardownPlan(FULL))).toBe(
      'the guest tasks, the VM, the partial copy, the transfer share, the inbox, the fonts, the pull directory, Windows slot 2, and the lease'
    )
  })

  test('names one thing alone', () => {
    expect(releaseSummary([{kind: 'delete-lease'}])).toBe('the lease')
  })
})
