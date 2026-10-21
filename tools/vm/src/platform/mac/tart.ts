import {z} from 'zod'
import type {HypervisorVm, VmState} from '../../vm-types'

const TartList = z.array(z.object({Name: z.string(), State: z.string(), Source: z.string().optional()}))

const TART_STATES = new Map<string, VmState>([
  ['running', 'running'],
  ['stopped', 'stopped'],
  ['suspended', 'suspended']
])

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// Expects `tart list --format json`.
export function parseTartList(json: string): HypervisorVm[] {
  const parsed = TartList.safeParse(parseJson(json))
  if (!parsed.success) throw new Error(`tart list returned an unexpected shape: ${parsed.error.issues[0]?.message ?? 'not JSON'}`)
  return parsed.data.map(entry => ({
    name: entry.Name,
    state: TART_STATES.get(entry.State) ?? 'transitioning',
    ...(entry.Source === undefined ? {} : {source: entry.Source})
  }))
}
