import {bootVm} from './boot'
import {quitChrome} from './chrome'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {recordMarker} from '../../image/host-state'
import {MAC_STEPS, parseMarkerListing, stepNames, type Markers, type StepInputs} from '../../image/steps'
import {run, type RunResult} from '../../proc'
import {tartExec} from './tart-exec'
import {tartRun} from './agent-retry'

export function baseImageState(result: RunResult): 'missing' | 'running' | 'stopped' {
  if (result.code !== 0) return 'missing'
  try {
    return (JSON.parse(result.stdout) as {State?: unknown}).State === 'stopped' ? 'stopped' : 'running'
  } catch {
    return 'running'
  }
}

export const MARKER_LISTING_SCRIPT = 'for file in ~/.qa-image/*(N); do print -r -- "${file:t}"$\'\\t\'"$(<$file)"; done'

export function readMarkers(vm: string): Markers {
  const listing = tartExec(vm, MARKER_LISTING_SCRIPT)
  return listing.code === 0 ? parseMarkerListing(listing.stdout, stepNames(MAC_STEPS)) : {}
}

// Image steps run only on a booted base, so the VM name is the base name that keys the host image state.
export function writeMarker(base: string, step: string, inputs: StepInputs, now: Date = new Date()): void {
  const marker = {at: now.toISOString(), inputs}
  const written = tartRun(['tart', 'exec', '-i', base, 'zsh', '-c', `mkdir -p ~/.qa-image && cat > ~/.qa-image/${step}`], {stdin: JSON.stringify(marker)})
  if (written.code !== 0) throw new VmError(`could not record step ${step} in ${base}: ${written.stderr.trim()}`, EXIT.unavailable)
  recordMarker(base, step, marker)
}

function stopVm(vm: string): void {
  quitChrome(vm)
  tartRun(['tart', 'exec', vm, 'sync'])
  run(['tart', 'stop', '--timeout', '120', vm])
}

// Every exit path stops the image, including Ctrl-C while a step waits for Enter. A running
// base cannot be cloned safely, so a leaked boot breaks every later vm up.
export async function withBaseImage<Result>(vm: string, options: {window: boolean}, step: (vm: string) => Result | Promise<Result>): Promise<Result> {
  const state = baseImageState(run(['tart', 'get', vm, '--format', 'json']))
  if (state === 'missing')
    throw new VmError(`no ${vm}: run tart clone ghcr.io/cirruslabs/macos-tahoe-base:latest ${vm}, then tart set ${vm} --display 1680x1050pt`, EXIT.noInput)
  if (state === 'running') throw new VmError(`${vm} is running; stop it first`, EXIT.inUse)
  const onInterrupt = () => {
    stopVm(vm)
    process.exit(130)
  }
  const onHangup = () => {
    stopVm(vm)
    process.exit(129)
  }
  process.once('SIGINT', onInterrupt)
  process.once('SIGTERM', onInterrupt)
  process.once('SIGHUP', onHangup)
  try {
    await bootVm(vm, {window: options.window, softnet: false})
    return await step(vm)
  } finally {
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onInterrupt)
    process.off('SIGHUP', onHangup)
    stopVm(vm)
  }
}
