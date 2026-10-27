import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {IPrlctl} from './prlctl'

export const DESKTOP_USER_QUERY = '(Get-CimInstance Win32_ComputerSystem).UserName'
// Not measured: how long the automatic sign-in takes after the Parallels agent answers. The bound only ends a wait
// for a sign-in that never happens, such as a base with automatic sign-in off.
export const DESKTOP_USER_DEADLINE_MS = 3 * 60_000
const DESKTOP_USER_POLL_MS = 2000

export type DesktopUserDeps = {prlctl: IPrlctl; clock: () => number; sleep: (ms: number) => Promise<void>}

const decoder = new TextDecoder()

// Windows PowerShell is the one shell in every base, before provision installs pwsh 7. It runs as SYSTEM, which sees
// the console user of the interactive session. An empty answer means no user yet. A failed exec is not a sign-in state,
// so it throws at once instead of counting as "no user" for the whole bound. The one exception is the exec flake, which
// 20b measured on the first query just after the agent answered (2026-10-27), in a GetRetCode and a GetResult form:
// it is asked again a few times.
const EXEC_FLAKE = /PrlJob_Get(RetCode|Result): Invalid argument/
const MAX_FLAKE_ASKS = 3

type Answer = {kind: 'user'; user: string} | {kind: 'flake'; error: VmError}

function askDesktopUser(prlctl: IPrlctl, uuid: string, vm: string): Answer {
  const result = prlctl.execSync(uuid, 'system', ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DESKTOP_USER_QUERY])
  if (result.hostCode === 0) return {kind: 'user', user: decoder.decode(result.stdout).trim()}
  const error = new VmError(`vm could not ask ${vm} for its desktop user: prlctl exec exited ${result.hostCode}: ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
  if (EXEC_FLAKE.test(result.stderr)) return {kind: 'flake', error}
  throw error
}

// Returns the signed-in desktop user as Windows names it, such as PC\austin.
export async function waitForDesktopUser(deps: DesktopUserDeps, uuid: string, vm: string): Promise<string> {
  const deadline = deps.clock() + DESKTOP_USER_DEADLINE_MS
  const poll = async (flakes: number): Promise<string> => {
    const answer = askDesktopUser(deps.prlctl, uuid, vm)
    if (answer.kind === 'flake' && flakes + 1 >= MAX_FLAKE_ASKS) throw answer.error
    if (answer.kind === 'user' && answer.user !== '') return answer.user
    if (deps.clock() >= deadline)
      throw new VmError(`${vm} has no desktop user signed in after ${DESKTOP_USER_DEADLINE_MS / 60_000} minutes; turn on automatic sign-in in the base, then run the command again`, EXIT.unavailable)
    await deps.sleep(DESKTOP_USER_POLL_MS)
    return poll(answer.kind === 'flake' ? flakes + 1 : 0)
  }
  return poll(0)
}
