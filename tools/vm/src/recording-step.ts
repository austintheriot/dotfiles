import {readFileSync} from 'node:fs'
import {z} from 'zod'

export const JsonText = z.string().transform((text, context) => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    context.addIssue({code: z.ZodIssueCode.custom, message: 'not JSON'})
    return z.NEVER
  }
})

const RecordingStep = z.object({step: z.union([z.string(), z.number()])})

export const readRecordingStep = (file: string) => String(JsonText.pipe(RecordingStep).parse(readFileSync(file, 'utf8')).step)
