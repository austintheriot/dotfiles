import {existsSync, readFileSync} from 'node:fs'
import {EXIT} from './config'
import {VmError} from './errors'
import type {PlatformName} from './naming'
import type {Refusal} from './platform/registry'
import {DEFAULT_PROFILE, enabledPlatforms, parseProfile, type LoadedProfile, type ProfileStatus} from './profile-core'

// Every reader takes the profile path explicitly. Only main chooses it, through profilePathDecision, so no reader can pick
// up VM_PROFILE on its own for a command that runs outside the agent sandbox.
function readProfile(path: string): LoadedProfile | {kind: 'invalid'; path: string; reason: string} {
  if (!existsSync(path)) return {profile: DEFAULT_PROFILE, source: {kind: 'defaults', path}, warnings: []}
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return {kind: 'invalid', path, reason: `cannot read it: ${error instanceof Error ? error.message : String(error)}`}
  }
  const parsed = parseProfile(text)
  return parsed.ok ? {profile: parsed.value, source: {kind: 'file', path}, warnings: parsed.warnings} : {kind: 'invalid', path, reason: parsed.reason}
}

export function profileStatus(path: string): ProfileStatus {
  const read = readProfile(path)
  return 'source' in read ? read.source : read
}

export function loadProfile(path: string): LoadedProfile {
  const read = readProfile(path)
  if ('source' in read) return read
  throw new VmError(`the vm profile ${read.path} is invalid: ${read.reason}`, EXIT.config)
}

export type InvalidProfile = {path: string; reason: string}

// An invalid profile must not stop commands that never read it, so the platform list falls back to the default.
// The reason travels with the list so a refusal that the invalid profile caused can say so.
export function enabledPlatformsFor(path: string): {enabled: PlatformName[]; invalid?: InvalidProfile; warnings: string[]} {
  const read = readProfile(path)
  if ('source' in read) return {enabled: enabledPlatforms(read.profile), warnings: read.warnings}
  return {enabled: enabledPlatforms(DEFAULT_PROFILE), invalid: {path: read.path, reason: read.reason}, warnings: []}
}

export function explainRefusal(refusal: Refusal, invalid: InvalidProfile | undefined): string {
  if (invalid === undefined || refusal.code !== EXIT.config) return refusal.refuse
  return `the vm profile ${invalid.path} is invalid: ${invalid.reason}`
}
