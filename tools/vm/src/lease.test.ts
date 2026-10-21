import {describe, expect, test} from 'bun:test'
import {
  baseState,
  claimVm,
  confirmStopped,
  describeVms,
  findOwner,
  formatVmList,
  occupied,
  parseLease,
  parseProcessTable,
  planReclaim,
  planRestart,
  qaVms,
  staleLeases,
  staleNotices,
  type Lease,
  type Proc,
  type Stale,
  type Vm,
  type VmRow
} from './lease'
import type {HypervisorVm} from './vm-types'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const proc = (pid: number, ppid: number, command: string, started = STARTED): Proc => ({pid, ppid, started, command})
const lease = (vm: string, pid: number, started = STARTED): Lease => ({vm, owner: {pid, started}})

describe('parseProcessTable', () => {
  test('reads pid, parent, start time, and command from ps output', () => {
    const output = [' 96832 10844 Wed Oct 14 10:00:21 2026     /bin/zsh', '10844  8218 Fri Oct  9 10:08:28 2026     claude', ''].join('\n')
    expect(parseProcessTable(output)).toEqual([
      {pid: 96832, ppid: 10844, started: 'Wed Oct 14 10:00:21 2026', command: '/bin/zsh'},
      {pid: 10844, ppid: 8218, started: 'Fri Oct 9 10:08:28 2026', command: 'claude'}
    ])
  })

  test('skips lines it cannot read', () => {
    expect(parseProcessTable('garbage\n')).toEqual([])
  })
})

describe('parseLease', () => {
  test('reads a lease file', () => {
    expect(parseLease('{"vm":"pr-qa-1","owner":{"pid":100,"started":"Wed Oct 14 10:00:21 2026"}}')).toEqual(lease('pr-qa-1', 100))
  })

  test('ignores a damaged lease, so its VM counts as unowned', () => {
    expect(parseLease('{"vm":"pr-qa-1"}')).toBeUndefined()
    expect(parseLease('not json')).toBeUndefined()
  })
})

describe('describeVms', () => {
  test('shows each VM with its owner and whether the owner still runs', () => {
    const table = [proc(100, 1, 'claude')]
    const vms: Vm[] = [{name: 'pr-qa-1', state: 'running'}, {name: 'pr-qa-2', state: 'stopped'}, {name: 'pr-qa-3', state: 'running'}]
    expect(describeVms(vms, [lease('pr-qa-1', 100), lease('pr-qa-2', 300)], table)).toEqual([
      {vm: 'pr-qa-1', state: 'running', owner: 'pid 100 (claude)', stale: undefined},
      {vm: 'pr-qa-2', state: 'stopped', owner: 'pid 300 (exited)', stale: undefined},
      {vm: 'pr-qa-3', state: 'running', owner: 'unknown', stale: undefined}
    ])
  })

  test('marks an occupied VM whose owner exited as stale', () => {
    expect(describeVms([{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 300)], [])).toEqual([
      {vm: 'pr-qa-1', state: 'running', owner: 'pid 300 (exited)', stale: {vm: 'pr-qa-1', ownerPid: 300, state: 'running'}}
    ])
  })

  test('shows the state the hypervisor reports, not only running or stopped', () => {
    const vms: Vm[] = [{name: 'pr-qa-1', state: 'suspended'}, {name: 'pr-qa-2', state: 'transitioning'}]
    expect(describeVms(vms, [], []).map(row => row.state)).toEqual(['suspended', 'transitioning'])
  })
})

describe('occupied', () => {
  test('is false only for a stopped VM', () => {
    const states = ['stopped', 'running', 'suspended', 'paused', 'transitioning', 'missing'] as const
    expect(states.filter(state => !occupied(state))).toEqual(['stopped'])
  })
})

describe('findOwner', () => {
  const table = [proc(300, 200, '/bin/zsh'), proc(200, 100, '/bin/zsh'), proc(100, 50, 'claude'), proc(50, 1, 'tmux'), proc(77, 1, '/bin/zsh')]

  test('is the nearest claude session above the caller', () => {
    expect(findOwner(table, 300)).toEqual({pid: 100, started: STARTED})
  })

  test('is the process the caller names, such as a scheduler', () => {
    expect(findOwner(table, 300, 77)).toEqual({pid: 77, started: STARTED})
  })

  test('is unknown when no claude session is above the caller', () => {
    expect(findOwner([proc(300, 1, '/bin/zsh')], 300)).toBeUndefined()
  })

  test('is unknown when the named process is not running', () => {
    expect(findOwner(table, 300, 999)).toBeUndefined()
  })

  test('stops at a parent loop', () => {
    expect(findOwner([proc(1, 2, 'zsh'), proc(2, 1, 'zsh')], 1)).toBeUndefined()
  })
})

describe('planReclaim', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude', 'Thu Oct 15 08:00:00 2026')]

  test('keeps a VM whose owner is still running', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 100)], table)).toEqual([])
  })

  test('reclaims a stopped VM whose owner exited', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'stopped'}], [lease('pr-qa-1', 300)], table)).toEqual([
      {vm: 'pr-qa-1', reason: 'its owner, pid 300, exited'}
    ])
  })

  test('reclaims a stopped VM whose owner pid now belongs to another process', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'stopped'}], [lease('pr-qa-1', 200)], table)).toEqual([
      {vm: 'pr-qa-1', reason: 'its owner, pid 200, exited'}
    ])
  })

  test('keeps an occupied VM whose owner exited, because a resumed session gets a new pid and still uses it', () => {
    for (const state of ['running', 'suspended', 'paused', 'transitioning'] as const) expect(planReclaim([{name: 'pr-qa-1', state}], [lease('pr-qa-1', 300)], table)).toEqual([])
  })

  test('keeps a running VM with no lease, because its owner is unknown', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'running'}], [], table)).toEqual([])
  })

  test('reclaims a stopped VM with no lease, because nothing can use it', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'stopped'}], [], table)).toEqual([{vm: 'pr-qa-1', reason: 'it is stopped and has no lease'}])
  })

  test('keeps a stopped VM whose owner is still running, because the owner may be cloning it', () => {
    expect(planReclaim([{name: 'pr-qa-1', state: 'stopped'}], [lease('pr-qa-1', 100)], table)).toEqual([])
  })
})

describe('staleLeases', () => {
  const table = [proc(100, 1, 'claude')]

  test('flags each occupied VM whose owner exited, with the owner pid and the VM state', () => {
    const vms: Vm[] = [
      {name: 'pr-qa-1', state: 'running'},
      {name: 'pr-qa-2', state: 'suspended'},
      {name: 'pr-qa-3', state: 'transitioning'}
    ]
    expect(staleLeases(vms, [lease('pr-qa-1', 300), lease('pr-qa-2', 301), lease('pr-qa-3', 302)], table)).toEqual([
      {vm: 'pr-qa-1', ownerPid: 300, state: 'running'},
      {vm: 'pr-qa-2', ownerPid: 301, state: 'suspended'},
      {vm: 'pr-qa-3', ownerPid: 302, state: 'transitioning'}
    ])
  })

  test('does not flag a stopped VM whose owner exited, because up reclaims it', () => {
    expect(staleLeases([{name: 'pr-qa-1', state: 'stopped'}], [lease('pr-qa-1', 300)], table)).toEqual([])
  })

  test('does not flag a VM whose owner still runs, or a VM with no lease', () => {
    const vms: Vm[] = [{name: 'pr-qa-1', state: 'running'}, {name: 'pr-qa-2', state: 'running'}]
    expect(staleLeases(vms, [lease('pr-qa-1', 100)], table)).toEqual([])
  })
})

describe('staleNotices', () => {
  const stale: Stale[] = [
    {vm: 'pr-qa-1', ownerPid: 300, state: 'running'},
    {vm: 'pr-qa-2', ownerPid: 301, state: 'suspended'}
  ]

  test('names each stale VM, one line each, with the fact the stale refusal states', () => {
    expect(staleNotices(stale)).toEqual([
      'pr-qa-1 is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1',
      'pr-qa-2 is suspended and its owner, pid 301, exited. vm up leaves it alone. If nothing uses it, run vm down 2'
    ])
  })

  test('is empty when nothing is stale', () => {
    expect(staleNotices([])).toEqual([])
  })
})

describe('formatVmList', () => {
  test('aligns the columns and marks each stale lease', () => {
    const rows: VmRow[] = [
      {vm: 'pr-qa-1', state: 'running', owner: 'pid 300 (exited)', stale: {vm: 'pr-qa-1', ownerPid: 300, state: 'running'}},
      {vm: 'pr-qa-22', state: 'stopped', owner: 'pid 100 (claude)', stale: undefined}
    ]
    expect(formatVmList(rows)).toEqual(['pr-qa-1   running  owner pid 300 (exited)  stale (owner 300 exited)', 'pr-qa-22  stopped  owner pid 100 (claude)'])
  })

  test('says so when there are no QA VMs', () => {
    expect(formatVmList([])).toEqual(['no QA VMs'])
  })
})

describe('claimVm', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('allows a VM that does not exist', () => {
    expect(claimVm('pr-qa-1', [], [], table, self)).toEqual({ok: true})
  })

  test('allows the same owner to recreate its own VM', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 100)], table, self)).toEqual({ok: true})
  })

  test('refuses a VM another running session owns', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 200)], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1 belongs to pid 200, which is still running'
    })
  })

  test('refuses a running VM with no lease, because its owner is unknown', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1 is running and has no lease, so its owner is unknown. If nothing uses it, run vm down 1, then vm up'
    })
  })

  test('refuses a suspended VM with no lease and names its real state', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'suspended'}], [], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1 is suspended and has no lease, so its owner is unknown. If nothing uses it, run vm down 1, then vm up'
    })
  })

  test('allows a stopped VM whose owner exited', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'stopped'}], [lease('pr-qa-1', 300)], table, self)).toEqual({ok: true})
  })

  test('refuses an occupied VM whose owner exited as stale, because a resumed session can still use it', () => {
    for (const state of ['running', 'suspended', 'paused', 'transitioning'] as const)
      expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state}], [lease('pr-qa-1', 300)], table, self)).toEqual({
        ok: false,
        refusal: 'stale',
        reason: `pr-qa-1 is ${state} and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1, then vm up`
      })
  })

  test('refuses another session even when the caller has no known owner', () => {
    expect(claimVm('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 200)], table, undefined).ok).toBe(false)
  })
})

describe('planRestart', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('names a VM that does not exist', () => {
    expect(planRestart('pr-qa-1', [], [], table, self)).toEqual({kind: 'missing'})
  })

  test('restarts the caller\'s own running VM', () => {
    expect(planRestart('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 100)], table, self)).toEqual({kind: 'restart'})
  })

  test('restarts a stopped VM with no lease', () => {
    expect(planRestart('pr-qa-1', [{name: 'pr-qa-1', state: 'stopped'}], [], table, self)).toEqual({kind: 'restart'})
  })

  test('refuses a VM another live session owns, the same rule up uses', () => {
    expect(planRestart('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 200)], table, self)).toEqual({
      kind: 'refused',
      reason: 'pr-qa-1 belongs to pid 200, which is still running'
    })
  })

  test('restarts an occupied VM whose owner exited, because restart deletes nothing and a resumed session needs it', () => {
    expect(planRestart('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [lease('pr-qa-1', 300)], table, self)).toEqual({kind: 'restart'})
  })

  test('refuses a running VM with no lease, because its owner is unknown', () => {
    expect(planRestart('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], [], table, self).kind).toBe('refused')
  })
})

describe('confirmStopped', () => {
  test('accepts a VM that tart list shows stopped, whatever tart stop returned', () => {
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'stopped'}], {ok: true})).toEqual({ok: true})
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'stopped'}], {ok: false, detail: 'VM is not running'})).toEqual({ok: true})
  })

  test('refuses a VM that is still running after tart stop, and names the stop error', () => {
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], {ok: false, detail: 'timed out\n'})).toEqual({
      ok: false,
      reason: 'pr-qa-1 is still running after tart stop: timed out'
    })
  })

  test('refuses a VM that tart stop left suspended, and names its real state', () => {
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'suspended'}], {ok: true})).toEqual({
      ok: false,
      reason: 'pr-qa-1 is still suspended after tart stop'
    })
  })

  test('refuses a VM that is still running even when tart stop exited 0', () => {
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], {ok: true})).toEqual({
      ok: false,
      reason: 'pr-qa-1 is still running after tart stop'
    })
  })

  test('refuses a VM that tart list no longer shows', () => {
    expect(confirmStopped('pr-qa-1', [], {ok: true})).toEqual({ok: false, reason: 'pr-qa-1 disappeared during tart stop'})
  })
})

describe('qaVms', () => {
  test('keeps only per-PR QA VMs with the state the hypervisor reports', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1165', state: 'stopped'},
      {name: 'pr-qa-64420', state: 'running'},
      {name: 'pr-qa-7', state: 'suspended'},
      {name: 'pr-qa-base', state: 'stopped'},
      {name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', state: 'stopped'}
    ]
    expect(qaVms(vms)).toEqual([
      {name: 'pr-qa-1165', state: 'stopped'},
      {name: 'pr-qa-64420', state: 'running'},
      {name: 'pr-qa-7', state: 'suspended'}
    ])
  })

  test('returns nothing for an empty list', () => {
    expect(qaVms([])).toEqual([])
  })

  test('never offers a suspended, paused, or transitioning VM without a lease for reclaim', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1', state: 'suspended'},
      {name: 'pr-qa-2', state: 'transitioning'},
      {name: 'pr-qa-3', state: 'paused'},
      {name: 'pr-qa-4', state: 'stopped'}
    ]
    expect(planReclaim(qaVms(vms), [], [])).toEqual([{vm: 'pr-qa-4', reason: 'it is stopped and has no lease'}])
  })
})

describe('baseState', () => {
  test('is stopped only when the base is exactly stopped', () => {
    expect(baseState([{name: 'pr-qa-base', state: 'stopped'}], 'pr-qa-base')).toBe('stopped')
  })

  test('treats a suspended, running, paused, or transitioning base as running, so up refuses it', () => {
    for (const state of ['suspended', 'running', 'paused', 'transitioning'] as const) expect(baseState([{name: 'pr-qa-base', state}], 'pr-qa-base')).toBe('running')
  })

  test('is missing when no VM has the base name', () => {
    expect(baseState([{name: 'pr-qa-1', state: 'stopped'}], 'pr-qa-base')).toBe('missing')
  })
})

describe('current-form VM names', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}
  const name = 'pr-qa-7-mac'

  test('qaVms keeps a current name next to a legacy name and drops other platforms and bases', () => {
    const vms: HypervisorVm[] = [
      {name: name, state: 'running'},
      {name: 'pr-qa-8', state: 'stopped'},
      {name: 'pr-qa-9-linux', state: 'stopped'},
      {name: 'pr-qa-base-mac', state: 'stopped'}
    ]
    expect(qaVms(vms)).toEqual([
      {name: name, state: 'running'},
      {name: 'pr-qa-8', state: 'stopped'}
    ])
  })

  test('parseLease reads a lease for a current name', () => {
    expect(parseLease(`{"vm":"${name}","owner":{"pid":100,"started":"${STARTED}"}}`)).toEqual(lease(name, 100))
  })

  test('claimVm refuses a current-name VM another running session owns', () => {
    const claim = claimVm(name, qaVms([{name, state: 'running'}]), [lease(name, 200)], table, self)
    expect(claim.ok).toBe(false)
  })

  test('planRestart finds a current-name VM', () => {
    expect(planRestart(name, qaVms([{name, state: 'running'}]), [lease(name, 100)], table, self)).toEqual({kind: 'restart'})
  })

  test('planReclaim reclaims a stopped current-name VM whose owner exited', () => {
    expect(planReclaim(qaVms([{name, state: 'stopped'}]), [lease(name, 300)], table)).toEqual([{vm: name, reason: 'its owner, pid 300, exited'}])
  })

  test('staleLeases flags an occupied current-name VM whose owner exited', () => {
    expect(staleLeases(qaVms([{name, state: 'running'}]), [lease(name, 300)], table)).toEqual([{vm: name, ownerPid: 300, state: 'running'}])
  })

  test('describeVms lists a current-name VM with its owner', () => {
    const rows = describeVms(qaVms([{name, state: 'running'}]), [lease(name, 100)], table)
    expect(rows.map(row => row.vm)).toEqual([name])
    expect(rows[0]?.owner).not.toBe('')
  })

  test('stale and restart hints name the PR, not the full VM name', () => {
    const notices = staleNotices(staleLeases(qaVms([{name, state: 'running'}]), [lease(name, 300)], table))
    expect(notices.join('\n')).toContain('vm down 7')
  })
})
