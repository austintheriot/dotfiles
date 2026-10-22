import {readdirSync} from 'node:fs'
import {LEASE_DIR} from './config'
import {diagnose, type Check, type DoctorFacts, type PlatformFacts} from './doctor-core'
import {hostFreeBytes} from './leases'
import {parseVmName, PLATFORM_NAMES, type PlatformName} from './naming'
import type {Registry} from './platform/registry'
import {profileStatus} from './profile'
import {errorText} from './errors'

function bareLeases(dir: string): string[] {
  try {
    return readdirSync(dir).filter(file => file.endsWith('.json') && parseVmName(file.slice(0, -'.json'.length))?.kind === 'legacy')
  } catch {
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
    console.error(`vm: could not list the mac VMs to look for bare names: ${errorText(error)}`)
    return []
  }
}

function platformFacts(registry: Registry, name: PlatformName): PlatformFacts | undefined {
  if (name === 'win') return {platform: 'win', available: false}
  return registry.platforms.mac?.doctorFacts()
}

export function gatherFacts(env: Record<string, string | undefined>, registry: Registry, requested: PlatformName | undefined): DoctorFacts {
  const wanted = PLATFORM_NAMES.filter(name => registry.enabled.includes(name))
  const perPlatform = Object.fromEntries(wanted.flatMap(name => {
    const facts = platformFacts(registry, name)
    return facts === undefined ? [] : [[name, facts] as const]
  }))
  return {
    enabled: registry.enabled,
    ...(requested === undefined ? {} : {requested}),
    perPlatform,
    profile: profileStatus(env),
    disk: {freeBytes: hostFreeBytes()},
    legacy: {bareVms: bareVms(registry), bareLeases: bareLeases(LEASE_DIR)}
  }
}

export const doctor = (env: Record<string, string | undefined>, registry: Registry, requested: PlatformName | undefined): Check[] =>
  diagnose(gatherFacts(env, registry, requested), new Date())

export function printChecks(checks: Check[]): number {
  const width = Math.max(...checks.map(check => check.name.length))
  for (const check of checks) {
    console.log(`${check.ok ? 'ok     ' : 'MISSING'}  ${check.name.padEnd(width)}  ${check.detail}${check.ok ? '' : `\n         ${''.padEnd(width)}  fix: ${check.fix}`}`)
  }
  const missing = checks.filter(check => !check.ok)
  console.log(missing.length === 0 ? '\nThis Mac is ready for QA VMs.' : `\n${missing.length} missing. Fix them in order, then run vm doctor again.`)
  return missing.length === 0 ? 0 : (missing.find(check => check.exit !== undefined)?.exit ?? 1)
}
