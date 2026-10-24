import {EXIT} from '../config'
import {notEnabledReason, PLATFORM_NAMES, type PlatformName} from '../naming'
import type {Hypervisors, IPlatform} from './types'

// A factory names why this host cannot run its platform, such as a missing hypervisor, instead of building it.
export type Unavailable = {unavailable: string}
export type PlatformBuild = IPlatform | Unavailable
export type Registry = {enabled: readonly PlatformName[]; platforms: Partial<Record<PlatformName, IPlatform>>; unavailable: Partial<Record<PlatformName, string>>}
export type Refusal = {refuse: string; code: number}

const isUnavailable = (build: PlatformBuild): build is Unavailable => 'unavailable' in build

export function buildRegistry(enabled: readonly PlatformName[], available: Record<PlatformName, () => PlatformBuild>): Registry {
  const registry: Registry = {enabled, platforms: {}, unavailable: {}}
  for (const name of PLATFORM_NAMES.filter(candidate => enabled.includes(candidate))) {
    const build = available[name]()
    if (isUnavailable(build)) registry.unavailable[name] = build.unavailable
    else registry.platforms[name] = build
  }
  return registry
}

export function platformFor(registry: Registry, name: PlatformName): IPlatform | Refusal {
  if (!registry.enabled.includes(name)) return {refuse: notEnabledReason(name), code: EXIT.config}
  const platform = registry.platforms[name]
  if (platform !== undefined) return platform
  return {refuse: registry.unavailable[name] ?? `vm built no ${name} platform`, code: EXIT.unavailable}
}

export const hypervisorOf = (platform: IPlatform): Hypervisors => (platform.name === 'mac' ? {mac: platform.hypervisor} : {win: platform.hypervisor})

export const enabledHypervisors = (registry: Registry): Hypervisors =>
  Object.values(registry.platforms).reduce<Hypervisors>((all, platform) => ({...all, ...hypervisorOf(platform)}), {})
