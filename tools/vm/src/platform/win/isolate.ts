import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {StepInputs} from '../../image/steps'
import {DEFAULT_AUDIO} from '../../lease'
import {micChanges} from './audio'
import {isolationDecision, ISOLATION_CHANGES, LAUNCH_ALLOWANCE} from './isolation'
import type {IPrlctl, PrlChange, PrlSharing} from './prlctl'
import {XFER_SHARE_NAME} from './share'
import {contentInputs} from './step-guest'

// A switch added to the list changes this input, so the planner runs isolate again on every base.
export const ISOLATE_INPUTS: StepInputs = contentInputs(ISOLATION_CHANGES)

// No config.pvs key for this switch was found (see the Task 17 report), so isolate cannot turn it off and must fail.
const NO_FLAG: Readonly<Record<string, string>> = {'Shared Applications/enabled': 'prlctl has no flag for it, and vm up refuses a base with it on'}

// A device already in the wanted state gets no change, because prlctl can refuse to disconnect a disconnected device.
export const isolationChanges = (sharing: PrlSharing): PrlChange[] => [
  ...sharing.hostShares.filter(share => share.name !== XFER_SHARE_NAME).map((share): PrlChange => ({kind: 'share-remove', name: share.name})),
  ...ISOLATION_CHANGES,
  ...micChanges(DEFAULT_AUDIO).filter(change => sharing.devices.find(device => device.kind === change.device)?.connected !== change.connected)
]

// Task 11 measured the gamepads switch still on after one full pass, and off after a second change of that switch alone.
export const isolationRetry = (sharing: PrlSharing): PrlChange[] => ISOLATION_CHANGES.filter(change => sharing.switches[change.switch] === true)

const describeEnabled = (entry: string): string => {
  const reason = Object.hasOwn(NO_FLAG, entry) ? NO_FLAG[entry] : undefined
  return reason === undefined ? `${entry} is on` : `${entry} is on, ${reason}`
}

// The same decision as the launch check, with no microphone, so a base that passes it also passes vm up. Every image
// step runs it on the stopped base before the cold start, so no step runs with a host share other than vm-xfer.
export function requireIsolatedBase(prlctl: IPrlctl, uuid: string): void {
  const decision = isolationDecision(prlctl.sharing(uuid), LAUNCH_ALLOWANCE)
  if (decision.ok) return
  throw new VmError(
    `the base still shares with the host after the isolate changes: ${decision.enabled.map(describeEnabled).join('; ')}. Turn these off in the Parallels settings of the stopped base, then run vm image build win again`,
    EXIT.config
  )
}

// The boot of every step applied and checked the isolation, so isolate checks again and records its marker.
export function isolateStep(prlctl: IPrlctl, uuid: string): StepInputs {
  requireIsolatedBase(prlctl, uuid)
  return ISOLATE_INPUTS
}
