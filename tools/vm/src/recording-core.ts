import {z} from 'zod'
import type {StepName} from './naming'

export const JsonText = z.string().transform((text, context) => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    context.addIssue({code: z.ZodIssueCode.custom, message: 'not JSON'})
    return z.NEVER
  }
})

const RecordedStep = z.object({step: z.union([z.string(), z.number()])})

export type KeptStep = {ok: true; step: StepName} | {ok: false; reason: string}

function guestStep(recordingJson: string | undefined): string | number | undefined {
  if (recordingJson === undefined) return undefined
  const parsed = JsonText.pipe(RecordedStep).safeParse(recordingJson)
  return parsed.success ? parsed.data.step : undefined
}

// The guest writes recording.json, so its step is never trusted as a path: vm keeps the step under the name it started itself.
export function keptStepDecision(started: StepName | undefined, recordingJson: string | undefined): KeptStep {
  if (started === undefined) return {ok: false, reason: 'vm record start did not record a step for this VM on this host, so vm kept nothing'}
  const recorded = guestStep(recordingJson)
  if (recorded === undefined) return {ok: false, reason: 'the guest recording.json names no step, so vm kept nothing'}
  if (String(recorded) !== started) return {ok: false, reason: `the guest recording names step ${JSON.stringify(recorded)}, but vm record start started step ${started}, so vm kept nothing`}
  return {ok: true, step: started}
}
