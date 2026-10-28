import {z} from 'zod'
import type {WinCapacity} from '../src/admission'

export type WinIsolation = {ok: true} | {ok: false; enabled: readonly string[]}
export type WinBaseFact =
  | {kind: 'unreadable'; reason: string}
  | {kind: 'missing'}
  | {kind: 'present'; state: string; provisioned: boolean; isolation: WinIsolation}
export type Read<Value> = {ok: true; value: Value} | {ok: false; reason: string}
export type WinContractFacts = {
  parallels: boolean
  profile: {path: string; enablesWin: Read<boolean>}
  base: WinBaseFact
  freeBytes: number
  minFreeBytes: number
  slotHolder: Read<string | undefined>
}

const GB = 1024 ** 3
const gigabytes = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`

const isolationReason = (enabled: readonly string[], base: string): string => `isolation: ${enabled.join(', ')} on in ${base}; run vm image build win`

function baseReason(fact: WinBaseFact, base: string): string | undefined {
  switch (fact.kind) {
    case 'unreadable':
      return `base unreadable: ${fact.reason}`
    case 'missing':
      return `base missing: ${base} is not registered with Parallels; run vm image build win`
    case 'present':
      if (!fact.provisioned) return `base not provisioned: run vm image build win (${base} has no provision step)`
      if (fact.state !== 'suspended') return `base not suspended: ${base} is ${fact.state}; let the image step finish, or run vm image build win`
      return fact.isolation.ok ? undefined : isolationReason(fact.isolation.enabled, base)
  }
}

// The first missing fact wins, in the order a person fixes them: install, enable, build the base, then the host checks.
export function winSkipReason(facts: WinContractFacts, base: string): string | undefined {
  if (!facts.parallels) return 'Parallels missing: prlctl is not on PATH; install Parallels Desktop Pro'
  if (!facts.profile.enablesWin.ok) return `profile unreadable: ${facts.profile.path}: ${facts.profile.enablesWin.reason}`
  if (!facts.profile.enablesWin.value)
    return `win not enabled: ${facts.profile.path} does not enable win, and vm exec, pull, and record read only that profile; add "platforms": {"win": {}}`
  const fromBase = baseReason(facts.base, base)
  if (fromBase !== undefined) return fromBase
  if (facts.freeBytes < facts.minFreeBytes) return `disk below threshold: ${gigabytes(facts.freeBytes)} free, the win cases need ${gigabytes(facts.minFreeBytes)}`
  if (!facts.slotHolder.ok) return `slots unreadable: ${facts.slotHolder.reason}`
  if (facts.slotHolder.value !== undefined) return `slot busy: win slot 1 is held by ${facts.slotHolder.value}`
  return undefined
}

export const activationSkipReason = (capacity: WinCapacity): string | undefined => (capacity.kind === 'unlicensed' ? 'no license' : undefined)

export function meanAbsoluteDifference(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== right.length) throw new Error(`the images differ in size: ${left.length} bytes against ${right.length}`)
  if (left.length === 0) throw new Error('the images are empty')
  const total = left.reduce((sum, value, index) => sum + Math.abs(value - (right[index] ?? 0)), 0)
  return total / left.length
}

// Compares each frame with the one before it, because a fresh capture drifts from frame 0 during its first second (20b).
export function firstChangedFrame(frames: Uint8Array, frameBytes: number, threshold: number): number | undefined {
  if (frameBytes <= 0 || frames.length % frameBytes !== 0) throw new Error(`${frames.length} bytes is not a whole number of ${frameBytes}-byte frames`)
  const count = frames.length / frameBytes
  const frame = (index: number) => frames.subarray(index * frameBytes, (index + 1) * frameBytes)
  return Array.from({length: count}, (_, index) => index).find(index => index > 0 && meanAbsoluteDifference(frame(index - 1), frame(index)) > threshold)
}

// Parses ffprobe frame=pts_time CSV. libx264 side data on the first frame adds an empty second field ("0.000000,").
export function framePtsTimes(csv: string): number[] {
  return csv
    .split('\n')
    .filter(line => line.trim() !== '')
    .map((line, index) => {
      const field = line.split(',')[0] ?? ''
      const time = Number(field)
      if (field.trim() === '' || !Number.isFinite(time)) throw new Error(`frame ${index + 1} has no time: '${line}'`)
      return time
    })
}

const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Parallels reads host shares from <HostSharing>; the isolation case needs one share there that vm never allows.
export function withExtraHostShare(configXml: string, share: {name: string; path: string}): string {
  const sharingEnd = configXml.indexOf('</HostSharing>')
  const lastShareEnd = configXml.lastIndexOf('</SharedFolder>', sharingEnd)
  if (sharingEnd < 0 || lastShareEnd < 0) throw new Error('config.pvs has no host share to place the extra share after')
  const insertAt = lastShareEnd + '</SharedFolder>'.length
  const folder = [
    '',
    '               <SharedFolder id="contract" dyn_lists="">',
    `                  <Name>${escapeXml(share.name)}</Name>`,
    `                  <Path>${escapeXml(share.path)}</Path>`,
    '                  <FolderDescription></FolderDescription>',
    '                  <ReadOnly>0</ReadOnly>',
    '                  <Enabled>1</Enabled>',
    '                  <SuidEnabled>0</SuidEnabled>',
    '               </SharedFolder>'
  ].join('\n')
  return configXml.slice(0, insertAt) + folder + configXml.slice(insertAt)
}

export function meanRgb(pixels: Uint8Array): {red: number; green: number; blue: number} {
  if (pixels.length === 0 || pixels.length % 3 !== 0) throw new Error(`${pixels.length} bytes is not a whole number of rgb24 pixels`)
  const count = pixels.length / 3
  const channel = (offset: number) => pixels.reduce((sum, value, index) => (index % 3 === offset ? sum + value : sum), 0) / count
  return {red: channel(0), green: channel(1), blue: channel(2)}
}

type ListedVm = {uuid: string; name: string; state: string; home: string}

const IDLE_STATES = ['stopped', 'suspended']

// Every Parallels guest on this host is a Windows guest, so any guest that is not stopped or suspended counts.
export const runningParallelsVms = (vms: readonly ListedVm[]): string[] => vms.filter(vm => !IDLE_STATES.includes(vm.state)).map(vm => vm.name)

export const everLeftIdle = (states: readonly string[]): boolean => states.some(state => !IDLE_STATES.includes(state))

const withoutTrailingSlash = (path: string): string => path.replace(/\/+$/, '')

export function secondBaseTakenReason(vms: readonly ListedVm[], base: string, bundlePath: string, bundleExists: boolean): string | undefined {
  if (vms.some(vm => vm.name === base)) return `${base} exists: the isolation refusal case needs that name free`
  if (vms.some(vm => withoutTrailingSlash(vm.home) === withoutTrailingSlash(bundlePath))) return `${bundlePath} is the home of a registered VM`
  return bundleExists ? `${bundlePath} exists: the isolation refusal case needs that path free` : undefined
}

export type CopyCleanup = {deleteUuid: string | undefined; removeBundle: boolean; leftover: string | undefined}

// The copy keeps the base <VmUuid>, so a delete goes only to the uuid that register returned, and only while Parallels
// still lists that uuid at the copy path. A VM found by name alone is never deleted.
export function copyCleanupPlan(input: {created: boolean; registeredUuid: string | undefined; baseUuid: string; copyPath: string; listed: readonly ListedVm[]}): CopyCleanup {
  if (!input.created) return {deleteUuid: undefined, removeBundle: false, leftover: undefined}
  const home = withoutTrailingSlash(input.copyPath)
  const atCopy = input.listed.filter(vm => withoutTrailingSlash(vm.home) === home)
  const registered = input.listed.find(vm => vm.uuid === input.registeredUuid)
  const owned = input.registeredUuid !== undefined && input.registeredUuid !== input.baseUuid && registered !== undefined && withoutTrailingSlash(registered.home) === home
  if (owned) return {deleteUuid: input.registeredUuid, removeBundle: true, leftover: undefined}
  if (atCopy.length === 0) return {deleteUuid: undefined, removeBundle: true, leftover: undefined}
  return {
    deleteUuid: undefined,
    removeBundle: false,
    leftover: `${atCopy.map(vm => `${vm.name} (${vm.uuid})`).join(', ')} is registered at ${home}, and it is not the uuid the case registered, so the case left it and its bundle in place`
  }
}

// PowerShell's ConvertTo-Json writes a one-item array as a bare string and an empty one as null.
const asList = (value: unknown): unknown => (typeof value === 'string' ? [value] : value === null || value === undefined ? [] : value)
const ListField = z.preprocess(asList, z.array(z.string()))
const GuestLeftovers = z.object({pwsh: ListField, tasks: ListField})
export type GuestLeftovers = z.infer<typeof GuestLeftovers>

export function parseGuestLeftovers(text: string): GuestLeftovers {
  const json: unknown = (() => {
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`the leftover check printed text that is not JSON: ${text.slice(0, 200)}`)
    }
  })()
  const parsed = GuestLeftovers.safeParse(json)
  if (!parsed.success) throw new Error(`the leftover check printed an unexpected shape: ${text.slice(0, 200)}`)
  return parsed.data
}

export const leftoverText = (left: GuestLeftovers): string =>
  left.pwsh.length === 0 && left.tasks.length === 0 ? 'no guest pwsh and no vm task left' : `guest pwsh left: [${left.pwsh.join('; ')}], vm tasks left: [${left.tasks.join(', ')}]`
