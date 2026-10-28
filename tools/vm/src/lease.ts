import {z} from 'zod'
import type {Slot} from './admission'
import {legacyVmName, parseVmName, vmName, type PlatformName, type VmId} from './naming'
import type {HypervisorVm, StopOutcome, VmState} from './vm-types'

// Only a VM the hypervisor reports as stopped is free, so a suspended or transitioning VM is never reclaimed.
export const occupied = (state: VmState): boolean => state !== 'stopped'

export type Proc = {pid: number; ppid: number; started: string; command: string}
export type Owner = {pid: number; started: string}
export type Audio = {mic: 'none' | 'loopback' | 'host'; access: 'prompt' | 'granted'}
// The admitter is the vm up process that wrote the lease. vm up removes it once the VM runs, so a lease
// that still names an admitter is a reservation: its VM was never handed to the owner.
// run names the vm up that booted the VM, so files from an earlier VM of the same name stay in their own drop folder.
// A lease that vm up wrote before runs existed has none.
export type Lease =
  | {version: 2; platform: 'mac'; pr: number; owner?: Owner; admitter?: Owner; audio: Audio; run?: string}
  | {version: 2; platform: 'win'; pr: number; owner?: Owner; admitter?: Owner; slot: number; audio: Audio; run?: string}
export type LeaseRequest = {platform: 'mac'; pr: number; audio: Audio; run?: string | undefined} | {platform: 'win'; pr: number; slot: number; audio: Audio; run?: string | undefined}

const pad = (value: number): string => String(value).padStart(2, '0')
export const runStamp = (date: Date): string =>
  `run-${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
export type Reclaim = {vm: string; id: VmId; reason: string}
export type Claim = {ok: true} | {ok: false; reason: string}

// A VM booted by the code before lease v2 has the loopback mic and a granted microphone permission.
export const BOOTED_MAC_AUDIO: Audio = {mic: 'loopback', access: 'granted'}
// vm up boots a clone with this audio unless --mic or --mic-access says otherwise.
export const DEFAULT_AUDIO: Audio = {mic: 'none', access: 'prompt'}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.+)$/

// Expects `ps -A -o pid=,ppid=,lstart=,comm=` run with LC_ALL=C.
export function parseProcessTable(output: string): Proc[] {
  return output.split('\n').flatMap(line => {
    const match = PS_LINE.exec(line)
    if (!match) return []
    const [, pid, ppid, started, command] = match
    return [{pid: Number(pid), ppid: Number(ppid), started: (started ?? '').replace(/\s+/g, ' '), command: (command ?? '').trim()}]
  })
}

// Cloning a base that is not exactly stopped, including a suspended one, copies a disk another process can still write.
export function baseState(vms: readonly HypervisorVm[], base: string): 'missing' | 'running' | 'stopped' {
  const vm = vms.find(entry => entry.name === base)
  if (vm === undefined) return 'missing'
  return vm.state === 'stopped' ? 'stopped' : 'running'
}

const Count = z.number().int().positive().safe()
const OwnerFields = z.object({pid: Count, started: z.string()})
const AudioFields = z.object({mic: z.enum(['none', 'loopback', 'host']), access: z.enum(['prompt', 'granted'])})
const LeaseV2 = z.discriminatedUnion('platform', [
  z.object({version: z.literal(2), platform: z.literal('mac'), pr: Count, owner: OwnerFields.optional(), admitter: OwnerFields.optional(), audio: AudioFields, run: z.string().optional()}),
  z.object({version: z.literal(2), platform: z.literal('win'), pr: Count, slot: Count, owner: OwnerFields.optional(), admitter: OwnerFields.optional(), audio: AudioFields, run: z.string().optional()})
])
const LeaseV1 = z.object({version: z.undefined(), vm: z.string(), owner: OwnerFields})

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function withOwner(request: LeaseRequest, owner: Owner | undefined): Lease {
  const held = {...(owner === undefined ? {} : {owner}), ...(request.run === undefined ? {} : {run: request.run})}
  if (request.platform === 'mac') return {version: 2, platform: 'mac', pr: request.pr, audio: request.audio, ...held}
  return {version: 2, platform: 'win', pr: request.pr, slot: request.slot, audio: request.audio, ...held}
}

// A v1 lease names no slot, so only a mac VM can come from one.
function fromV1(vm: string, owner: Owner): Lease | undefined {
  const parsed = parseVmName(vm)
  if (parsed === undefined || parsed.id.platform !== 'mac') return undefined
  return withOwner({platform: 'mac', pr: parsed.id.pr, audio: BOOTED_MAC_AUDIO}, owner)
}

export const withAdmitter = (lease: Lease, admitter: Owner | undefined): Lease => (admitter === undefined ? lease : {...lease, admitter})

export function parseLease(text: string): Lease | undefined {
  const json = parseJson(text)
  const current = LeaseV2.safeParse(json)
  if (current.success) return withAdmitter(withOwner(current.data, current.data.owner), current.data.admitter)
  const legacy = LeaseV1.safeParse(json)
  return legacy.success ? fromV1(legacy.data.vm, legacy.data.owner) : undefined
}

export const leaseId = (lease: Lease): VmId => ({pr: lease.pr, platform: lease.platform})

// The file name carries the id of a lease this vm cannot read, so such a lease still blocks its VM id.
export type StoredLease = {file: string; id: VmId} & ({kind: 'known'; lease: Lease} | {kind: 'unknown-version'; version: number})

const VersionOnly = z.object({version: z.number()})
const leaseFile = (id: VmId): string => `${vmName(id)}.json`
const fileStem = (file: string): string => file.replace(/\.json$/, '')

export function parseStoredLease(file: string, text: string): StoredLease | undefined {
  const lease = parseLease(text)
  if (lease !== undefined) return {file, id: leaseId(lease), kind: 'known', lease}
  const versioned = VersionOnly.safeParse(parseJson(text))
  if (!versioned.success || versioned.data.version === 2 || !file.endsWith('.json')) return undefined
  const parsed = parseVmName(fileStem(file))
  return parsed && {file, id: parsed.id, kind: 'unknown-version', version: versioned.data.version}
}

export const sameVmId = (left: VmId, right: VmId) => left.pr === right.pr && left.platform === right.platform
const sameOwner = (left: Owner, right: Owner) => left.pid === right.pid && left.started === right.started
const slotOf = (lease: Lease): number | undefined => (lease.platform === 'win' ? lease.slot : undefined)
const sameAdmitter = (left: Lease, right: Lease) => left.admitter?.pid === right.admitter?.pid && left.admitter?.started === right.admitter?.started
const sameContent = (left: Lease, right: Lease) =>
  left.platform === right.platform &&
  left.pr === right.pr &&
  slotOf(left) === slotOf(right) &&
  left.audio.mic === right.audio.mic &&
  left.audio.access === right.audio.access &&
  left.run === right.run &&
  sameAdmitter(left, right)

// Two ownerless leases have no owner to compare, so only identical content counts as the same lease.
const sameHolder = (left: Lease, right: Lease) => {
  if (left.owner === undefined || right.owner === undefined) return left.owner === right.owner && sameContent(left, right)
  return sameOwner(left.owner, right.owner)
}
const asOwner = (entry: Proc): Owner => ({pid: entry.pid, started: entry.started})
const isClaude = (entry: Proc) => entry.command.split('/').at(-1) === 'claude'

// The owner is the long-lived process the VM serves: the process the caller names (a scheduler does),
// or else the nearest claude session above the caller.
export function findOwner(table: readonly Proc[], callerPid: number, namedPid?: number): Owner | undefined {
  const byPid = new Map(table.map(entry => [entry.pid, entry]))
  if (namedPid !== undefined) {
    const named = byPid.get(namedPid)
    return named && asOwner(named)
  }
  const ancestors = (pid: number, seen: Set<number>): Proc | undefined => {
    const entry = byPid.get(pid)
    if (!entry || seen.has(pid)) return undefined
    return isClaude(entry) ? entry : ancestors(entry.ppid, new Set([...seen, pid]))
  }
  const claude = ancestors(callerPid, new Set())
  return claude && asOwner(claude)
}

// The name is the stem of the file that holds the lease, so a refusal names the file the holder really holds.
type Holder =
  | {kind: 'none'; leased: boolean}
  | {kind: 'live'; name: string; owner: Owner; command: string}
  | {kind: 'unknown-version'; name: string; version: number}
  | {kind: 'exited'; name: string; owner: Owner}

const NO_HOLDER: Holder = {kind: 'none', leased: false}

function leaseHolder(stored: StoredLease, table: readonly Proc[]): Holder {
  const name = fileStem(stored.file)
  if (stored.kind === 'unknown-version') return {kind: 'unknown-version', name, version: stored.version}
  const owner = stored.lease.owner
  if (owner === undefined) return {kind: 'none', leased: true}
  const running = table.find(entry => sameOwner(asOwner(entry), owner))
  return running ? {kind: 'live', name, owner, command: running.command} : {kind: 'exited', name, owner}
}

const HOLDER_RANK = {live: 0, 'unknown-version': 1, exited: 2, none: 3} as const

// The installed v1 vm and this one can each hold a lease for the same VM id, so every holder counts,
// ordered from the most alive.
function holdersOf(id: VmId, leases: readonly StoredLease[], table: readonly Proc[]): Holder[] {
  const holders = leases.filter(stored => sameVmId(stored.id, id)).map(stored => leaseHolder(stored, table))
  return holders.sort((left, right) => HOLDER_RANK[left.kind] - HOLDER_RANK[right.kind])
}

const decisive = (holders: readonly Holder[]): Holder => holders[0] ?? NO_HOLDER

// Only a holder that still runs blocks another caller. A resumed Claude session gets a new pid, so it
// must be able to use the VM its exited owner left. A lease this vm cannot read has an unknown owner, so it blocks everyone.
function refusalReason(holder: Holder, caller: Owner | undefined): string | undefined {
  if (holder.kind === 'unknown-version') return `${holder.name} has a version ${holder.version} lease, which this vm cannot read, so its owner is unknown`
  if (holder.kind !== 'live') return undefined
  if (caller !== undefined && sameOwner(holder.owner, caller)) return undefined
  return `${holder.name} belongs to pid ${holder.owner.pid}, which is still running`
}

const firstRefusal = (holders: readonly Holder[], caller: Owner | undefined): string | undefined =>
  holders.map(holder => refusalReason(holder, caller)).find(reason => reason !== undefined)

const asClaim = (reason: string | undefined): Claim => (reason === undefined ? {ok: true} : {ok: false, reason})

export function checkVmOwner(id: VmId, leases: readonly StoredLease[], caller: Owner | undefined, table: readonly Proc[]): Claim {
  return asClaim(firstRefusal(holdersOf(id, leases, table), caller))
}

export type ForcedClaim = {ok: true; overridden: string[]} | {ok: false; reason: string}

// vm down --force passes a live owner and names it. A lease this vm cannot read still blocks, because its owner is unknown.
export function forceVmOwner(id: VmId, leases: readonly StoredLease[], caller: Owner | undefined, table: readonly Proc[]): ForcedClaim {
  const holders = holdersOf(id, leases, table)
  const unreadable = holders.find(holder => holder.kind === 'unknown-version')
  const unreadableReason = unreadable === undefined ? undefined : refusalReason(unreadable, caller)
  if (unreadableReason !== undefined) return {ok: false, reason: unreadableReason}
  return {ok: true, overridden: holders.map(holder => refusalReason(holder, caller)).filter(reason => reason !== undefined)}
}

// Only the file this vm names for the id is its own. A v1 file belongs to the installed vm, which can still use it,
// and a file that another owner rewrote after the check is no longer the lease that was checked.
export function shouldRelease(checked: StoredLease, current: StoredLease | undefined): boolean {
  if (checked.kind !== 'known' || checked.file !== leaseFile(checked.id)) return false
  if (current === undefined || current.kind !== 'known') return false
  return sameHolder(checked.lease, current.lease)
}

// Only the bare VM that down just deleted ends the v1 file named for it. The file belongs to the installed vm, so it goes
// only while its holder still matches the check.
export function shouldReleaseLegacy(checked: StoredLease, current: StoredLease | undefined): boolean {
  if (checked.kind !== 'known' || checked.file !== `${legacyVmName(checked.id)}.json`) return false
  if (current === undefined || current.kind !== 'known') return false
  return sameHolder(checked.lease, current.lease)
}

export const legacyLeasesToRelease = (id: VmId, leases: readonly StoredLease[], caller: Owner | undefined, table: readonly Proc[]): StoredLease[] =>
  leases.filter(stored => sameVmId(stored.id, id) && stored.kind === 'known' && stored.file === `${legacyVmName(id)}.json` && refusalReason(leaseHolder(stored, table), caller) === undefined)

export const withMic = (lease: Lease, mic: Audio['mic'] | undefined): Lease => (mic === undefined ? lease : {...lease, audio: {...lease.audio, mic}})

// Restart keeps the audio the VM booted with, which only the v2 lease records. fallback runs only when no lease names the VM.
export function restartLease(id: VmId, leases: readonly StoredLease[], owner: Owner | undefined, fallback: () => LeaseRequest): Lease {
  const known = leases.flatMap(stored => (stored.kind === 'known' && sameVmId(stored.id, id) ? [stored] : []))
  const chosen = known.find(stored => stored.file === leaseFile(id)) ?? known[0]
  return withOwner(chosen === undefined ? fallback() : chosen.lease, owner)
}

type IdentifiedVm = {vm: HypervisorVm; id: VmId}

const identified = (vms: readonly HypervisorVm[]): IdentifiedVm[] =>
  vms.flatMap(vm => {
    const parsed = parseVmName(vm.name)
    return parsed === undefined ? [] : [{vm, id: parsed.id}]
  })

const findVm = (id: VmId, vms: readonly HypervisorVm[]): HypervisorVm | undefined => vms.find(entry => entry.name === vmName(id))

// Deleted after vm doctor reports no bare VMs and no bare leases.
export function resolveVm(id: VmId, vms: readonly HypervisorVm[]): string {
  const current = vmName(id)
  if (id.platform !== 'mac') return current
  const bare = legacyVmName(id)
  const bareRuns = vms.some(vm => vm.name === bare && vm.state === 'running')
  return bareRuns && !vms.some(vm => vm.name === current && vm.state !== 'missing') ? bare : current
}

export const prAndPlatform = (vm: string): string => {
  const parsed = parseVmName(vm)
  return parsed === undefined ? vm : `${parsed.id.pr} ${parsed.id.platform}`
}

const noOwnerText = (leased: boolean) => (leased ? 'its lease names no owner' : 'has no lease')

const reclaimReason = (holder: Extract<Holder, {kind: 'exited' | 'none'}>): string =>
  holder.kind === 'exited' ? `its owner, pid ${holder.owner.pid}, exited` : `it is stopped and ${noOwnerText(holder.leased)}`

// Only a stopped VM is reclaimed. A resumed Claude session gets a new pid, so an exited owner does not
// prove that nothing uses an occupied VM. A legacy and a current VM of one PR share one lease, so neither
// is reclaimed while the other is occupied.
export function planReclaim(vms: readonly HypervisorVm[], leases: readonly StoredLease[], table: readonly Proc[]): Reclaim[] {
  const all = identified(vms)
  return all.flatMap(({vm, id}) => {
    if (all.some(other => sameVmId(other.id, id) && occupied(other.vm.state))) return []
    const holder = decisive(holdersOf(id, leases, table))
    if (holder.kind === 'live' || holder.kind === 'unknown-version') return []
    return [{vm: vm.name, id, reason: reclaimReason(holder)}]
  })
}

const isRunning = (owner: Owner, table: readonly Proc[]): boolean => table.some(entry => sameOwner(asOwner(entry), owner))

// Only the vm up that holds the admission lock writes reservations, so any other reservation whose vm up
// exited is abandoned, in any VM state: tart run outlives its parent, so a crash after the launch leaves it running.
// A live owner can still use that VM through exec or record, which write no lease, so its reservation stays.
export function planAbandoned(leases: readonly StoredLease[], table: readonly Proc[]): Reclaim[] {
  return leases.flatMap(stored => {
    if (stored.kind !== 'known' || stored.lease.admitter === undefined || isRunning(stored.lease.admitter, table)) return []
    if (stored.lease.owner !== undefined && isRunning(stored.lease.owner, table)) return []
    return [{vm: vmName(stored.id), id: stored.id, reason: `its vm up, pid ${stored.lease.admitter.pid}, exited before the VM was ready`}]
  })
}

export type Stale = {vm: string; ownerPid: number; state: VmState}

const staleLease = (vm: HypervisorVm, holder: Holder): Stale | undefined =>
  holder.kind === 'exited' && occupied(vm.state) ? {vm: vm.name, ownerPid: holder.owner.pid, state: vm.state} : undefined

export const staleLeases = (vms: readonly HypervisorVm[], leases: readonly StoredLease[], table: readonly Proc[]): Stale[] =>
  identified(vms).flatMap(({vm, id}) => staleLease(vm, decisive(holdersOf(id, leases, table))) ?? [])

const staleMark = (stale: Stale) => `stale (owner ${stale.ownerPid} exited)`
const ownerExited = (stale: Stale) => `${stale.vm} is ${stale.state} and its owner, pid ${stale.ownerPid}, exited`

export const staleNotices = (stale: Stale[]): string[] =>
  stale.map(entry => `${ownerExited(entry)}. vm up leaves it alone. If nothing uses it, run vm down ${prAndPlatform(entry.vm)}`)

// A stale refusal is separate from in-use, because restart accepts a stale VM (it deletes nothing). up exits 73 for both: only vm down clears a stale VM, so a retry never helps.
export type VmClaim = {ok: true} | {ok: false; refusal: 'in-use' | 'stale'; reason: string}

// A live holder blocks the claim even before its VM exists, because up takes the lease before it clones.
export const claimVm = (id: VmId, vms: readonly HypervisorVm[], leases: readonly StoredLease[], table: readonly Proc[], self: Owner | undefined): VmClaim =>
  claimNamed(id, findVm(id, vms), leases, table, self)

function claimNamed(id: VmId, vm: HypervisorVm | undefined, leases: readonly StoredLease[], table: readonly Proc[], self: Owner | undefined): VmClaim {
  const holders = holdersOf(id, leases, table)
  const refusal = firstRefusal(holders, self)
  if (refusal !== undefined) return {ok: false, refusal: 'in-use', reason: refusal}
  const holder = decisive(holders)
  if (holder.kind === 'live') return {ok: true}
  if (vm === undefined || !occupied(vm.state)) return {ok: true}
  const stale = staleLease(vm, holder)
  if (stale !== undefined)
    return {ok: false, refusal: 'stale', reason: `${ownerExited(stale)}. A resumed session gets a new pid and can still use it. If nothing uses it, run vm down ${id.pr} ${id.platform}, then vm up ${id.pr} ${id.platform} <worktree>`}
  const leased = holder.kind === 'none' && holder.leased
  return {ok: false, refusal: 'in-use', reason: `${vm.name} is ${vm.state} and ${noOwnerText(leased)}, so its owner is unknown. If nothing uses it, run vm down ${id.pr} ${id.platform}, then vm up ${id.pr} ${id.platform} <worktree>`}
}

export type VmRow = {vm: string; platform: PlatformName; state: VmState; owner: string; stale: Stale | undefined; slot?: number; audio?: Audio}

const ownerText = (holder: Holder): string => {
  if (holder.kind === 'none') return 'unknown'
  if (holder.kind === 'unknown-version') return `unknown (lease version ${holder.version})`
  if (holder.kind === 'live') return `pid ${holder.owner.pid} (${holder.command.split('/').at(-1)})`
  return `pid ${holder.owner.pid} (exited)`
}

// A current-name file is this vm's own lease, so it wins over a v1 file for the same id.
const knownLease = (id: VmId, leases: readonly StoredLease[]): Lease | undefined => {
  const known = leases.flatMap(stored => (stored.kind === 'known' && sameVmId(stored.id, id) ? [stored] : []))
  return (known.find(stored => stored.file === leaseFile(id)) ?? known[0])?.lease
}

const slotOfVm = (vm: string, lease: Lease | undefined, slots: readonly Slot[]): number | undefined =>
  (lease === undefined ? undefined : slotOf(lease)) ?? slots.find(record => record.vm === vm)?.slot

type VmFacts = {vm: HypervisorVm; id: VmId; holder: Holder; slot: number | undefined; audio: Audio | undefined}

const factsOf = (entry: IdentifiedVm, leases: readonly StoredLease[], slots: readonly Slot[], table: readonly Proc[]): VmFacts => {
  const lease = knownLease(entry.id, leases)
  return {...entry, holder: decisive(holdersOf(entry.id, leases, table)), slot: slotOfVm(entry.vm.name, lease, slots), audio: lease?.audio}
}

const withOptional = <Row extends object>(row: Row, slot: number | undefined, audio: Audio | undefined) => ({
  ...row,
  ...(slot === undefined ? {} : {slot}),
  ...(audio === undefined ? {} : {audio})
})

export function describeVms(vms: readonly HypervisorVm[], leases: readonly StoredLease[], slots: readonly Slot[], table: readonly Proc[]): VmRow[] {
  return identified(vms).map(entry => {
    const {vm, id, holder, slot, audio} = factsOf(entry, leases, slots, table)
    return withOptional({vm: vm.name, platform: id.platform, state: vm.state, owner: ownerText(holder), stale: staleLease(vm, holder)}, slot, audio)
  })
}

export type LeaseKind = 'none' | 'owned' | 'ownerless' | 'unknown'

export type ListRow = {
  name: string
  platform: PlatformName
  pr: number
  state: VmState
  lease: LeaseKind
  slot?: number
  audio?: Audio
  owner?: {pid: number; alive: boolean}
}

const leaseKind = (holder: Holder): LeaseKind => {
  if (holder.kind === 'live' || holder.kind === 'exited') return 'owned'
  if (holder.kind === 'unknown-version') return 'unknown'
  return holder.leased ? 'ownerless' : 'none'
}

const listedOwner = (holder: Holder): ListRow['owner'] => {
  if (holder.kind === 'live') return {pid: holder.owner.pid, alive: true}
  return holder.kind === 'exited' ? {pid: holder.owner.pid, alive: false} : undefined
}

const byPrThenPlatform = (left: ListRow, right: ListRow): number => {
  if (left.pr !== right.pr) return left.pr - right.pr
  if (left.platform !== right.platform) return left.platform < right.platform ? -1 : 1
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

export function listRows(vms: readonly HypervisorVm[], leases: readonly StoredLease[], slots: readonly Slot[], table: readonly Proc[]): ListRow[] {
  const rows = identified(vms).map((entry): ListRow => {
    const {vm, id, holder, slot, audio} = factsOf(entry, leases, slots, table)
    const owner = listedOwner(holder)
    const base = {name: vm.name, platform: id.platform, pr: id.pr, state: vm.state, lease: leaseKind(holder), ...(owner === undefined ? {} : {owner})}
    return withOptional(base, slot, audio)
  })
  return rows.sort(byPrThenPlatform)
}

const audioText = (audio: Audio | undefined): string => (audio === undefined ? '-' : `${audio.mic}/${audio.access}`)

export function formatVmList(rows: VmRow[]): string[] {
  if (rows.length === 0) return ['no QA VMs']
  const widths = {
    vm: Math.max(...rows.map(row => row.vm.length)),
    platform: Math.max(...rows.map(row => row.platform.length)),
    state: Math.max(...rows.map(row => row.state.length)),
    slot: Math.max(...rows.map(row => String(row.slot ?? '-').length)),
    audio: Math.max(...rows.map(row => audioText(row.audio).length))
  }
  return rows.map(
    row =>
      `${row.vm.padEnd(widths.vm)}  ${row.platform.padEnd(widths.platform)}  ${row.state.padEnd(widths.state)}  slot ${String(row.slot ?? '-').padEnd(widths.slot)}  audio ${audioText(row.audio).padEnd(widths.audio)}  owner ${row.owner}${row.stale ? `  ${staleMark(row.stale)}` : ''}`
  )
}

// The text order is the order of the JSON rows, so both outputs list the same VM first.
export function renderList(vms: readonly HypervisorVm[], leases: readonly StoredLease[], slots: readonly Slot[], table: readonly Proc[], json: boolean): string[] {
  if (json) return [JSON.stringify({data: listRows(vms, leases, slots, table)})]
  const order = new Map(listRows(vms, leases, slots, table).map((row, index) => [row.name, index]))
  const rank = (row: VmRow) => order.get(row.vm) ?? 0
  return formatVmList(describeVms(vms, leases, slots, table).sort((left, right) => rank(left) - rank(right)))
}

export type RestartPlan = {kind: 'missing'; vm: string} | {kind: 'refused'; vm: string; reason: string} | {kind: 'restart'; vm: string}

export function planRestart(id: VmId, vms: readonly HypervisorVm[], leases: readonly StoredLease[], table: readonly Proc[], self: Owner | undefined): RestartPlan {
  const name = resolveVm(id, vms)
  const vm = vms.find(entry => entry.name === name)
  if (vm === undefined) return {kind: 'missing', vm: name}
  const claim = claimNamed(id, vm, leases, table, self)
  return claim.ok || claim.refusal === 'stale' ? {kind: 'restart', vm: name} : {kind: 'refused', vm: name, reason: claim.reason}
}

// A bare VM that is not running is not reached, so it stays behind when the new name does not exist.
export function bareVmLeftBehind(id: VmId, vms: readonly HypervisorVm[]): string | undefined {
  if (id.platform !== 'mac') return undefined
  const bare = legacyVmName(id)
  const listed = (name: string) => vms.some(vm => vm.name === name && vm.state !== 'missing')
  return listed(bare) && !listed(vmName(id)) ? bare : undefined
}

export const bareVmHint = (bare: string): string => `${bare} is not running, so vm does not reach it. To remove it, run tart delete ${bare}`

// A boot check against a VM that never stopped finds the old instance and reports a reboot that did not happen.
export function confirmStopped(name: string, vms: readonly HypervisorVm[], stop: StopOutcome): Claim {
  const vm = vms.find(entry => entry.name === name)
  if (!vm) return {ok: false, reason: `${name} disappeared during tart stop`}
  if (!occupied(vm.state)) return {ok: true}
  const detail = stop.ok ? '' : stop.detail.trim()
  return {ok: false, reason: `${name} is still ${vm.state} after tart stop${detail === '' ? '' : `: ${detail}`}`}
}

