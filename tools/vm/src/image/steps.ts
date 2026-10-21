import {z} from 'zod'

export type ImageStep = 'provision' | 'grant' | 'approve' | 'warm' | 'signin'
export const IMAGE_STEPS: readonly ImageStep[] = ['provision', 'grant', 'approve', 'warm', 'signin']
export type StepInputs = Record<string, string>

const Marker = z.object({at: z.string(), inputs: z.record(z.string())})
export type Marker = z.infer<typeof Marker>
export type Markers = Partial<Record<ImageStep, Marker>>

const isStep = (value: string): value is ImageStep => (IMAGE_STEPS as readonly string[]).includes(value)

export function parseMarkerListing(text: string): Markers {
  const markers: Markers = {}
  for (const line of text.split('\n')) {
    const [step = '', json = ''] = line.split('\t')
    if (!isStep(step)) continue
    try {
      const marker = Marker.safeParse(JSON.parse(json))
      if (marker.success) markers[step] = marker.data
    } catch {
      continue
    }
  }
  return markers
}

const HostImageState = z.object({
  steps: z.record(Marker).transform(steps => Object.fromEntries(Object.entries(steps).filter(([step]) => isStep(step))) as Markers),
  google: z.object({state: z.enum(['signed-in', 'signed-out', 'unknown']), at: z.string()}).optional()
})
export type HostImageState = {steps: Markers; google?: {state: 'signed-in' | 'signed-out' | 'unknown'; at: string}}

export function parseHostImageState(text: string | undefined): HostImageState {
  if (text === undefined) return {steps: {}}
  try {
    const parsed = HostImageState.safeParse(JSON.parse(text))
    if (!parsed.success) return {steps: {}}
    return parsed.data.google === undefined ? {steps: parsed.data.steps} : {steps: parsed.data.steps, google: parsed.data.google}
  } catch {
    return {steps: {}}
  }
}
