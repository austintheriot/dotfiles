import {MAC_STEPS, type StepInputs} from '../../image/steps'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {IImageBuilder, IImageSession, ImageProfile, ImageRequest} from '../types'
import {approveStep} from './approve'
import {AUDIO_INPUTS, audioStep} from './audio'
import {readMarkers, withBaseImage} from './base-image'
import {agentPath, grantInputs, grantStep} from './grant'
import {readProvisionFiles} from '../../provision-files'
import {BUN_VERSION, provisionStep} from './provision'
import {signinStep} from './signin'
import {tartExec} from './tart-exec'
import {planWarm, warmStep, type WarmPlan} from './warm'

type MacStep = 'provision' | 'grant' | 'audio' | 'approve' | 'warm' | 'signin'

export const MAC_STEP_NAMES: readonly MacStep[] = ['provision', 'grant', 'audio', 'approve', 'warm', 'signin']

const WINDOWED: ReadonlySet<MacStep> = new Set(['approve', 'signin'])

function parseStep(step: string): MacStep {
  const known = MAC_STEP_NAMES.find(name => name === step)
  if (known === undefined) throw new VmError(`mac has no image step ${step}; its steps are ${MAC_STEP_NAMES.join(', ')}`, EXIT.usage)
  return known
}

const chromeVersion = (vm: string): string => tartExec(vm, 'defaults read "/Applications/Google Chrome.app/Contents/Info" CFBundleShortVersionString').stdout.trim()

// readProvisionFiles runs inside the provision step: markers live in the guest, so only the booted image says
// whether provision is due, and a build that does not need provision never needs the files.
async function runMacStep(vm: string, step: MacStep, profile: ImageProfile, warm: WarmPlan | undefined): Promise<void> {
  switch (step) {
    case 'provision':
      return provisionStep(vm, readProvisionFiles(profile.provisionFiles))
    case 'grant':
      return grantStep(vm, profile.mediaOrigins)
    case 'audio':
      return audioStep(vm)
    case 'approve':
      return approveStep(vm, profile.mediaOrigins)
    case 'warm':
      if (warm === undefined) throw new VmError('the warm step needs a checkout and a warm step in the vm profile', EXIT.usage)
      return warmStep(vm, warm, profile.worktreePaths)
    case 'signin':
      return signinStep(vm, profile)
    default:
      return step satisfies never
  }
}

function currentInputs(vm: string, profile: ImageProfile, warm: WarmPlan | undefined): Partial<Record<MacStep, StepInputs>> {
  return {
    provision: {bun: BUN_VERSION},
    grant: grantInputs(agentPath(vm), profile.mediaOrigins),
    audio: AUDIO_INPUTS,
    approve: {chrome: chromeVersion(vm)},
    ...(warm === undefined ? {} : {warm: warm.inputs})
  }
}

// The warm plan reads the secrets and hashes the lockfiles, so it runs before the boot and fails early.
function warmPlanFor({checkout, profile}: ImageRequest): WarmPlan | undefined {
  if (checkout !== undefined && profile.warm === undefined) console.log('skipping warm: the vm profile defines no warm step for mac')
  return checkout === undefined || profile.warm === undefined ? undefined : planWarm(checkout, profile.warm)
}

async function session(base: string, request: ImageRequest, use: (session: IImageSession) => Promise<void>): Promise<void> {
  const warm = warmPlanFor(request)
  await withBaseImage(base, {window: true}, vm =>
    use({
      facts: () => ({markers: readMarkers(vm), inputs: currentInputs(vm, request.profile, warm), checkout: warm !== undefined}),
      run: step => runMacStep(vm, parseStep(step), request.profile, warm)
    })
  )
}

async function runStep(base: string, step: string, request: ImageRequest): Promise<void> {
  const macStep = parseStep(step)
  const warm = macStep === 'warm' ? warmPlanFor(request) : undefined
  if (macStep === 'warm' && warm === undefined) throw new VmError('the warm step needs a checkout and a warm step in the vm profile', EXIT.usage)
  await withBaseImage(base, {window: WINDOWED.has(macStep)}, vm => runMacStep(vm, macStep, request.profile, warm))
}

export function createMacImageBuilder(): IImageBuilder {
  return {steps: MAC_STEPS, session, runStep}
}
