import type {StepPolicy} from '../../image/steps'

export const WIN_STEP_NAMES = ['provision', 'isolate', 'display', 'logon', 'prompts', 'audio', 'signin', 'warm'] as const
export type WinStep = (typeof WIN_STEP_NAMES)[number]

// The step order is the build order. Windows has no approve step: microphone access is set per clone.
export const WIN_STEPS: readonly StepPolicy[] = [
  {step: 'provision', rerun: 'when-due', invalidatesLater: true},
  {step: 'isolate', rerun: 'when-due'},
  {step: 'display', rerun: 'when-due'},
  {step: 'logon', rerun: 'when-due'},
  {step: 'prompts', rerun: 'when-due'},
  {step: 'audio', rerun: 'when-due'},
  {step: 'signin', rerun: 'always'},
  {step: 'warm', rerun: 'when-due', needsCheckout: true}
]

export const parseWinStep = (step: string): WinStep | undefined => WIN_STEP_NAMES.find(name => name === step)
