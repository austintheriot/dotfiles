import {homedir} from 'node:os'
import {readdirSync} from 'node:fs'
import {output, warn} from './proc'
import {LEASE_DIR} from './config'
import {diagnose, parseLocalSnapshots, type Check, type DoctorFacts, type PlatformFacts} from './doctor-core'
import {hostFreeBytes} from './leases'
import {parseVmName, PLATFORM_NAMES, type PlatformName} from './naming'
import type {Registry} from './platform/registry'
import {profileStatus} from './profile'
import {resolveProfilePath} from './profile-core'
import {errorText} from './errors'

function bareLeases(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.json') && parseVmName(file.slice(0, -'.json'.length))?.kind === 'legacy')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    warn(`could not read the lease directory ${dir} to look for bare names: ${errorText(error)}`)
    return []
  }
}

function bareVms(registry: Registry): string[] {
  const mac = registry.platforms.mac
  if (mac === undefined) return []
  try {
    return mac.hypervisor
      .listVms()
      .map(vm => vm.name)
      .filter(name => parseVmName(name)?.kind === 'legacy')
  } catch (error) {
    warn(`could not list the mac VMs to look for bare names: ${errorText(error)}`)
    return []
  }
}

function platformFacts(registry: Registry, name: PlatformName): PlatformFacts | undefined {
  if (name === 'win') return {platform: 'win', available: false}
  return registry.platforms.mac?.doctorFacts()
}

const SNAPSHOT_QUERY_TIMEOUT_MS = 10_000

export type DoctorShell = {freeBytes: () => number; leaseDir: string; localSnapshots: () => string}

export const HOST_SHELL: DoctorShell = {freeBytes: hostFreeBytes, leaseDir: LEASE_DIR, localSnapshots: () => output(['/usr/bin/tmutil', 'listlocalsnapshots', '/'], {timeoutMs: SNAPSHOT_QUERY_TIMEOUT_MS})}

function snapshotFacts(shell: DoctorShell): DoctorFacts['snapshots'] {
  try {
    return {names: parseLocalSnapshots(shell.localSnapshots())}
  } catch (error) {
    return {error: errorText(error)}
  }
}

function diskFacts(shell: DoctorShell): DoctorFacts['disk'] {
  try {
    return {freeBytes: shell.freeBytes()}
  } catch (error) {
    return {error: errorText(error)}
  }
}

export function gatherFacts(env: Record<string, string | undefined>, registry: Registry, requested: PlatformName | undefined, shell: DoctorShell): DoctorFacts {
  const wanted = PLATFORM_NAMES.filter(name => registry.enabled.includes(name))
  const perPlatform = Object.fromEntries(wanted.flatMap(name => {
    const facts = platformFacts(registry, name)
    return facts === undefined ? [] : [[name, facts] as const]
  }))
  return {
    enabled: registry.enabled,
    ...(requested === undefined ? {} : {requested}),
    perPlatform,
    profile: profileStatus(resolveProfilePath(env, homedir())),
    disk: diskFacts(shell),
    legacy: {bareVms: bareVms(registry), bareLeases: bareLeases(shell.leaseDir)},
    snapshots: snapshotFacts(shell)
  }
}

export const doctor = (env: Record<string, string | undefined>, registry: Registry, requested: PlatformName | undefined): Check[] =>
  diagnose(gatherFacts(env, registry, requested, HOST_SHELL), new Date())

export const checkedPlatforms = (registry: Registry, requested: PlatformName | undefined): readonly PlatformName[] => requested === undefined ? registry.enabled : [requested]

export function exitCodeOf(checks: readonly Check[]): number {
  for (const check of checks) if (!check.ok) return check.exit
  return 0
}

export function printChecks(checks: Check[], checked: readonly PlatformName[]): number {
  const width = Math.max(...checks.map(check => check.name.length))
  for (const check of checks) {
    console.log(`${check.ok ? 'ok     ' : 'MISSING'}  ${check.name.padEnd(width)}  ${check.detail}${check.ok ? '' : `\n         ${''.padEnd(width)}  fix: ${check.fix}`}`)
  }
  const missing = checks.filter(check => !check.ok)
  console.log(missing.length === 0 ? `\nThis host is ready for ${checked.join(' and ')} QA VMs.` : `\n${missing.length} missing. Fix them in order, then run vm doctor again.`)
  return exitCodeOf(checks)
}
