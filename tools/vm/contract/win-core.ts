import type {WinCapacity} from '../src/admission'

export type WinIsolation = {ok: true} | {ok: false; enabled: readonly string[]}
export type WinBaseFact =
  | {kind: 'unreadable'; reason: string}
  | {kind: 'missing'}
  | {kind: 'present'; state: string; provisioned: boolean; isolation: WinIsolation}
export type WinContractFacts = {
  parallels: boolean
  profile: {path: string; enablesWin: boolean}
  base: WinBaseFact
  network: {ready: true} | {ready: false; reason: string}
  freeBytes: number
  minFreeBytes: number
  slotHolder: string | undefined
}

const SHARED_APPLICATIONS = 'Shared Applications/enabled'
const GB = 1024 ** 3
const gigabytes = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`

function isolationReason(enabled: readonly string[], base: string): string {
  if (!enabled.includes(SHARED_APPLICATIONS)) return `isolation: ${enabled.join(', ')} on in ${base}; run vm image build win`
  const others = enabled.filter(item => item !== SHARED_APPLICATIONS)
  const also = others.length === 0 ? '' : `; also on: ${others.join(', ')}`
  return `isolation: ${SHARED_APPLICATIONS} is on in ${base}, and no prlctl flag turns it off${also}`
}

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
  if (!facts.profile.enablesWin)
    return `win not enabled: ${facts.profile.path} does not enable win, and vm exec, pull, and record read only that profile; add "platforms": {"win": {}}`
  const fromBase = baseReason(facts.base, base)
  if (fromBase !== undefined) return fromBase
  if (!facts.network.ready) return `pf anchor missing: ${facts.network.reason}; run sudo vm setup network`
  if (facts.freeBytes < facts.minFreeBytes) return `disk below threshold: ${gigabytes(facts.freeBytes)} free, the win cases need ${gigabytes(facts.minFreeBytes)}`
  if (facts.slotHolder !== undefined) return `slot busy: win slot 1 is held by ${facts.slotHolder}`
  return undefined
}

export const activationSkipReason = (capacity: WinCapacity): string | undefined => (capacity.kind === 'unlicensed' ? 'no license' : undefined)

export function meanAbsoluteDifference(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== right.length) throw new Error(`the images differ in size: ${left.length} bytes against ${right.length}`)
  if (left.length === 0) throw new Error('the images are empty')
  const total = left.reduce((sum, value, index) => sum + Math.abs(value - (right[index] ?? 0)), 0)
  return total / left.length
}

export function firstChangedFrame(frames: Uint8Array, frameBytes: number, threshold: number): number | undefined {
  if (frameBytes <= 0 || frames.length % frameBytes !== 0) throw new Error(`${frames.length} bytes is not a whole number of ${frameBytes}-byte frames`)
  const count = frames.length / frameBytes
  const first = frames.subarray(0, frameBytes)
  return Array.from({length: count}, (_, index) => index).find(index => meanAbsoluteDifference(first, frames.subarray(index * frameBytes, (index + 1) * frameBytes)) > threshold)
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
