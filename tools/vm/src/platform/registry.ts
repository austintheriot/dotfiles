import {EXIT} from '../config'
import type {PlatformName} from '../vm-types'
import type {IPlatform} from './types'

export type Registry = {enabled: readonly PlatformName[]; platforms: Partial<Record<PlatformName, IPlatform>>}
export type Refusal = {refuse: string; code: number}

export function buildRegistry(enabled: readonly PlatformName[], available: Record<'mac', () => IPlatform>): Registry {
  return {enabled, platforms: enabled.includes('mac') ? {mac: available.mac()} : {}}
}

export function platformFor(registry: Registry, name: PlatformName): IPlatform | Refusal {
  if (!registry.enabled.includes(name)) return {refuse: `the profile does not enable ${name}`, code: EXIT.config}
  return registry.platforms[name] ?? {refuse: `the ${name} platform is not available in this build`, code: EXIT.unavailable}
}
