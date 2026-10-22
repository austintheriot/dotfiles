import {describe, expect, test} from 'bun:test'
import {z} from 'zod'
import type {Slot} from './admission'
import {
  bareVmLeftBehind,
  baseState,
  checkOwner,
  claimVm,
  confirmStopped,
  describeVms,
  findOwner,
  formatVmList,
  leaseId,
  legacyLeasesToRelease,
  listRows,
  occupied,
  parseLease,
  parseProcessTable,
  renderList,
  planAbandoned,
  planReclaim,
  checkVmOwner,
  parseStoredLease,
  planRestart,
  qaVms,
  resolveVm,
  restartLease,
  shouldRelease,
  shouldReleaseLegacy,
  staleLeases,
  staleNotices,
  type Audio,
  type Lease,
  type ListRow,
  type Proc,
  type Stale,
  type StoredLease,
  type VmRow
} from './lease'
import {vmName, type VmId} from './naming'
import type {HypervisorVm} from './vm-types'

const STARTED = 'Wed Oct 14 10:00:21 2026'
const BOOTED_AUDIO: Audio = {mic: 'loopback', access: 'granted'}
const proc = (pid: number, ppid: number, command: string, started = STARTED): Proc => ({pid, ppid, started, command})
const mac = (pr: number): VmId => ({pr, platform: 'mac'})
const raw = (pr: number, pid: number, started = STARTED): Lease => ({version: 2, platform: 'mac', pr, owner: {pid, started}, audio: BOOTED_AUDIO})
const rawOwnerless = (pr: number): Lease => ({version: 2, platform: 'mac', pr, audio: BOOTED_AUDIO})
const stored = (lease: Lease): StoredLease => ({file: `${vmName(leaseId(lease))}.json`, id: leaseId(lease), kind: 'known', lease})
const lease = (pr: number, pid: number, started = STARTED): StoredLease => stored(raw(pr, pid, started))
const ownerless = (pr: number): StoredLease => stored(rawOwnerless(pr))

const parsedFile = (file: string, text: string): StoredLease => {
  const parsed = parseStoredLease(file, text)
  if (parsed === undefined) throw new Error(`the lease file ${file} did not parse`)
  return parsed
}
const v1Lease = (vm: string, pid: number): StoredLease => parsedFile(`${vm}.json`, JSON.stringify({vm, owner: {pid, started: STARTED}}))
const newerLease = (vm: string, version = 3): StoredLease => parsedFile(`${vm}.json`, JSON.stringify({version, platform: 'mac', pr: 12, holder: 'future'}))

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
  test('reads a v1 lease as a mac lease with the audio a VM booted by v1 code has', () => {
    expect(parseLease(`{"vm":"pr-qa-12","owner":{"pid":100,"started":"${STARTED}"}}`)).toStrictEqual(raw(12, 100))
  })

  test('reads a v1 lease that names a current mac VM', () => {
    expect(parseLease(`{"vm":"pr-qa-7-mac","owner":{"pid":100,"started":"${STARTED}"}}`)).toStrictEqual(raw(7, 100))
  })

  test('rejects a v1 lease for a win VM, because it has no slot', () => {
    expect(parseLease(`{"vm":"pr-qa-7-win","owner":{"pid":100,"started":"${STARTED}"}}`)).toBeUndefined()
  })

  test('reads a v2 mac lease', () => {
    const text = `{"version":2,"platform":"mac","pr":12,"owner":{"pid":100,"started":"${STARTED}"},"audio":{"mic":"host","access":"prompt"}}`
    expect(parseLease(text)).toStrictEqual({version: 2, platform: 'mac', pr: 12, owner: {pid: 100, started: STARTED}, audio: {mic: 'host', access: 'prompt'}})
  })

  test('reads a v2 mac lease with no owner', () => {
    expect(parseLease('{"version":2,"platform":"mac","pr":12,"audio":{"mic":"none","access":"prompt"}}')).toStrictEqual({
      version: 2,
      platform: 'mac',
      pr: 12,
      audio: {mic: 'none', access: 'prompt'}
    })
  })

  test('reads a v2 win lease with slot 1', () => {
    const text = `{"version":2,"platform":"win","pr":12,"slot":1,"owner":{"pid":100,"started":"${STARTED}"},"audio":{"mic":"loopback","access":"granted"}}`
    expect(parseLease(text)).toStrictEqual({version: 2, platform: 'win', pr: 12, slot: 1, owner: {pid: 100, started: STARTED}, audio: BOOTED_AUDIO})
  })

  test('rejects a v2 win lease without a slot', () => {
    expect(parseLease('{"version":2,"platform":"win","pr":12,"audio":{"mic":"loopback","access":"granted"}}')).toBeUndefined()
  })

  test('rejects an unknown version, even when the file also has v1 fields', () => {
    expect(parseLease('{"version":3,"platform":"mac","pr":12,"audio":{"mic":"loopback","access":"granted"}}')).toBeUndefined()
    expect(parseLease(`{"version":3,"vm":"pr-qa-12","owner":{"pid":100,"started":"${STARTED}"}}`)).toBeUndefined()
  })

  test('rejects a PR that is not a safe integer', () => {
    expect(parseLease('{"version":2,"platform":"mac","pr":12345678901234567,"audio":{"mic":"loopback","access":"granted"}}')).toBeUndefined()
  })

  test('ignores a damaged lease, so its VM counts as unowned', () => {
    expect(parseLease('{"vm":"pr-qa-1"}')).toBeUndefined()
    expect(parseLease('not json')).toBeUndefined()
  })
})

describe('leaseId', () => {
  test('gives a v1 lease and a v2 win lease for the same PR two distinct VM ids', () => {
    const win: Lease = {version: 2, platform: 'win', pr: 12, slot: 1, audio: BOOTED_AUDIO}
    const v1 = parseLease(`{"vm":"pr-qa-12","owner":{"pid":100,"started":"${STARTED}"}}`)
    expect(v1).toBeDefined()
    expect([v1!, win].map(leaseId)).toEqual([
      {pr: 12, platform: 'mac'},
      {pr: 12, platform: 'win'}
    ])
  })
})

describe('checkOwner', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('allows the owner the lease names', () => {
    expect(checkOwner(raw(1, 100), self, table)).toEqual({ok: true})
  })

  test('refuses a caller when a different live session holds the lease, and names the holder pid', () => {
    expect(checkOwner(raw(1, 200), self, table)).toEqual({ok: false, reason: 'pr-qa-1-mac belongs to pid 200, which is still running'})
  })

  test('allows a caller when the holder exited, because a resumed session gets a new pid', () => {
    expect(checkOwner(raw(1, 300), self, table)).toEqual({ok: true})
  })

  test('allows a caller with no known owner on a lease with no owner', () => {
    expect(checkOwner(rawOwnerless(1), undefined, table)).toEqual({ok: true})
  })

  test('refuses a caller with no known owner on a lease a live session holds', () => {
    expect(checkOwner(raw(1, 200), undefined, table)).toEqual({ok: false, reason: 'pr-qa-1-mac belongs to pid 200, which is still running'})
  })

  test('allows any caller when there is no lease', () => {
    expect(checkOwner(undefined, undefined, table)).toEqual({ok: true})
  })
})

describe('describeVms', () => {
  test('shows each VM with its owner and whether the owner still runs', () => {
    const table = [proc(100, 1, 'claude')]
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1-mac', state: 'running'},
      {name: 'pr-qa-2-mac', state: 'stopped'},
      {name: 'pr-qa-3-mac', state: 'running'}
    ]
    expect(describeVms(vms, [lease(1, 100), lease(2, 300)], [], table)).toEqual([
      {vm: 'pr-qa-1-mac', platform: 'mac', state: 'running', owner: 'pid 100 (claude)', stale: undefined, audio: BOOTED_AUDIO},
      {vm: 'pr-qa-2-mac', platform: 'mac', state: 'stopped', owner: 'pid 300 (exited)', stale: undefined, audio: BOOTED_AUDIO},
      {vm: 'pr-qa-3-mac', platform: 'mac', state: 'running', owner: 'unknown', stale: undefined}
    ])
  })

  test('marks an occupied VM whose owner exited as stale', () => {
    expect(describeVms([{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 300)], [], [])).toEqual([
      {vm: 'pr-qa-1-mac', platform: 'mac', state: 'running', owner: 'pid 300 (exited)', stale: {vm: 'pr-qa-1-mac', ownerPid: 300, state: 'running'}, audio: BOOTED_AUDIO}
    ])
  })

  test('shows the state the hypervisor reports, not only running or stopped', () => {
    const vms: HypervisorVm[] = [{name: 'pr-qa-1-mac', state: 'suspended'}, {name: 'pr-qa-2-mac', state: 'transitioning'}]
    expect(describeVms(vms, [], [], []).map(row => row.state)).toEqual(['suspended', 'transitioning'])
  })

  test('lists only QA VMs', () => {
    const vms: HypervisorVm[] = [{name: 'pr-qa-1-mac', state: 'running'}, {name: 'pr-qa-base-mac', state: 'stopped'}]
    expect(describeVms(vms, [], [], []).map(row => row.vm)).toEqual(['pr-qa-1-mac'])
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

const reservation = (pr: number, owner: number | undefined, admitter: number): StoredLease =>
  stored({version: 2, platform: 'mac', pr, audio: BOOTED_AUDIO, admitter: {pid: admitter, started: STARTED}, ...(owner === undefined ? {} : {owner: {pid: owner, started: STARTED}})})

describe('the admitter of a lease', () => {
  test('parseLease keeps the vm up process that wrote a reservation', () => {
    const text = JSON.stringify({version: 2, platform: 'mac', pr: 4, audio: BOOTED_AUDIO, owner: {pid: 100, started: STARTED}, admitter: {pid: 500, started: STARTED}})
    expect(parseLease(text)).toEqual({version: 2, platform: 'mac', pr: 4, audio: BOOTED_AUDIO, owner: {pid: 100, started: STARTED}, admitter: {pid: 500, started: STARTED}})
  })

  test('restartLease drops the admitter, because a restarted VM is no longer a reservation', () => {
    expect(restartLease(mac(4), [reservation(4, 100, 500)], {pid: 100, started: STARTED}, {platform: 'mac', pr: 4, audio: BOOTED_AUDIO})).toEqual(raw(4, 100))
  })
})

describe('planAbandoned', () => {
  const table = [proc(100, 1, 'claude'), proc(500, 100, 'bun')]

  test('keeps a reservation whose vm up still runs', () => {
    expect(planAbandoned([reservation(4, 100, 500)], table)).toEqual([])
  })

  test('keeps a reservation whose vm up exited while its owner runs, because the owner can still use the VM', () => {
    expect(planAbandoned([reservation(4, 100, 600)], table)).toEqual([])
  })

  test('abandons a reservation whose vm up and owner both exited', () => {
    expect(planAbandoned([reservation(4, 700, 600)], table)).toEqual([{vm: 'pr-qa-4-mac', id: mac(4), reason: 'its vm up, pid 600, exited before the VM was ready'}])
  })

  test('abandons an ownerless reservation whose vm up exited', () => {
    expect(planAbandoned([reservation(4, undefined, 600)], table)).toEqual([{vm: 'pr-qa-4-mac', id: mac(4), reason: 'its vm up, pid 600, exited before the VM was ready'}])
  })

  test('ignores a lease with no admitter, because vm up finished it', () => {
    expect(planAbandoned([lease(4, 300), ownerless(5)], table)).toEqual([])
  })
})

describe('planReclaim', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude', 'Thu Oct 15 08:00:00 2026')]

  test('keeps a VM whose owner is still running', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 100)], table)).toEqual([])
  })

  test('reclaims a stopped VM whose owner exited, and names its VM id', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'stopped'}], [lease(1, 300)], table)).toEqual([
      {vm: 'pr-qa-1-mac', id: mac(1), reason: 'its owner, pid 300, exited'}
    ])
  })

  test('reclaims a stopped VM whose owner pid now belongs to another process', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'stopped'}], [lease(1, 200)], table)).toEqual([
      {vm: 'pr-qa-1-mac', id: mac(1), reason: 'its owner, pid 200, exited'}
    ])
  })

  test('keeps an occupied VM whose owner exited, because a resumed session gets a new pid and still uses it', () => {
    for (const state of ['running', 'suspended', 'paused', 'transitioning'] as const) expect(planReclaim([{name: 'pr-qa-1-mac', state}], [lease(1, 300)], table)).toEqual([])
  })

  test('keeps a running VM with no lease, because its owner is unknown', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'running'}], [], table)).toEqual([])
  })

  test('reclaims a stopped VM with no lease, because nothing can use it', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'stopped'}], [], table)).toEqual([{vm: 'pr-qa-1-mac', id: mac(1), reason: 'it is stopped and has no lease'}])
  })

  test('reclaims a stopped VM whose lease names no owner', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'stopped'}], [ownerless(1)], table)).toEqual([
      {vm: 'pr-qa-1-mac', id: mac(1), reason: 'it is stopped and its lease names no owner'}
    ])
  })

  test('keeps a stopped VM whose owner is still running, because the owner may be cloning it', () => {
    expect(planReclaim([{name: 'pr-qa-1-mac', state: 'stopped'}], [lease(1, 100)], table)).toEqual([])
  })

  test('does not touch a bare running legacy VM whose v1 lease owner is alive', () => {
    expect(planReclaim([{name: 'pr-qa-12', state: 'running'}], [v1Lease('pr-qa-12', 100)], table)).toEqual([])
  })

  test('does not touch a stopped legacy VM whose v1 lease owner is alive', () => {
    expect(planReclaim([{name: 'pr-qa-12', state: 'stopped'}], [v1Lease('pr-qa-12', 100)], table)).toEqual([])
  })

  test('keeps a stopped VM while another VM with the same VM id is occupied, because they share one lease', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-12', state: 'stopped'},
      {name: 'pr-qa-12-mac', state: 'running'}
    ]
    expect(planReclaim(vms, [lease(12, 300)], table)).toEqual([])
  })

  test('uses a live lease for the VM id over an exited one', () => {
    expect(planReclaim([{name: 'pr-qa-12', state: 'stopped'}], [lease(12, 300), v1Lease('pr-qa-12', 100)], table)).toEqual([])
  })
})

describe('staleLeases', () => {
  const table = [proc(100, 1, 'claude')]

  test('flags each occupied VM whose owner exited, with the owner pid and the VM state', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1-mac', state: 'running'},
      {name: 'pr-qa-2-mac', state: 'suspended'},
      {name: 'pr-qa-3-mac', state: 'transitioning'}
    ]
    expect(staleLeases(vms, [lease(1, 300), lease(2, 301), lease(3, 302)], table)).toEqual([
      {vm: 'pr-qa-1-mac', ownerPid: 300, state: 'running'},
      {vm: 'pr-qa-2-mac', ownerPid: 301, state: 'suspended'},
      {vm: 'pr-qa-3-mac', ownerPid: 302, state: 'transitioning'}
    ])
  })

  test('does not flag a stopped VM whose owner exited, because up reclaims it', () => {
    expect(staleLeases([{name: 'pr-qa-1-mac', state: 'stopped'}], [lease(1, 300)], table)).toEqual([])
  })

  test('does not flag a VM whose owner still runs, or a VM with no lease', () => {
    const vms: HypervisorVm[] = [{name: 'pr-qa-1-mac', state: 'running'}, {name: 'pr-qa-2-mac', state: 'running'}]
    expect(staleLeases(vms, [lease(1, 100)], table)).toEqual([])
  })
})

describe('staleNotices', () => {
  const stale: Stale[] = [
    {vm: 'pr-qa-1-mac', ownerPid: 300, state: 'running'},
    {vm: 'pr-qa-2-mac', ownerPid: 301, state: 'suspended'}
  ]

  test('names each stale VM, one line each, with the fact the stale refusal states', () => {
    expect(staleNotices(stale)).toEqual([
      'pr-qa-1-mac is running and its owner, pid 300, exited. vm up leaves it alone. If nothing uses it, run vm down 1 mac',
      'pr-qa-2-mac is suspended and its owner, pid 301, exited. vm up leaves it alone. If nothing uses it, run vm down 2 mac'
    ])
  })

  test('is empty when nothing is stale', () => {
    expect(staleNotices([])).toEqual([])
  })
})

describe('formatVmList', () => {
  test('aligns the columns and adds platform, slot, and audio', () => {
    const rows: VmRow[] = [
      {vm: 'pr-qa-1-mac', platform: 'mac', state: 'running', owner: 'pid 300 (exited)', stale: {vm: 'pr-qa-1-mac', ownerPid: 300, state: 'running'}, audio: BOOTED_AUDIO},
      {vm: 'pr-qa-22-win', platform: 'win', state: 'stopped', owner: 'pid 100 (claude)', stale: undefined, slot: 2, audio: {mic: 'none', access: 'prompt'}},
      {vm: 'pr-qa-3-mac', platform: 'mac', state: 'stopped', owner: 'unknown', stale: undefined}
    ]
    expect(formatVmList(rows)).toEqual([
      'pr-qa-1-mac   mac  running  slot -  audio loopback/granted  owner pid 300 (exited)  stale (owner 300 exited)',
      'pr-qa-22-win  win  stopped  slot 2  audio none/prompt       owner pid 100 (claude)',
      'pr-qa-3-mac   mac  stopped  slot -  audio -                 owner unknown'
    ])
  })

  test('says so when there are no QA VMs', () => {
    expect(formatVmList([])).toEqual(['no QA VMs'])
  })
})

describe('listRows', () => {
  const table = [proc(100, 1, 'claude')]
  const winLease = (pr: number, slot: number, pid: number): StoredLease => stored({version: 2, platform: 'win', pr, slot, owner: {pid, started: STARTED}, audio: {mic: 'none', access: 'prompt'}})

  test('gives a mac row and a win row for one PR, sorted by name', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-12-win', state: 'stopped'},
      {name: 'pr-qa-12-mac', state: 'running'}
    ]
    expect(listRows(vms, [winLease(12, 2, 300), lease(12, 100)], [], table)).toEqual([
      {name: 'pr-qa-12-mac', platform: 'mac', pr: 12, state: 'running', lease: 'owned', audio: BOOTED_AUDIO, owner: {pid: 100, alive: true}},
      {name: 'pr-qa-12-win', platform: 'win', pr: 12, state: 'stopped', lease: 'owned', slot: 2, audio: {mic: 'none', access: 'prompt'}, owner: {pid: 300, alive: false}}
    ])
  })

  test('shows no owner and no audio for a VM with no lease', () => {
    expect(listRows([{name: 'pr-qa-5-mac', state: 'stopped'}], [], [], table)).toEqual([{name: 'pr-qa-5-mac', platform: 'mac', pr: 5, state: 'stopped', lease: 'none'}])
  })

  test('tells a lease that names no owner from no lease and from a lease this vm cannot read', () => {
    const vms: HypervisorVm[] = [{name: 'pr-qa-5-mac', state: 'running'}, {name: 'pr-qa-6-mac', state: 'running'}, {name: 'pr-qa-12-mac', state: 'running'}]
    const rows = listRows(vms, [ownerless(5), newerLease('pr-qa-12-mac')], [], table)
    expect(rows.map(row => [row.name, row.lease, row.owner])).toEqual([
      ['pr-qa-5-mac', 'ownerless', undefined],
      ['pr-qa-6-mac', 'none', undefined],
      ['pr-qa-12-mac', 'unknown', undefined]
    ])
  })

  test('sorts by PR number, then platform, so PR 9 comes before PR 10', () => {
    const vms: HypervisorVm[] = ['pr-qa-10-mac', 'pr-qa-9-win', 'pr-qa-9-mac'].map(name => ({name, state: 'stopped'}))
    expect(listRows(vms, [], [], table).map(row => row.name)).toEqual(['pr-qa-9-mac', 'pr-qa-9-win', 'pr-qa-10-mac'])
  })

  test('takes the slot of a win VM from its slot record when no lease names one', () => {
    const slots: Slot[] = [{slot: 3, vm: 'pr-qa-9-win'}]
    expect(listRows([{name: 'pr-qa-9-win', state: 'running'}], [], slots, table)).toEqual([{name: 'pr-qa-9-win', platform: 'win', pr: 9, state: 'running', lease: 'none', slot: 3}])
  })

  test('shows a bare VM and its v1 lease as a mac row with the audio of the installed vm', () => {
    expect(listRows([{name: 'pr-qa-7', state: 'running'}], [v1Lease('pr-qa-7', 100)], [], table)).toEqual([
      {name: 'pr-qa-7', platform: 'mac', pr: 7, state: 'running', lease: 'owned', audio: BOOTED_AUDIO, owner: {pid: 100, alive: true}}
    ])
  })

  test('lists only QA VMs', () => {
    expect(listRows([{name: 'pr-qa-base-mac', state: 'stopped'}, {name: 'other', state: 'running'}], [], [], table)).toEqual([])
  })

  test('prints rows that parse with the documented JSON schema', () => {
    const Row = z.object({
      name: z.string(),
      platform: z.enum(['mac', 'win']),
      pr: z.number().int().positive(),
      state: z.enum(['stopped', 'running', 'suspended', 'paused', 'transitioning', 'missing']),
      lease: z.enum(['none', 'owned', 'ownerless', 'unknown']),
      slot: z.number().int().positive().optional(),
      audio: z.object({mic: z.enum(['none', 'loopback', 'host']), access: z.enum(['prompt', 'granted'])}).strict().optional(),
      owner: z.object({pid: z.number().int().positive(), alive: z.boolean()}).strict().optional()
    }).strict()
    const vms: HypervisorVm[] = [{name: 'pr-qa-12-mac', state: 'running'}, {name: 'pr-qa-12-win', state: 'stopped'}, {name: 'pr-qa-13-mac', state: 'stopped'}]
    const rows: ListRow[] = listRows(vms, [lease(12, 100), winLease(12, 1, 100)], [], table)
    const printed = JSON.parse(JSON.stringify({data: rows}))
    expect(z.object({data: z.array(Row)}).strict().safeParse(printed).success).toBe(true)
  })
})

describe('claimVm', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('allows a VM that does not exist', () => {
    expect(claimVm(mac(1), [], [], table, self)).toEqual({ok: true})
  })

  test('allows the same owner to recreate its own VM', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 100)], table, self)).toEqual({ok: true})
  })

  test('refuses a VM another running session owns', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 200)], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1-mac belongs to pid 200, which is still running'
    })
  })

  test('refuses a running VM with no lease, because its owner is unknown', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1-mac is running and has no lease, so its owner is unknown. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>'
    })
  })

  test('refuses a running VM whose lease names no owner, because its owner is unknown', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [ownerless(1)], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1-mac is running and its lease names no owner, so its owner is unknown. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>'
    })
  })

  test('refuses a suspended VM with no lease and names its real state', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'suspended'}], [], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-1-mac is suspended and has no lease, so its owner is unknown. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>'
    })
  })

  test('allows a stopped VM whose owner exited', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'stopped'}], [lease(1, 300)], table, self)).toEqual({ok: true})
  })

  test('refuses an occupied VM whose owner exited as stale, because a resumed session can still use it', () => {
    for (const state of ['running', 'suspended', 'paused', 'transitioning'] as const)
      expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state}], [lease(1, 300)], table, self)).toEqual({
        ok: false,
        refusal: 'stale',
        reason: `pr-qa-1-mac is ${state} and its owner, pid 300, exited. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down 1 mac, then vm up 1 mac <worktree>`
      })
  })

  test('refuses another session even when the caller has no known owner', () => {
    expect(claimVm(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 200)], table, undefined).ok).toBe(false)
  })

  test('matches a legacy v1 lease to the claim for the mac VM id of its PR', () => {
    expect(claimVm(mac(12), [{name: 'pr-qa-12-mac', state: 'running'}], [v1Lease('pr-qa-12', 200)], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-12 belongs to pid 200, which is still running'
    })
  })

  test('ignores a running legacy VM with no lease, because up replaces only the current name', () => {
    expect(claimVm(mac(12), [{name: 'pr-qa-12', state: 'running'}], [], table, self)).toEqual({ok: true})
  })

  test('refuses a VM id another live session holds before its VM exists, because up takes the lease before it clones', () => {
    expect(claimVm(mac(12), [], [lease(12, 200)], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-12-mac belongs to pid 200, which is still running'
    })
  })

  test('ignores a VM of the same PR on another platform', () => {
    expect(claimVm(mac(12), [{name: 'pr-qa-12-win', state: 'running'}], [], table, self)).toEqual({ok: true})
  })
})

describe('planRestart', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('names a VM that does not exist', () => {
    expect(planRestart(mac(1), [], [], table, self)).toEqual({kind: 'missing', vm: 'pr-qa-1-mac'})
  })

  test('restarts a running VM that has only the bare name, and names it', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1', state: 'running'}], [v1Lease('pr-qa-1', 100)], table, self)).toEqual({kind: 'restart', vm: 'pr-qa-1'})
  })

  test('treats a stopped VM that has only the bare name as missing', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1', state: 'stopped'}], [v1Lease('pr-qa-1', 100)], table, self)).toEqual({kind: 'missing', vm: 'pr-qa-1-mac'})
  })

  test('refuses a running bare VM while a live session other than the caller holds its v1 lease', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1', state: 'running'}], [v1Lease('pr-qa-1', 200)], table, self)).toEqual({
      kind: 'refused',
      vm: 'pr-qa-1',
      reason: 'pr-qa-1 belongs to pid 200, which is still running'
    })
  })

  test('refuses a running bare VM with no lease, because its owner is unknown', () => {
    const plan = planRestart(mac(1), [{name: 'pr-qa-1', state: 'running'}], [], table, self)
    expect(plan.kind).toBe('refused')
  })

  test('restarts the new name when both exist', () => {
    const both: HypervisorVm[] = [
      {name: 'pr-qa-1', state: 'running'},
      {name: 'pr-qa-1-mac', state: 'running'}
    ]
    expect(planRestart(mac(1), both, [lease(1, 100)], table, self)).toEqual({kind: 'restart', vm: 'pr-qa-1-mac'})
  })

  test('restarts the caller\'s own running VM', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 100)], table, self)).toEqual({kind: 'restart', vm: 'pr-qa-1-mac'})
  })

  test('restarts a stopped VM with no lease', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1-mac', state: 'stopped'}], [], table, self)).toEqual({kind: 'restart', vm: 'pr-qa-1-mac'})
  })

  test('refuses a VM another live session owns, the same rule up uses', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 200)], table, self)).toEqual({
      kind: 'refused',
      vm: 'pr-qa-1-mac',
      reason: 'pr-qa-1-mac belongs to pid 200, which is still running'
    })
  })

  test('restarts an occupied VM whose owner exited, because restart deletes nothing and a resumed session needs it', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [lease(1, 300)], table, self)).toEqual({kind: 'restart', vm: 'pr-qa-1-mac'})
  })

  test('refuses a running VM with no lease, because its owner is unknown', () => {
    expect(planRestart(mac(1), [{name: 'pr-qa-1-mac', state: 'running'}], [], table, self).kind).toBe('refused')
  })
})

describe('confirmStopped', () => {
  test('accepts a VM that tart list shows stopped, whatever tart stop returned', () => {
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1-mac', state: 'stopped'}], {ok: true})).toEqual({ok: true})
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1-mac', state: 'stopped'}], {ok: false, detail: 'VM is not running'})).toEqual({ok: true})
  })

  test('refuses a VM that is still running after tart stop, and names the stop error', () => {
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1-mac', state: 'running'}], {ok: false, detail: 'timed out\n'})).toEqual({
      ok: false,
      reason: 'pr-qa-1-mac is still running after tart stop: timed out'
    })
  })

  test('refuses a VM that tart stop left suspended, and names its real state', () => {
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1-mac', state: 'suspended'}], {ok: true})).toEqual({
      ok: false,
      reason: 'pr-qa-1-mac is still suspended after tart stop'
    })
  })

  test('refuses a VM that is still running even when tart stop exited 0', () => {
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1-mac', state: 'running'}], {ok: true})).toEqual({
      ok: false,
      reason: 'pr-qa-1-mac is still running after tart stop'
    })
  })

  test('confirms the bare VM it was given, whatever the new name resolves to', () => {
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'stopped'}], {ok: true})).toEqual({ok: true})
    expect(confirmStopped('pr-qa-1', [{name: 'pr-qa-1', state: 'running'}], {ok: true})).toEqual({ok: false, reason: 'pr-qa-1 is still running after tart stop'})
  })

  test('refuses a VM that tart list no longer shows, even when a legacy VM of the same PR is stopped', () => {
    expect(confirmStopped('pr-qa-1-mac', [{name: 'pr-qa-1', state: 'stopped'}], {ok: true})).toEqual({ok: false, reason: 'pr-qa-1-mac disappeared during tart stop'})
  })
})

describe('qaVms', () => {
  test('keeps only per-PR QA VMs with the state the hypervisor reports', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1165', state: 'stopped'},
      {name: 'pr-qa-64420-mac', state: 'running'},
      {name: 'pr-qa-7', state: 'suspended'},
      {name: 'pr-qa-9-linux', state: 'stopped'},
      {name: 'pr-qa-base', state: 'stopped'},
      {name: 'pr-qa-base-mac', state: 'stopped'},
      {name: 'ghcr.io/cirruslabs/macos-tahoe-base:latest', state: 'stopped'}
    ]
    expect(qaVms(vms)).toEqual([
      {name: 'pr-qa-1165', state: 'stopped'},
      {name: 'pr-qa-64420-mac', state: 'running'},
      {name: 'pr-qa-7', state: 'suspended'}
    ])
  })

  test('returns nothing for an empty list', () => {
    expect(qaVms([])).toEqual([])
  })

  test('never offers a suspended, paused, or transitioning VM without a lease for reclaim', () => {
    const vms: HypervisorVm[] = [
      {name: 'pr-qa-1-mac', state: 'suspended'},
      {name: 'pr-qa-2-mac', state: 'transitioning'},
      {name: 'pr-qa-3-mac', state: 'paused'},
      {name: 'pr-qa-4-mac', state: 'stopped'}
    ]
    expect(planReclaim(vms, [], [])).toEqual([{vm: 'pr-qa-4-mac', id: mac(4), reason: 'it is stopped and has no lease'}])
  })
})

describe('baseState', () => {
  test('is stopped only when the base is exactly stopped', () => {
    expect(baseState([{name: 'pr-qa-base-mac', state: 'stopped'}], 'pr-qa-base-mac')).toBe('stopped')
  })

  test('treats a suspended, running, paused, or transitioning base as running, so up refuses it', () => {
    for (const state of ['suspended', 'running', 'paused', 'transitioning'] as const) expect(baseState([{name: 'pr-qa-base-mac', state}], 'pr-qa-base-mac')).toBe('running')
  })

  test('is missing when no VM has the base name', () => {
    expect(baseState([{name: 'pr-qa-1', state: 'stopped'}], 'pr-qa-base-mac')).toBe('missing')
  })
})

describe('legacy VM names', () => {
  const table = [proc(100, 1, 'claude')]

  test('staleLeases flags an occupied legacy VM whose owner exited, by its real name', () => {
    expect(staleLeases([{name: 'pr-qa-7', state: 'running'}], [v1Lease('pr-qa-7', 300)], table)).toEqual([{vm: 'pr-qa-7', ownerPid: 300, state: 'running'}])
  })

  test('describeVms shows a legacy VM with the owner its v1 lease names', () => {
    expect(describeVms([{name: 'pr-qa-7', state: 'running'}], [v1Lease('pr-qa-7', 100)], [], table)).toEqual([
      {vm: 'pr-qa-7', platform: 'mac', state: 'running', owner: 'pid 100 (claude)', stale: undefined, audio: BOOTED_AUDIO}
    ])
  })

  test('stale hints name the PR, not the full VM name', () => {
    const notices = staleNotices(staleLeases([{name: 'pr-qa-7', state: 'running'}], [v1Lease('pr-qa-7', 300)], table))
    expect(notices.join('\n')).toContain('vm down 7 mac')
  })
})

describe('two live holders for one VM id', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const mine = {pid: 200, started: STARTED}
  const orders: [string, StoredLease[]][] = [
    ['v2 file listed first', [lease(12, 200), v1Lease('pr-qa-12', 100)]],
    ['v1 file listed first', [v1Lease('pr-qa-12', 100), lease(12, 200)]]
  ]

  for (const [order, leases] of orders) {
    test(`checkVmOwner refuses the v2 holder and names the VM file the other holder holds, ${order}`, () => {
      expect(checkVmOwner(mac(12), leases, mine, table)).toEqual({ok: false, reason: 'pr-qa-12 belongs to pid 100, which is still running'})
    })

    test(`checkVmOwner refuses the v1 holder and names the v2 VM file, ${order}`, () => {
      expect(checkVmOwner(mac(12), leases, {pid: 100, started: STARTED}, table)).toEqual({ok: false, reason: 'pr-qa-12-mac belongs to pid 200, which is still running'})
    })

    test(`claimVm refuses the v2 holder, ${order}`, () => {
      expect(claimVm(mac(12), [{name: 'pr-qa-12-mac', state: 'running'}], leases, table, mine)).toEqual({
        ok: false,
        refusal: 'in-use',
        reason: 'pr-qa-12 belongs to pid 100, which is still running'
      })
    })
  }
})

describe('a lease of a version this vm cannot read', () => {
  const table = [proc(100, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('reads as a holder for the VM id its file name gives', () => {
    expect(newerLease('pr-qa-12-mac')).toEqual({file: 'pr-qa-12-mac.json', id: mac(12), kind: 'unknown-version', version: 3})
  })

  test('is skipped when its file name is not a QA VM name', () => {
    expect(parseStoredLease('notes.json', '{"version":3}')).toBeUndefined()
  })

  test('is skipped when it is damaged, not newer', () => {
    expect(parseStoredLease('pr-qa-12-mac.json', '{"version":2,"platform":"win","pr":12}')).toBeUndefined()
    expect(parseStoredLease('pr-qa-12-mac.json', 'not json')).toBeUndefined()
  })

  test('keeps its stopped VM from reclaim, because its owner is unknown', () => {
    expect(planReclaim([{name: 'pr-qa-12-mac', state: 'stopped'}], [newerLease('pr-qa-12-mac')], table)).toEqual([])
  })

  test('makes every owner check refuse', () => {
    expect(checkVmOwner(mac(12), [newerLease('pr-qa-12-mac')], self, table)).toEqual({
      ok: false,
      reason: 'pr-qa-12-mac has a version 3 lease, which this vm cannot read, so its owner is unknown'
    })
  })

  test('makes up refuse the VM id, even when its VM does not exist', () => {
    expect(claimVm(mac(12), [], [newerLease('pr-qa-12-mac')], table, self)).toEqual({
      ok: false,
      refusal: 'in-use',
      reason: 'pr-qa-12-mac has a version 3 lease, which this vm cannot read, so its owner is unknown'
    })
  })

  test('shows in vm list as an unknown owner', () => {
    expect(describeVms([{name: 'pr-qa-12-mac', state: 'running'}], [newerLease('pr-qa-12-mac')], [], table)).toEqual([
      {vm: 'pr-qa-12-mac', platform: 'mac', state: 'running', owner: 'unknown (lease version 3)', stale: undefined}
    ])
  })
})

describe('restartLease', () => {
  const owner = {pid: 100, started: STARTED}
  const hostAudio: Lease = {version: 2, platform: 'mac', pr: 12, owner: {pid: 300, started: STARTED}, audio: {mic: 'host', access: 'prompt'}}
  const fallback = {platform: 'mac', pr: 12, audio: BOOTED_AUDIO} as const

  for (const [order, leases] of [
    ['v1 file listed first', [v1Lease('pr-qa-12', 300), stored(hostAudio)]],
    ['v2 file listed first', [stored(hostAudio), v1Lease('pr-qa-12', 300)]]
  ] as const) {
    test(`keeps the audio of the v2 lease when a v1 lease also exists, ${order}`, () => {
      expect(restartLease(mac(12), leases, owner, fallback)).toStrictEqual({...hostAudio, owner})
    })
  }

  test('uses the v1 lease when it is the only lease', () => {
    expect(restartLease(mac(12), [v1Lease('pr-qa-12', 300)], owner, fallback)).toStrictEqual(raw(12, 100))
  })

  test('uses the fallback when there is no lease', () => {
    expect(restartLease(mac(12), [], owner, fallback)).toStrictEqual(raw(12, 100))
  })
})

describe('shouldRelease', () => {
  test('releases the v2 file when it still names the owner that was checked', () => {
    expect(shouldRelease(lease(12, 300), lease(12, 300))).toBe(true)
  })

  test('keeps the v2 file when another owner wrote it after the check', () => {
    expect(shouldRelease(lease(12, 300), lease(12, 100))).toBe(false)
  })

  test('has nothing to release when the file is gone', () => {
    expect(shouldRelease(lease(12, 300), undefined)).toBe(false)
  })

  test('never releases a v1 file, because the installed vm can still use it', () => {
    expect(shouldRelease(v1Lease('pr-qa-12', 300), v1Lease('pr-qa-12', 300))).toBe(false)
  })

  test('never releases a lease of a version this vm cannot read', () => {
    expect(shouldRelease(newerLease('pr-qa-12-mac'), newerLease('pr-qa-12-mac'))).toBe(false)
  })

  test('releases an ownerless v2 file that still holds the same lease', () => {
    expect(shouldRelease(ownerless(12), ownerless(12))).toBe(true)
  })

  test('keeps an ownerless v2 file that another ownerless up rewrote with other content', () => {
    const rewritten = stored({version: 2, platform: 'mac', pr: 12, audio: {mic: 'host', access: 'prompt'}})
    expect(shouldRelease(ownerless(12), rewritten)).toBe(false)
  })
})

describe('resolveVm', () => {
  const bare = (state: HypervisorVm['state']): HypervisorVm => ({name: 'pr-qa-5', state})
  const current = (state: HypervisorVm['state']): HypervisorVm => ({name: 'pr-qa-5-mac', state})

  test('gives the bare name when the bare VM runs and the new name is missing', () => {
    expect(resolveVm(mac(5), [bare('running')])).toBe('pr-qa-5')
  })

  test('gives the new name when both exist', () => {
    expect(resolveVm(mac(5), [bare('running'), current('stopped')])).toBe('pr-qa-5-mac')
    expect(resolveVm(mac(5), [bare('running'), current('running')])).toBe('pr-qa-5-mac')
  })

  test('gives the new name when only the new VM exists, or no VM exists', () => {
    expect(resolveVm(mac(5), [current('running')])).toBe('pr-qa-5-mac')
    expect(resolveVm(mac(5), [])).toBe('pr-qa-5-mac')
  })

  test('gives the new name for a win id even when a bare VM of that PR runs', () => {
    expect(resolveVm({pr: 5, platform: 'win'}, [bare('running')])).toBe('pr-qa-5-win')
  })

  test('gives the new name when the bare VM is not running', () => {
    for (const state of ['stopped', 'suspended', 'paused', 'transitioning', 'missing'] as const) expect(resolveVm(mac(5), [bare(state)])).toBe('pr-qa-5-mac')
  })

  test('ignores a bare VM of another PR', () => {
    expect(resolveVm(mac(5), [{name: 'pr-qa-50', state: 'running'}, {name: 'pr-qa-6', state: 'running'}])).toBe('pr-qa-5-mac')
  })
})

describe('shouldReleaseLegacy', () => {
  test('releases the v1 file of the VM id when it still names the holder that was checked', () => {
    expect(shouldReleaseLegacy(v1Lease('pr-qa-12', 300), v1Lease('pr-qa-12', 300))).toBe(true)
  })

  test('keeps a v1 file that another holder wrote after the check', () => {
    expect(shouldReleaseLegacy(v1Lease('pr-qa-12', 300), v1Lease('pr-qa-12', 100))).toBe(false)
  })

  test('has nothing to release when the file is gone', () => {
    expect(shouldReleaseLegacy(v1Lease('pr-qa-12', 300), undefined)).toBe(false)
  })

  test('never releases a v2 file or a lease of a version this vm cannot read', () => {
    expect(shouldReleaseLegacy(lease(12, 300), lease(12, 300))).toBe(false)
    expect(shouldReleaseLegacy(newerLease('pr-qa-12'), newerLease('pr-qa-12'))).toBe(false)
  })
})

describe('legacyLeasesToRelease', () => {
  const table = [proc(100, 1, 'claude'), proc(200, 1, 'claude')]
  const self = {pid: 100, started: STARTED}

  test('names the v1 file whose holder is the caller', () => {
    expect(legacyLeasesToRelease(mac(12), [v1Lease('pr-qa-12', 100)], self, table)).toEqual([v1Lease('pr-qa-12', 100)])
  })

  test('names the v1 file whose holder exited', () => {
    expect(legacyLeasesToRelease(mac(12), [v1Lease('pr-qa-12', 300)], self, table)).toEqual([v1Lease('pr-qa-12', 300)])
  })

  test('never names a v1 file whose live holder is another process', () => {
    expect(legacyLeasesToRelease(mac(12), [v1Lease('pr-qa-12', 200)], self, table)).toEqual([])
  })

  test('never names a v2 file, a lease of another VM id, or a lease of an unknown version', () => {
    expect(legacyLeasesToRelease(mac(12), [lease(12, 100), v1Lease('pr-qa-13', 100), newerLease('pr-qa-12')], self, table)).toEqual([])
  })
})

describe('bareVmLeftBehind', () => {
  test('names a bare VM that exists while the new name does not', () => {
    expect(bareVmLeftBehind(mac(5), [{name: 'pr-qa-5', state: 'stopped'}])).toBe('pr-qa-5')
  })

  test('is undefined when the new VM exists, when no bare VM exists, or for win', () => {
    expect(bareVmLeftBehind(mac(5), [{name: 'pr-qa-5', state: 'stopped'}, {name: 'pr-qa-5-mac', state: 'stopped'}])).toBeUndefined()
    expect(bareVmLeftBehind(mac(5), [])).toBeUndefined()
    expect(bareVmLeftBehind({pr: 5, platform: 'win'}, [{name: 'pr-qa-5', state: 'stopped'}])).toBeUndefined()
  })
})

describe('renderList', () => {
  const table = [proc(100, 1, 'claude')]
  const vms: HypervisorVm[] = [{name: 'pr-qa-10-mac', state: 'stopped'}, {name: 'pr-qa-9-mac', state: 'running'}]

  test('prints one JSON line that holds the rows in a data object', () => {
    const lines = renderList(vms, [lease(9, 100)], [], table, true)
    expect(lines.length).toBe(1)
    expect(JSON.parse(lines[0] ?? '')).toEqual({data: listRows(vms, [lease(9, 100)], [], table)})
  })

  test('prints the text rows in the order of the JSON rows', () => {
    const lines = renderList(vms, [], [], table, false)
    expect(lines.map(line => line.split(' ')[0])).toEqual(['pr-qa-9-mac', 'pr-qa-10-mac'])
  })

  test('prints an empty data array and the no-VM text when no QA VM exists', () => {
    expect(renderList([], [], [], table, true)).toEqual(['{"data":[]}'])
    expect(renderList([], [], [], table, false)).toEqual(['no QA VMs'])
  })
})
