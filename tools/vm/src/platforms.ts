import type {WinCapacity} from './admission'
import {commandPlatform, type OpenExecIo, type VmCommand} from './commands'
import type {PlatformName} from './naming'
import {platformFor, type PlatformBuild, type Refusal, type Registry} from './platform/registry'
import type {IPlatform} from './platform/types'
import {PROCESS_EXEC_IO} from './platform/win/exec-io'
import {createInstalledWinPlatform, type InstalledWinOptions} from './platform/win/index'
import {explainRefusal, type InvalidProfile} from './profile'

// The win capacity comes from the profile, so it is read only when a win command needs it. main passes the mac
// factory, so main stays the one shell file that reaches the mac platform.
export const hostPlatforms = (mac: () => PlatformBuild, winCapacity: () => WinCapacity, win?: InstalledWinOptions): Record<PlatformName, () => PlatformBuild> => ({
  mac,
  win: () => createInstalledWinPlatform(winCapacity, win)
})

export function platformForCommand(registry: Registry, command: VmCommand, invalid: InvalidProfile | undefined): IPlatform | Refusal {
  const platform = platformFor(registry, commandPlatform(command))
  return 'refuse' in platform ? {refuse: explainRefusal(platform, invalid), code: platform.code} : platform
}

export function execIoFor(platform: PlatformName): OpenExecIo | undefined {
  switch (platform) {
    case 'mac':
      return undefined
    case 'win':
      return PROCESS_EXEC_IO
    default: {
      const unhandled: never = platform
      throw new Error(`vm has no exec stdio for the platform ${String(unhandled)}`)
    }
  }
}
