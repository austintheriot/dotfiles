import {EXIT} from '../config'
import {notEnabledReason, unavailableReason, type PlatformName} from '../naming'
import type {Hypervisors, IPlatform} from './types'

export type Registry = {enabled: readonly PlatformName[]; platforms: Partial<Record<PlatformName, IPlatform>>}
export type Refusal = {refuse: string; code: number}

export function buildRegistry(enabled: readonly PlatformName[], available: Record<'mac', () => IPlatform>): Registry {
  return {enabled, platforms: enabled.includes('mac') ? {mac: available.mac()} : {}}
}

export function platformFor(registry: Registry, name: PlatformName): IPlatform | Refusal {
  if (!registry.enabled.includes(name)) return {refuse: notEnabledReason(name), code: EXIT.config}
  return registry.platforms[name] ?? {refuse: unavailableReason(name), code: EXIT.unavailable}
}

export const hypervisorOf = (platform: IPlatform): Hypervisors => (platform.name === 'mac' ? {mac: platform.hypervisor} : {win: platform.hypervisor})

export const enabledHypervisors = (registry: Registry): Hypervisors =>
  Object.values(registry.platforms).reduce<Hypervisors>((all, platform) => ({...all, ...hypervisorOf(platform)}), {})
