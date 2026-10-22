import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {shellQuote} from '../../image/grants'
import type {Audio} from '../../lease'
import {MAC_BASE} from '../../naming'
import type {RunResult} from '../../proc'
import {MIC_CHECK_TIMEOUT_MS, MIC_DEVICE_TIMEOUT_MS} from '../time-bounds'
import {writeMarker} from './base-image'
import {grantMicAccess} from './grant'
import {tartExec} from './tart-exec'

// macOS has no per-device disconnect, so a HAL plug-in parked outside HAL/ is installed but not connected.
export type DriverDir = 'HAL' | 'HAL.disabled'
export type AudioSetup = {driver: DriverDir; grantMic: boolean}

export const BLACKHOLE_DRIVER = 'BlackHole2ch.driver'
export const PLUGIN_ROOT = '/Library/Audio/Plug-Ins'
export const MISSING_DRIVER_EXIT = 66

// $1 is the plug-in root and $2 the directory the driver must end up in. Prints moved or kept.
export const MOVE_DRIVER_SCRIPT = [
  'set -e',
  `driver=${shellQuote(BLACKHOLE_DRIVER)}`,
  'root=$1 to=$2',
  'if [[ $to == HAL ]]; then from=HAL.disabled; else from=HAL; fi',
  'if [[ ! -d $root/$from/$driver ]]; then',
  `  [[ -d $root/$to/$driver ]] || exit ${MISSING_DRIVER_EXIT}`,
  '  print kept',
  '  exit 0',
  'fi',
  'mkdir -p -- "$root/$to"',
  'rm -rf -- "$root/$to/$driver"',
  'mv -- "$root/$from/$driver" "$root/$to/$driver"',
  'print moved'
].join('\n')

export function audioSetup(audio: Audio, freshClone: boolean): AudioSetup {
  const grantMic = freshClone && audio.access === 'granted'
  switch (audio.mic) {
    case 'none':
      return {driver: 'HAL.disabled', grantMic}
    case 'loopback':
      return {driver: 'HAL', grantMic}
    case 'host':
      throw new VmError('--mic host is for win only: the mac VM runs without audio, so it has no host microphone to connect', EXIT.usage)
    default:
      return audio.mic satisfies never
  }
}

const driverPath = (dir: DriverDir): string => shellQuote(`${PLUGIN_ROOT}/${dir}/${BLACKHOLE_DRIVER}`)

const moveDriverCommand = (to: DriverDir): string => `sudo zsh -c ${shellQuote(MOVE_DRIVER_SCRIPT)} zsh ${shellQuote(PLUGIN_ROOT)} ${shellQuote(to)}`

const BLACKHOLE_LISTED = 'system_profiler SPAudioDataType 2>/dev/null | grep -q BlackHole'

// coreaudiod takes a moment to list a device after a restart, so the check polls for up to 10 s.
const waitForDeviceCommand = (present: boolean): string =>
  `for attempt in {1..10}; do if ${present ? '' : '! '}${BLACKHOLE_LISTED}; then exit 0; fi; sleep 1; done; exit 1`

function guestFailure(vm: string, what: string, result: RunResult, timeoutMs: number): VmError {
  const reason = result.timedOut === true ? `it did not finish in ${timeoutMs / 1000} s` : result.stderr.trim() || `exit ${result.code}`
  return new VmError(`${what} in ${vm} failed: ${reason}`, EXIT.unavailable)
}

function moveDriver(vm: string, to: DriverDir): 'moved' | 'kept' | 'missing' {
  const moved = tartExec(vm, moveDriverCommand(to), {timeoutMs: MIC_DEVICE_TIMEOUT_MS})
  if (moved.timedOut !== true && moved.code === MISSING_DRIVER_EXIT) return 'missing'
  if (moved.code !== 0) throw guestFailure(vm, 'moving the BlackHole driver', moved, MIC_DEVICE_TIMEOUT_MS)
  return moved.stdout.trim() === 'moved' ? 'moved' : 'kept'
}

function restartCoreAudio(vm: string): void {
  const restarted = tartExec(vm, 'sudo killall coreaudiod', {timeoutMs: MIC_DEVICE_TIMEOUT_MS})
  if (restarted.code !== 0) throw guestFailure(vm, 'restarting coreaudiod', restarted, MIC_DEVICE_TIMEOUT_MS)
}

function requireDeviceState(vm: string, to: DriverDir, remedy: string): void {
  const present = to === 'HAL'
  const checked = tartExec(vm, waitForDeviceCommand(present), {timeoutMs: MIC_CHECK_TIMEOUT_MS})
  if (checked.timedOut === true) throw guestFailure(vm, 'checking the BlackHole input', checked, MIC_CHECK_TIMEOUT_MS)
  if (checked.code !== 0) throw new VmError(`${vm} ${present ? 'lists no' : 'still lists the'} BlackHole input with the driver in ${PLUGIN_ROOT}/${to}. ${remedy}`, EXIT.unavailable)
}

// The base keeps BlackHole parked. A clone connects it only for --mic loopback, and parks it for --mic none, which also
// covers a base built before the audio step and a restart that changes the device.
function setLoopbackDriver(vm: string, to: DriverDir): void {
  const moved = moveDriver(vm, to)
  if (moved === 'missing') {
    if (to === 'HAL.disabled') return
    throw new VmError(`${vm} has no BlackHole driver, so --mic loopback has no device to connect. Run vm image audio mac to install it in ${MAC_BASE}`, EXIT.noInput)
  }
  if (moved === 'moved') restartCoreAudio(vm)
  requireDeviceState(vm, to, `Run vm image audio mac to reinstall it in ${MAC_BASE}`)
}

export function applyAudio(vm: string, audio: Audio, freshClone: boolean): void {
  const setup = audioSetup(audio, freshClone)
  setLoopbackDriver(vm, setup.driver)
  if (setup.grantMic) grantMicAccess(vm)
}

export const AUDIO_INPUTS = {driver: BLACKHOLE_DRIVER}

export function audioStep(vm: string): void {
  const installed = tartExec(vm, `[[ -d ${driverPath('HAL')} || -d ${driverPath('HAL.disabled')} ]] || brew install --quiet --cask blackhole-2ch`, {stdout: 'inherit', stderr: 'inherit'})
  if (installed.code !== 0) throw new VmError(`installing BlackHole in ${vm} failed`, EXIT.unavailable)
  const moved = moveDriver(vm, 'HAL.disabled')
  if (moved === 'missing') throw new VmError(`brew installed BlackHole in ${vm}, but ${PLUGIN_ROOT}/HAL/${BLACKHOLE_DRIVER} is not there`, EXIT.unavailable)
  if (moved === 'moved') restartCoreAudio(vm)
  requireDeviceState(vm, 'HAL.disabled', 'Rerun vm image audio mac')
  console.log(`installed BlackHole in ${vm}, parked in ${PLUGIN_ROOT}/HAL.disabled until vm up --mic loopback connects it`)
  writeMarker(vm, 'audio', AUDIO_INPUTS)
}
