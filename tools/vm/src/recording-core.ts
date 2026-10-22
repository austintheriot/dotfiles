import {z} from 'zod'
import {stepNameDecision, type StepName} from './naming'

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

// The guest writes recording.json, so its step is untrusted. The StepName brand is the guard for every host path built from
// a step: only a 1 to 32 character name of letters, digits, and dashes passes, so the step cannot name a directory outside.
export function keptStepDecision(recordingJson: string | undefined): KeptStep {
  const recorded = guestStep(recordingJson)
  if (recorded === undefined) return {ok: false, reason: 'the guest recording.json names no step, so vm kept nothing'}
  const decision = stepNameDecision(String(recorded))
  if (!decision.ok) return {ok: false, reason: `the guest recording names step ${JSON.stringify(recorded)}, which is not a step name (${decision.reason}), so vm kept nothing`}
  return {ok: true, step: decision.step}
}
