import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {shellQuote} from '../../image/grants'
import type {Audio} from '../../lease'
import {MAC_BASE} from '../../naming'
import type {RunResult} from '../../proc'
import {MIC_CHECK_TIMEOUT_MS, MIC_DEVICE_TIMEOUT_MS, MIC_POLL_SECONDS} from '../time-bounds'
import {writeMarker} from './base-image'
import {grantMicAccess} from './grant'
import {tartExec} from './tart-exec'

// macOS has no per-device disconnect, so a HAL plug-in parked outside HAL/ is installed but not connected.
export type DriverDir = 'HAL' | 'HAL.disabled'
export type AudioSetup = {driver: DriverDir; grantMic: boolean}

export const BLACKHOLE_DRIVER = 'BlackHole2ch.driver'
export const PLUGIN_ROOT = '/Library/Audio/Plug-Ins'
export const MISSING_DRIVER_EXIT = 66

// $1 is the plug-in root and $2 the directory the driver must end up in. Prints kept when it changed nothing, else moved.
// With a copy in both directories, the newer Info.plist wins, and on a tie the copy in HAL/, which brew wrote.
export const MOVE_DRIVER_SCRIPT = [
  'set -e',
  `driver=${shellQuote(BLACKHOLE_DRIVER)}`,
  'root=$1 to=$2',
  'if [[ $to == HAL ]]; then from=HAL.disabled; else from=HAL; fi',
  'plist=Contents/Info.plist',
  'if [[ -d $root/$from/$driver && -d $root/$to/$driver ]]; then',
  '  if [[ $root/$to/$driver/$plist -nt $root/$from/$driver/$plist || ( $to == HAL && ! $root/$from/$driver/$plist -nt $root/$to/$driver/$plist ) ]]; then',
  '    rm -rf -- "$root/$from/$driver"',
  '    print moved',
  '    exit 0',
  '  fi',
  '  rm -rf -- "$root/$to/$driver"',
  'fi',
  'if [[ ! -d $root/$from/$driver ]]; then',
  `  [[ -d $root/$to/$driver ]] || exit ${MISSING_DRIVER_EXIT}`,
  '  print kept',
  '  exit 0',
  'fi',
  'mkdir -p -- "$root/$to"',
  'mv -- "$root/$from/$driver" "$root/$to/$driver"',
  'print moved'
].join('\n')

export type DriverOutcome =
  | {kind: 'absent'}
  | {kind: 'check'; restartCoreAudio: boolean}
  | {kind: 'fail'; exitCode: typeof EXIT.noInput | typeof EXIT.unavailable; reason: 'missing-driver' | 'move-failed'}

// A missing driver means no device, which is what --mic none asks for. --mic loopback has nothing to connect.
export function driverOutcome(to: DriverDir, moved: RunResult): DriverOutcome {
  if (moved.timedOut === true) return {kind: 'fail', exitCode: EXIT.unavailable, reason: 'move-failed'}
  if (moved.code === MISSING_DRIVER_EXIT) return to === 'HAL' ? {kind: 'fail', exitCode: EXIT.noInput, reason: 'missing-driver'} : {kind: 'absent'}
  if (moved.code !== 0) return {kind: 'fail', exitCode: EXIT.unavailable, reason: 'move-failed'}
  return {kind: 'check', restartCoreAudio: moved.stdout.trim() === 'moved'}
}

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

export const moveDriverCommand = (to: DriverDir, root: string = PLUGIN_ROOT): string => `sudo zsh -c ${shellQuote(MOVE_DRIVER_SCRIPT)} zsh ${shellQuote(root)} ${shellQuote(to)}`

const BLACKHOLE_LISTED = "system_profiler SPAudioDataType 2>/dev/null | grep -q 'BlackHole 2ch'"

// coreaudiod takes a moment to list a device after a restart, so the check polls.
const waitForDeviceCommand = (present: boolean): string =>
  `SECONDS=0; while (( SECONDS < ${MIC_POLL_SECONDS} )); do if ${present ? '' : '! '}${BLACKHOLE_LISTED}; then exit 0; fi; sleep 1; done; exit 1`

function guestFailure(vm: string, what: string, result: RunResult, timeoutMs: number): VmError {
  const reason = result.timedOut === true ? `it did not finish in ${timeoutMs / 1000} s` : result.stderr.trim() || `exit ${result.code}`
  return new VmError(`${what} in ${vm} failed: ${reason}`, EXIT.unavailable)
}

const missingDriverText = (vm: string) => `${vm} has no BlackHole driver, so --mic loopback has no device to connect. Run vm image audio mac to install it in ${MAC_BASE}`

function moveDriver(vm: string, to: DriverDir): {kind: 'absent'} | {kind: 'check'; restartCoreAudio: boolean} {
  const moved = tartExec(vm, moveDriverCommand(to), {timeoutMs: MIC_DEVICE_TIMEOUT_MS})
  const outcome = driverOutcome(to, moved)
  if (outcome.kind !== 'fail') return outcome
  if (outcome.reason === 'missing-driver') throw new VmError(missingDriverText(vm), outcome.exitCode)
  throw guestFailure(vm, 'moving the BlackHole driver', moved, MIC_DEVICE_TIMEOUT_MS)
}

// coreaudiod can be between launches, so neither the restart nor its exit decides. The device check that follows does.
function restartCoreAudio(vm: string): void {
  tartExec(vm, 'sudo launchctl kickstart -k system/com.apple.audio.coreaudiod 2>/dev/null || sudo killall coreaudiod 2>/dev/null; true', {timeoutMs: MIC_DEVICE_TIMEOUT_MS})
}

function deviceStateText(vm: string, to: DriverDir): string {
  if (to === 'HAL') return `${vm} lists no BlackHole 2ch input with the driver in ${PLUGIN_ROOT}/HAL. Run vm image audio mac to reinstall it in ${MAC_BASE}`
  return `${vm} still lists a BlackHole 2ch input with the driver parked in ${PLUGIN_ROOT}/HAL.disabled, so another BlackHole driver is installed in ${MAC_BASE}. Look in ${PLUGIN_ROOT}/HAL and ~/Library/Audio/Plug-Ins/HAL in the guest`
}

function requireDeviceState(vm: string, to: DriverDir): void {
  const checked = tartExec(vm, waitForDeviceCommand(to === 'HAL'), {timeoutMs: MIC_CHECK_TIMEOUT_MS})
  if (checked.timedOut === true) throw guestFailure(vm, 'checking the BlackHole 2ch input', checked, MIC_CHECK_TIMEOUT_MS)
  if (checked.code !== 0) throw new VmError(deviceStateText(vm, to), EXIT.unavailable)
}

// The base keeps BlackHole parked. A clone connects it only for --mic loopback, and parks it for --mic none, which also
// covers a base built before the audio step and a restart that changes the device.
function setLoopbackDriver(vm: string, to: DriverDir): void {
  const outcome = moveDriver(vm, to)
  if (outcome.kind === 'absent') return
  if (outcome.restartCoreAudio) restartCoreAudio(vm)
  requireDeviceState(vm, to)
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
  const outcome = moveDriver(vm, 'HAL.disabled')
  if (outcome.kind === 'absent') throw new VmError(`brew installed BlackHole in ${vm}, but ${PLUGIN_ROOT}/HAL/${BLACKHOLE_DRIVER} is not there`, EXIT.unavailable)
  if (outcome.restartCoreAudio) restartCoreAudio(vm)
  requireDeviceState(vm, 'HAL.disabled')
  console.log(`installed BlackHole in ${vm}, parked in ${PLUGIN_ROOT}/HAL.disabled until vm up --mic loopback connects it`)
  writeMarker(vm, 'audio', AUDIO_INPUTS)
}
