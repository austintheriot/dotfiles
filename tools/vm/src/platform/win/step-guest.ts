import {createHash} from 'node:crypto'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {ScriptCwd} from './exec-core'
import {runToExit, type RunDeps, type RunOutput, type Token} from './exec'
import type {Share} from './share'
import {createTerminalTailer} from './tail'

export type StepOutcome = {kind: 'done'; inputs: Record<string, string>} | {kind: 'skipped'; reason: string}
export type StepRun = {body: string; token: Token; cwd: ScriptCwd; timeoutMs: number}

// The guest side of an image step: PowerShell text run in the base through the launcher, never through prlctl argv.
export interface IStepGuest {
  run(run: StepRun): RunOutput
}

export const runToExitGuest = (deps: RunDeps & {sleepSync: (ms: number) => void}, uuid: string, share: Share): IStepGuest => ({
  run: ({body, token, cwd, timeoutMs}) => runToExit(deps, uuid, {share, body: {kind: 'text', text: body}, cwd, token, stdin: undefined, timeoutMs})
})

const decoder = new TextDecoder()

// Every vm message that quotes guest text drops terminal control sequences first.
export const guestText = (bytes: Uint8Array): string => {
  const tailer = createTerminalTailer()
  const head = tailer.feed(bytes)
  const tail = tailer.end()
  return decoder.decode(new Uint8Array([...head, ...tail])).trim()
}

// A step whose scripts or settings change gets a new marker input, so the planner runs it again on every base.
export const contentInputs = (...parts: readonly unknown[]): Record<string, string> => ({content: createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)})

// Runs the script and returns its stdout. A nonzero guest code fails the step with what the guest wrote to stderr.
export function runChecked(guest: IStepGuest, run: StepRun, action: string): string {
  const result = guest.run(run)
  if (result.code !== 0) throw new VmError(`${action} failed in the base (guest exit ${result.code}): ${guestText(result.stderr) || 'no error text'}`, EXIT.unavailable)
  return decoder.decode(result.stdout)
}
