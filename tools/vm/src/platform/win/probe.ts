import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {IGuestProbe} from './hypervisor'
import type {IPrlctl, PrlExecResult} from './prlctl'
import {guestText} from './step-guest'

const POWERSHELL = ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] as const
export const AGENT_SCRIPT = 'exit 0'
export const CLOCK_SCRIPT = '[Console]::Out.Write([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())'
// The host time arrives on stdin, so no host text is ever quoted into the command.
export const STEP_CLOCK_SCRIPT = "$vmMs = [long]([Console]::In.ReadToEnd()); Set-Date -Date ([DateTimeOffset]::FromUnixTimeMilliseconds($vmMs).LocalDateTime) | Out-Null"

const encoder = new TextEncoder()

// These run through prlctl exec, not the launcher: the launcher needs a running agent and a share, and this probe decides when both are there.
// Not measured: the round trip of one prlctl exec of PowerShell. The offset assumes the guest read the clock at the midpoint of the call.
export function guestProbe(prlctl: IPrlctl, clock: () => number, uuid: string): IGuestProbe {
  const powershell = (script: string, stdin?: Uint8Array): PrlExecResult => prlctl.execSync(uuid, 'system', [...POWERSHELL, script], stdin)
  const checked = (action: string, result: PrlExecResult): string => {
    if (result.hostCode !== 0) throw new VmError(`${action} failed (exit ${result.hostCode}): ${result.stderr.trim() || 'no error text'}`, EXIT.unavailable)
    return guestText(result.stdout)
  }
  return {
    agentReady: () => powershell(AGENT_SCRIPT).hostCode === 0,
    clockOffsetMs: () => {
      const sentAt = clock()
      const text = checked('reading the guest clock', powershell(CLOCK_SCRIPT))
      const receivedAt = clock()
      const guestMs = Number(text)
      if (text === '' || !Number.isFinite(guestMs)) throw new VmError(`the guest clock read printed ${JSON.stringify(text)}, not a time in milliseconds`, EXIT.unavailable)
      return guestMs - (sentAt + receivedAt) / 2
    },
    stepClock: () => void checked('setting the guest clock', powershell(STEP_CLOCK_SCRIPT, encoder.encode(String(clock()))))
  }
}
