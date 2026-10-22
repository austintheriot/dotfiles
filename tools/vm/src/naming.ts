import {join} from 'node:path'
import {EXIT, PULL_DIR} from './config'
import {VmError} from './errors'

export const PLATFORM_NAMES = ['mac', 'win'] as const

export type PlatformName = (typeof PLATFORM_NAMES)[number]
export type VmId = {pr: number; platform: PlatformName}
export type ParsedVmName = {kind: 'current' | 'legacy'; id: VmId}

export const LEGACY_BASE = 'pr-qa-base'
export const MAC_BASE = 'pr-qa-base-mac'

const CURRENT_PATTERN = /^pr-qa-([1-9][0-9]*)-(mac|win)$/
const LEGACY_PATTERN = /^pr-qa-([1-9][0-9]*)$/

export const isPlatformName = (value: string): value is PlatformName => PLATFORM_NAMES.some(name => name === value)

export const notEnabledReason = (name: PlatformName): string => `the profile does not enable ${name}`
export const unavailableReason = (name: PlatformName): string => `the ${name} platform is not available in this build`

export function vmName(id: VmId): string {
  if (!Number.isSafeInteger(id.pr) || id.pr < 1) throw new VmError(`a PR number must be a positive integer, got ${id.pr}`, EXIT.usage)
  return `pr-qa-${id.pr}-${id.platform}`
}

export function legacyVmName(id: VmId): string {
  vmName(id)
  return `pr-qa-${id.pr}`
}

// A PR past the safe integer range would round to a different PR, and so to another VM.
const safePr = (digits: string | undefined): number | undefined => {
  const pr = Number(digits)
  return digits !== undefined && Number.isSafeInteger(pr) ? pr : undefined
}

export function parseVmName(name: string): ParsedVmName | undefined {
  const current = CURRENT_PATTERN.exec(name)
  const currentPr = safePr(current?.[1])
  if (currentPr !== undefined && current?.[2] !== undefined && isPlatformName(current[2])) return {kind: 'current', id: {pr: currentPr, platform: current[2]}}
  const legacyPr = safePr(LEGACY_PATTERN.exec(name)?.[1])
  return legacyPr === undefined ? undefined : {kind: 'legacy', id: {pr: legacyPr, platform: 'mac'}}
}

export function baseName(platform: PlatformName, slot?: number): string {
  if (platform === 'mac') return MAC_BASE
  if (slot === undefined) throw new VmError('a win base image needs a slot number', EXIT.usage)
  if (!Number.isSafeInteger(slot) || slot < 1) throw new VmError(`a win base slot must be a positive integer, got ${slot}`, EXIT.usage)
  return `pr-qa-base-win-${slot}`
}

declare const stepNameBrand: unique symbol
export type StepName = string & {readonly [stepNameBrand]: true}
export type StepNameDecision = {ok: true; step: StepName} | {ok: false; reason: string}

const STEP_PATTERN = /^[A-Za-z0-9-]{1,32}$/

// Only stepNameDecision makes a StepName, so a holder has proof the step is one path component with no dot or slash.
export function stepNameDecision(value: unknown): StepNameDecision {
  if (typeof value === 'string' && STEP_PATTERN.test(value)) return {ok: true, step: value as StepName}
  return {ok: false, reason: `a step name is 1 to 32 letters, digits, or dashes, got ${JSON.stringify(value)}`}
}

export function requireStepName(value: string): StepName {
  const decision = stepNameDecision(value)
  if (!decision.ok) throw new VmError(decision.reason, EXIT.usage)
  return decision.step
}

export const recordOutput = (id: VmId, step: StepName, root: string = PULL_DIR): string => join(root, `${vmName(id)}-step-${step}.mp4`)
