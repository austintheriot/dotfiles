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
// so it throws at once instead of counting as "no user" for the whole bound.
function signedInUser(prlctl: IPrlctl, uuid: string, vm: string): string {
  const result = prlctl.execSync(uuid, 'system', ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', DESKTOP_USER_QUERY])
  if (result.hostCode !== 0)
    throw new VmError(`vm could not ask ${vm} for its desktop user: prlctl exec exited ${result.hostCode}: ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
  return decoder.decode(result.stdout).trim()
}

// Returns the signed-in desktop user as Windows names it, such as PC\austin.
export async function waitForDesktopUser(deps: DesktopUserDeps, uuid: string, vm: string): Promise<string> {
  const deadline = deps.clock() + DESKTOP_USER_DEADLINE_MS
  for (;;) {
    const user = signedInUser(deps.prlctl, uuid, vm)
    if (user !== '') return user
    if (deps.clock() >= deadline)
      throw new VmError(`${vm} has no desktop user signed in after ${DESKTOP_USER_DEADLINE_MS / 60_000} minutes; turn on automatic sign-in in the base, then run the command again`, EXIT.unavailable)
    await deps.sleep(DESKTOP_USER_POLL_MS)
  }
}
