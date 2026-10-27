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

// A device already in the wanted state gets no change, because prlctl can refuse to disconnect a disconnected device.
export const isolationChanges = (sharing: PrlSharing): PrlChange[] => [
  ...sharing.hostShares.filter(share => share.name !== XFER_SHARE_NAME).map((share): PrlChange => ({kind: 'share-remove', name: share.name})),
  ...ISOLATION_CHANGES,
  ...micChanges(DEFAULT_AUDIO).filter(change => sharing.devices.find(device => device.kind === change.device)?.connected !== change.connected)
]

// Task 11 measured the gamepads switch still on after one full pass. 20b found the cause: any later config write turned it
// back on. Real set now keeps it off on every write, and this read-back still catches any switch that did not take.
export const isolationRetry = (sharing: PrlSharing): PrlChange[] => ISOLATION_CHANGES.filter(change => sharing.switches[change.switch] === true)

// The same decision as the launch check, with no microphone, so a base that passes it also passes vm up. Every image
// step runs it on the stopped base before the cold start, so no step runs with a host share other than vm-xfer.
export function requireIsolatedBase(prlctl: IPrlctl, uuid: string): void {
  const decision = isolationDecision(prlctl.sharing(uuid), LAUNCH_ALLOWANCE)
  if (decision.ok) return
  throw new VmError(
    `the base still shares with the host after the isolate changes: ${decision.enabled.map(entry => `${entry} is on`).join('; ')}. Turn these off in the Parallels settings of the stopped base, then run vm image build win again`,
    EXIT.config
  )
}

// The boot of every step applied and checked the isolation, so isolate checks again and records its marker.
export function isolateStep(prlctl: IPrlctl, uuid: string): StepInputs {
  requireIsolatedBase(prlctl, uuid)
  return ISOLATE_INPUTS
}
