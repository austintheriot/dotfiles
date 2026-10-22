import {existsSync, readFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {EXIT} from './config'
import {VmError} from './errors'
import type {PlatformName} from './naming'
import {DEFAULT_PROFILE, enabledPlatforms, parseProfile, resolveProfilePath, type LoadedProfile, type ProfileStatus} from './profile-core'

function readProfile(env: Record<string, string | undefined>, home: string): LoadedProfile | {kind: 'invalid'; path: string; reason: string} {
  const path = resolveProfilePath(env, home)
  if (!existsSync(path)) return {profile: DEFAULT_PROFILE, source: {kind: 'defaults', path}}
  const parsed = parseProfile(readFileSync(path, 'utf8'))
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

// An invalid profile must not stop commands that never read it, so the platform list falls back to the default.
export function enabledPlatformsFor(env: Record<string, string | undefined>, home: string = homedir()): PlatformName[] {
  const read = readProfile(env, home)
  return enabledPlatforms('source' in read ? read.profile : DEFAULT_PROFILE)
}
