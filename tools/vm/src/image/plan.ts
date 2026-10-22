import type {Marker, Markers, StepInputs, StepPolicy} from './steps'

const DAY_MS = 24 * 60 * 60 * 1000

export const markerAgeDays = (at: string, now: Date): number => (now.getTime() - Date.parse(at)) / DAY_MS

export const isCurrentAge = (age: number, maxAgeDays: number): boolean => age >= 0 && age <= maxAgeDays

const isLapsed = (policy: StepPolicy, marker: Marker, now: Date): boolean => policy.maxAgeDays !== undefined && !isCurrentAge(markerAgeDays(marker.at, now), policy.maxAgeDays)

function markerState(policy: StepPolicy, marker: Marker | undefined, now: Date): string | undefined {
  if (marker === undefined) return 'missing'
  if (!isLapsed(policy, marker, now)) return undefined
  const age = markerAgeDays(marker.at, now)
  return Number.isFinite(age) ? `${Math.floor(age)} days old` : 'unreadable'
}

export function stepWarnings(policies: readonly StepPolicy[], markers: Markers, now: Date): string[] {
  return policies.flatMap(policy => {
    const state = policy.warning === undefined ? undefined : markerState(policy, markers[policy.step], now)
    return policy.warning === undefined || state === undefined ? [] : [policy.warning.replace('{state}', state)]
  })
}

const sameInputs = (left: StepInputs, right: StepInputs) => {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  return [...keys].every(key => left[key] === right[key])
}

export type ImagePlan = {run: string[]; skipped: {step: string; reason: string}[]}

type PlanState = ImagePlan & {invalidated: boolean}

export function planImageBuild(
  policies: readonly StepPolicy[],
  markers: Markers,
  current: Partial<Record<string, StepInputs>>,
  options: {checkout: boolean; now: Date}
): ImagePlan {
  const isDue = (policy: StepPolicy, invalidated: boolean): boolean => {
    const marker = markers[policy.step]
    const inputs = current[policy.step]
    return policy.rerun === 'always' || invalidated || marker === undefined || isLapsed(policy, marker, options.now) || (inputs !== undefined && !sameInputs(marker.inputs, inputs))
  }
  const planned = policies.reduce<PlanState>(
    (state, policy) => {
      if (!isDue(policy, state.invalidated)) return state
      if (policy.needsCheckout === true && !options.checkout) return {...state, skipped: [...state.skipped, {step: policy.step, reason: 'no --checkout given'}]}
      return {...state, run: [...state.run, policy.step], invalidated: state.invalidated || policy.invalidatesLater === true}
    },
    {run: [], skipped: [], invalidated: false}
  )
  return {run: planned.run, skipped: planned.skipped}
}
