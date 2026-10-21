import {EXIT} from './config'
import {VmError} from './errors'

const PLATFORM_NAMES = ['mac', 'win'] as const

export type PlatformName = (typeof PLATFORM_NAMES)[number]
export type VmId = {pr: number; platform: PlatformName}
export type ParsedVmName = {kind: 'current' | 'legacy'; id: VmId}

export const LEGACY_BASE = 'pr-qa-base'

const CURRENT_PATTERN = /^pr-qa-([1-9][0-9]*)-(mac|win)$/
const LEGACY_PATTERN = /^pr-qa-([1-9][0-9]*)$/

const isPlatformName = (value: string): value is PlatformName => PLATFORM_NAMES.some(name => name === value)

export function vmName(id: VmId): string {
  if (!Number.isSafeInteger(id.pr) || id.pr < 1) throw new VmError(`a PR number must be a positive integer, got ${id.pr}`, EXIT.usage)
  return `pr-qa-${id.pr}-${id.platform}`
}

export function parseVmName(name: string): ParsedVmName | undefined {
  const current = CURRENT_PATTERN.exec(name)
  if (current?.[1] !== undefined && current[2] !== undefined && isPlatformName(current[2])) {
    return {kind: 'current', id: {pr: Number(current[1]), platform: current[2]}}
  }
  const legacy = LEGACY_PATTERN.exec(name)
  if (legacy?.[1] !== undefined) return {kind: 'legacy', id: {pr: Number(legacy[1]), platform: 'mac'}}
  return undefined
}

export function baseName(platform: PlatformName, slot?: number): string {
  if (platform === 'mac') return 'pr-qa-base-mac'
  if (slot === undefined) throw new VmError('a win base image needs a slot number', EXIT.usage)
  if (!Number.isSafeInteger(slot) || slot < 1) throw new VmError(`a win base slot must be a positive integer, got ${slot}`, EXIT.usage)
  return `pr-qa-base-win-${slot}`
}
