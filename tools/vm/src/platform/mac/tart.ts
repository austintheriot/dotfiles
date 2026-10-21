import {z} from 'zod'
import {QA_VM, type Vm} from '../../lease'

const TartList = z.array(z.object({Name: z.string(), State: z.string()}))

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// Expects `tart list --format json`.
export function parseTartList(json: string): Vm[] {
  const parsed = TartList.safeParse(parseJson(json))
  if (!parsed.success) throw new Error(`tart list returned an unexpected shape: ${parsed.error.issues[0]?.message ?? 'not JSON'}`)
  return parsed.data.flatMap(entry => (QA_VM.test(entry.Name) ? [{name: entry.Name, running: entry.State === 'running'}] : []))
}
