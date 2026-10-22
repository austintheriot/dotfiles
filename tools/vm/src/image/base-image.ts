import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {dirname} from 'node:path'
import {bootVm} from '../platform/mac/boot'
import {quitChrome} from '../platform/mac/chrome'
import {EXIT, IMAGE_STATE_FILE} from '../config'
import {LEGACY_BASE} from '../naming'
import {VmError} from '../errors'
import {run, type RunResult} from '../proc'
import {tartExec} from '../platform/mac/tart-exec'
import {parseHostImageState, parseMarkerListing, type HostImageState, type ImageStep, type Markers, type StepInputs} from './steps'
import {tartRun} from '../platform/mac/agent-retry'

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
  return listing.code === 0 ? parseMarkerListing(listing.stdout) : {}
}

export function writeMarker(vm: string, step: ImageStep, inputs: StepInputs, now: Date = new Date()): void {
  const written = tartRun(['tart', 'exec', '-i', vm, 'zsh', '-c', `mkdir -p ~/.qa-image && cat > ~/.qa-image/${step}`], {stdin: JSON.stringify({at: now.toISOString(), inputs})})
  if (written.code !== 0) throw new VmError(`could not record step ${step} in ${vm}: ${written.stderr.trim()}`, EXIT.unavailable)
  updateHostImageState(state => ({...state, steps: {...state.steps, [step]: {at: now.toISOString(), inputs}}}))
}

export const readHostImageState = (file: string = IMAGE_STATE_FILE): HostImageState => parseHostImageState(existsSync(file) ? readFileSync(file, 'utf8') : undefined)

export function updateHostImageState(change: (state: HostImageState) => HostImageState, file: string = IMAGE_STATE_FILE): void {
  mkdirSync(dirname(file), {recursive: true})
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(change(readHostImageState(file)), null, 2)}\n`)
  renameSync(temporary, file)
}

function stopVm(vm: string): void {
  quitChrome(vm)
  tartRun(['tart', 'exec', vm, 'sync'])
  run(['tart', 'stop', '--timeout', '120', vm])
}

// Every exit path stops the image, including Ctrl-C while a step waits for Enter. A running
// pr-qa-base cannot be cloned safely, so a leaked boot breaks every later vm up.
export async function withBaseImage<Result>(options: {window: boolean}, step: (vm: string) => Result | Promise<Result>, vm: string = LEGACY_BASE): Promise<Result> {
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
