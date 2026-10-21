import {z} from 'zod'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {RunResult} from '../../proc'
import type {HypervisorVm, VmState} from '../../vm-types'

const TartList = z.array(z.object({Name: z.string(), State: z.string()}))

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

// Expects the result of `tart list --format json`.
export function readTartList(result: RunResult): HypervisorVm[] {
  if (result.code !== 0) throw new VmError(`tart list failed: ${result.stderr.trim() || `exit ${result.code}`}`, EXIT.unavailable)
  const parsed = TartList.safeParse(parseJson(result.stdout))
  if (!parsed.success) throw new VmError(`tart list returned an unexpected shape: ${parsed.error.issues[0]?.message ?? 'not JSON'}`, EXIT.unavailable)
  return parsed.data.map(entry => ({name: entry.Name, state: TART_STATES.get(entry.State) ?? 'transitioning'}))
}
