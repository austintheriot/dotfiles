import {approveStep} from '../../image/approve'
import {readMarkers, withBaseImage} from '../../image/base-image'
import {chromePolicyDigest} from '../../image/grants'
import {agentPath, grantStep, LOCAL_NETWORK_SCRIPTED} from '../../image/grant'
import {planImageBuild} from '../../image/plan'
import {BUN_VERSION, provisionStep, readProvisionFiles} from '../../image/provision'
import {signinStep} from '../../image/signin'
import {IMAGE_STEPS, type ImageStep} from '../../image/steps'
import {planWarm, warmStep, type WarmPlan} from '../../image/warm'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import type {IImageBuilder, ImageRequest} from '../types'
import {tartExec} from './tart-exec'

// The warm plan reads the secrets and hashes the lockfiles, so it runs before the boot and fails early.
// readProvisionFiles runs inside the provision step instead: markers live in the guest, so only the booted
// image says whether provision is due, and a build that does not need provision never needs the files.
async function build({checkout, profile}: ImageRequest): Promise<void> {
  if (checkout !== undefined && profile.warm === undefined) console.log('skipping warm: the vm profile defines no warm step for mac')
  const warm: WarmPlan | undefined = checkout === undefined || profile.warm === undefined ? undefined : planWarm(checkout, profile.warm)
  const origins = profile.chrome.mediaOrigins
  await withBaseImage({window: true}, async vm => {
    const chrome = tartExec(vm, 'defaults read "/Applications/Google Chrome.app/Contents/Info" CFBundleShortVersionString').stdout.trim()
    const current = {
      provision: {bun: BUN_VERSION},
      grant: {agent: agentPath(vm), localNetwork: String(LOCAL_NETWORK_SCRIPTED), policy: chromePolicyDigest(origins)},
      approve: {chrome},
      ...(warm === undefined ? {} : {warm: warm.inputs})
    }
    const plan = planImageBuild(readMarkers(vm), current, {checkout: warm !== undefined, now: new Date()})
    plan.skipped.forEach(skip => console.log(`skipping ${skip.step}: ${skip.reason}`))
    for (const step of plan.run) {
      console.log(`==> vm image ${step}`)
      if (step === 'provision') provisionStep(vm, readProvisionFiles(profile.provision.files))
      else if (step === 'grant') grantStep(vm, origins)
      else if (step === 'approve') await approveStep(vm, origins)
      else if (step === 'warm' && warm !== undefined) warmStep(vm, warm, profile.worktree.paths)
      else if (step === 'signin') await signinStep(vm, profile)
    }
  })
}

async function runStep(step: ImageStep, {checkout, profile}: ImageRequest): Promise<void> {
  const origins = profile.chrome.mediaOrigins
  switch (step) {
    case 'provision': {
      const files = readProvisionFiles(profile.provision.files)
      await withBaseImage({window: false}, vm => provisionStep(vm, files))
      return
    }
    case 'grant':
      await withBaseImage({window: false}, vm => grantStep(vm, origins))
      return
    case 'approve':
      await withBaseImage({window: true}, vm => approveStep(vm, origins))
      return
    case 'signin':
      await withBaseImage({window: true}, vm => signinStep(vm, profile))
      return
    case 'warm': {
      if (checkout === undefined || profile.warm === undefined) throw new VmError('the warm step needs a checkout and a warm step in the vm profile', EXIT.usage)
      const plan = planWarm(checkout, profile.warm)
      await withBaseImage({window: false}, vm => warmStep(vm, plan, profile.worktree.paths))
      return
    }
  }
}

export function createMacImageBuilder(): IImageBuilder {
  return {steps: IMAGE_STEPS.map(step => ({step})), build, runStep}
}
