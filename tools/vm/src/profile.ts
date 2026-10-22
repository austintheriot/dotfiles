import {existsSync, readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {EXIT, VM_ROOT} from './config'
import {pullDenyList} from './host-paths'
import {VmError} from './errors'
import type {PlatformName} from './naming'
import type {Refusal} from './platform/registry'
import {DEFAULT_PROFILE, enabledPlatforms, parseProfile, resolveProfilePath, type LoadedProfile, type ProfileStatus} from './profile-core'

function readProfile(env: Record<string, string | undefined>, home: string): LoadedProfile | {kind: 'invalid'; path: string; reason: string} {
  const path = resolveProfilePath(env, home)
  if (!existsSync(path)) return {profile: DEFAULT_PROFILE, source: {kind: 'defaults', path}}
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return {kind: 'invalid', path, reason: `cannot read it: ${error instanceof Error ? error.message : String(error)}`}
  }
  const parsed = parseProfile(text, {home, denied: pullDenyList({home, vmRoots: [VM_ROOT]})})
  return parsed.ok ? {profile: parsed.value, source: {kind: 'file', path}} : {kind: 'invalid', path, reason: parsed.reason}
}

export function profileStatus(env: Record<string, string | undefined>, home: string = homedir()): ProfileStatus {
  const read = readProfile(env, home)
  return 'source' in read ? read.source : read
}

export function loadProfile(env: Record<string, string | undefined>, home: string = homedir()): LoadedProfile {
  const read = readProfile(env, home)
  if ('source' in read) return read
  throw new VmError(`the vm profile ${read.path} is invalid: ${read.reason}`, EXIT.config)
}


export type InvalidProfile = {path: string; reason: string}

// An invalid profile must not stop commands that never read it, so the platform list falls back to the default.
// The reason travels with the list so a refusal that the invalid profile caused can say so.
export function enabledPlatformsFor(env: Record<string, string | undefined>, home: string = homedir()): {enabled: PlatformName[]; invalid?: InvalidProfile} {
  const read = readProfile(env, home)
  if ('source' in read) return {enabled: enabledPlatforms(read.profile)}
  return {enabled: enabledPlatforms(DEFAULT_PROFILE), invalid: {path: read.path, reason: read.reason}}
}

export function explainRefusal(refusal: Refusal, invalid: InvalidProfile | undefined): string {
  if (invalid === undefined || refusal.code !== EXIT.config) return refusal.refuse
  return `the vm profile ${invalid.path} is invalid: ${invalid.reason}`
}
