import {z} from 'zod'
import {MAC_BASE} from '../naming'

export type StepPolicy = {step: string; rerun: 'when-due' | 'always'; maxAgeDays?: number; needsCheckout?: boolean; invalidatesLater?: boolean; warning?: string}

export const APPROVE_MAX_AGE_DAYS = 28

// The step order is the build order. {state} in a warning is the state of the step's marker.
export const MAC_STEPS: readonly StepPolicy[] = [
  {step: 'provision', rerun: 'when-due', invalidatesLater: true},
  {step: 'grant', rerun: 'when-due'},
  {step: 'audio', rerun: 'when-due'},
  {
    step: 'approve',
    rerun: 'when-due',
    maxAgeDays: APPROVE_MAX_AGE_DAYS,
    warning: `WARNING: the screen-capture approval in ${MAC_BASE} is {state}; recordings can show a permission prompt. Run vm image approve mac.`
  },
  {step: 'warm', rerun: 'when-due', needsCheckout: true},
  {step: 'signin', rerun: 'always'}
]

export const stepNames = (policies: readonly StepPolicy[]): string[] => policies.map(policy => policy.step)

export type StepInputs = Record<string, string>

const Marker = z.object({at: z.string(), inputs: z.record(z.string())})
export type Marker = z.infer<typeof Marker>
export type Markers = Partial<Record<string, Marker>>

export function parseMarkerListing(text: string, steps: readonly string[]): Markers {
  const entries = text.split('\n').flatMap(line => {
    const [step = '', json = ''] = line.split('\t')
    if (!steps.includes(step)) return []
    try {
      const marker = Marker.safeParse(JSON.parse(json))
      return marker.success ? [[step, marker.data] as const] : []
    } catch {
      return []
    }
  })
  return Object.fromEntries(entries)
}

const GoogleImageState = z.object({state: z.enum(['signed-in', 'signed-out', 'unknown']), at: z.string()})
export type GoogleImageState = z.infer<typeof GoogleImageState>

const BaseImageState = z.object({steps: z.record(Marker), google: GoogleImageState.optional()})
export type BaseImageState = {steps: Markers; google?: GoogleImageState}
export type HostImageState = {bases: Partial<Record<string, BaseImageState>>}

const KeyedState = z.object({bases: z.record(BaseImageState)})

const baseEntry = (parsed: z.infer<typeof BaseImageState>): BaseImageState => (parsed.google === undefined ? {steps: parsed.steps} : {steps: parsed.steps, google: parsed.google})

// Before the state was keyed by base, the file held the one base then named pr-qa-base, which is pr-qa-base-mac now.
export function parseHostImageState(json: unknown): HostImageState {
  const keyed = KeyedState.safeParse(json)
  if (keyed.success) return {bases: Object.fromEntries(Object.entries(keyed.data.bases).map(([base, entry]) => [base, baseEntry(entry)]))}
  const old = BaseImageState.safeParse(json)
  return old.success ? {bases: {[MAC_BASE]: baseEntry(old.data)}} : {bases: {}}
}

export const EMPTY_BASE_STATE: BaseImageState = {steps: {}}
