import {z} from 'zod'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {BaseImageState} from '../../image/steps'

export type ParallelsEdition = 'pro' | 'business' | 'standard'

const DAY_MS = 24 * 60 * 60 * 1000
const STAMP_SHOWN = 12
const EDITIONS: readonly ParallelsEdition[] = ['pro', 'business', 'standard']
// prlsrvctl info --json has a License section with no edition, so the edition comes from prlsrvctl info --license --json.
const LicenseInfo = z.object({edition: z.string()}).passthrough()

// The license shape was measured on Parallels Desktop 27.0.3 (2026-10-26). Unknown text throws,
// so doctor shows a read error and never a pass it cannot back.
export function parseParallelsVersion(text: string): string {
  const version = /^prlctl version (\d+(?:\.\d+)+)/.exec(text.trim())?.[1]
  if (version === undefined) throw new VmError(`prlctl --version printed ${JSON.stringify(text.trim())}, which has no version vm can read`, EXIT.unavailable)
  return version
}

export function parseParallelsEdition(json: string): ParallelsEdition {
  const parsed = LicenseInfo.safeParse(JSON.parse(json))
  const edition = parsed.success ? EDITIONS.find(name => name === parsed.data.edition.toLowerCase()) : undefined
  if (edition === undefined) throw new VmError('prlsrvctl info --license --json names no Parallels edition that vm knows (pro, business, or standard)', EXIT.unavailable)
  return edition
}

// The guest prints the LicenseStatus of its Windows product: 1 is Licensed. Not measured: Task 20 runs it on an activated and an unactivated guest.
export const ACTIVATION_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$vmProduct = Get-CimInstance -ClassName SoftwareLicensingProduct -Filter \"PartialProductKey IS NOT NULL AND ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f'\" | Select-Object -First 1",
  '[Console]::Out.Write([string]$vmProduct.LicenseStatus)'
].join('\n')

export function parseActivation(text: string): boolean | undefined {
  const status = text.trim()
  if (!/^\d+$/.test(status)) return undefined
  return status === '1'
}

// Every image step ends with the base suspended or stopped, so the newest marker is when the base last ran.
export function daysSinceLastStep(state: BaseImageState, now: Date): number | undefined {
  const times = Object.values(state.steps).flatMap(marker => (marker === undefined ? [] : [Date.parse(marker.at)]))
  if (times.length === 0) return undefined
  return Math.floor((now.getTime() - Math.max(...times)) / DAY_MS)
}

export function imageVersionsText(state: BaseImageState): string | undefined {
  const provision = state.steps.provision
  if (provision === undefined) return undefined
  const inputs = Object.entries(provision.inputs).map(([name, value]) => `${name} ${name === 'guestTools' ? value.slice(0, STAMP_SHOWN) : value}`)
  return `provisioned ${provision.at}: ${inputs.join(', ')}`
}
