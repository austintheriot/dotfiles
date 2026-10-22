import {mkdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {PULL_DIR, VIDEO_DIR} from '../../config'
import {MAC_BASE} from '../../naming'
import {startChrome} from './chrome'
import {readBaseImageState} from '../../image/host-state'
import {stepWarnings} from '../../image/plan'
import {MAC_STEPS} from '../../image/steps'
import {rewriteReplaydApproval} from './grant'
import {reportGoogleSession} from './signin'
import {errorText} from '../../errors'
import {warn, zsh} from '../../proc'
import type {GuestSetup} from '../../vm-types'
import {inputShimScript} from './checkout'
import {CHROME_PORT, VM_SCREEN, VM_TOOL_FILES, VM_VIDEO_TOOLS} from './constants'
import {strayChromePids} from './stray-chrome'
import {tartExec} from './tart-exec'

// Tart's virtual sound input passes through to the host microphone, and opening it hangs the guest's
// Core Audio, so getUserMedia never resolves. The VM runs with --no-audio and BlackHole 2ch as its only input.
function ensureLoopbackMic(vm: string): void {
  if (tartExec(vm, 'system_profiler SPAudioDataType 2>/dev/null | grep -q BlackHole').code === 0) return
  console.error(`installing BlackHole 2ch in ${vm}; rebuild ${MAC_BASE} to bake it into the image`)
  tartExec(vm, 'brew install --quiet --cask blackhole-2ch && sudo killall coreaudiod')
  if (tartExec(vm, 'sleep 3; system_profiler SPAudioDataType 2>/dev/null | grep -q BlackHole').code !== 0)
    warn(`${vm} has no BlackHole input, so desktop recording steps will hang at getUserMedia`)
}

// tart set --display changes the virtual display, but macOS keeps the mode it chose on first boot.
// The desktop app opens at 1440x900, so a 1024x768 screen cuts off its right edge.
function ensureDisplayMode(vm: string): void {
  tartExec(
    vm,
    `command -v displayplacer >/dev/null || brew install --quiet displayplacer >/dev/null 2>&1
    id=$(displayplacer list | sed -n "s/^Persistent screen id: //p" | head -1)
    displayplacer "id:$id res:${VM_SCREEN.width}x${VM_SCREEN.height} hz:60 color_depth:7 enabled:true scaling:on origin:(0,0) degree:0"`
  )
  if (tartExec(vm, `displayplacer list | grep -q "res:${VM_SCREEN.width}x${VM_SCREEN.height} .*scaling:on <-- current mode"`).code !== 0)
    warn(`${vm} is not at ${VM_SCREEN.width}x${VM_SCREEN.height}, so the desktop app window will be cut off`)
}

// QA input goes through real macOS mouse and key events, sent with cliclick, so the cursor shows in videos.
function ensureCliclick(vm: string): void {
  if (tartExec(vm, 'command -v cliclick >/dev/null || brew install --quiet cliclick >/dev/null 2>&1; command -v cliclick >/dev/null').code !== 0)
    warn(`${vm} has no cliclick, so QA input falls back to CDP and videos show no cursor`)
}

// The recorder and the input-logging proxy run in the VM, so every timestamp uses the VM clock.
function copyVideoTools(vm: string): void {
  zsh(`tar -C "$1" -cf - ${VM_TOOL_FILES.join(' ')} | tart exec -i "$2" zsh -c "rm -rf $3 && mkdir -p $3 && tar -xf - -C $3"`, [VIDEO_DIR, vm, VM_VIDEO_TOOLS])
}

// A CDP driver script sends its clicks and keys over CDP, so they never become OS events the screen
// recorder can show. The VM copy of each driver the profile names becomes a shim that sends them as real
// macOS input, logs each one to the video timeline, and uses the original, now cdp.real.mjs, to find targets.
function installInputShims(vm: string, drivers: readonly string[]): void {
  for (const driver of drivers) {
    if (tartExec(vm, inputShimScript(driver, VM_VIDEO_TOOLS)).code !== 0)
      warn(`input logging is not installed for ${driver} in ${vm}, so its clicks and keys will not show in QA videos`)
  }
}

// A Chrome without the QA profile cannot be driven over CDP and covers the one that can. Login can reopen it
// late, so the check runs right before startChrome.
function quitStrayChrome(vm: string): void {
  const home = tartExec(vm, 'print -r -- $HOME')
  const listing = tartExec(vm, 'ps -axo pid=,command=')
  if (home.code !== 0 || listing.code !== 0) return warn(`could not list processes in ${vm}, so a stray Chrome stays open`)
  const pids = strayChromePids(listing.stdout, `${home.stdout.trim()}/qa-chrome-profile`)
  if (pids.length > 0) tartExec(vm, `kill ${pids.join(' ')}`)
}

// Tips notifications cover the screen in recordings. launchd starts the agent again after a reboot.
function stopTips(vm: string): void {
  const stopped = tartExec(vm, 'launchctl bootout gui/$(id -u)/com.apple.tipsd 2>/dev/null; launchctl disable gui/$(id -u)/com.apple.tipsd')
  if (stopped.code !== 0) warn(`could not stop the Tips agent in ${vm}, so Tips notifications can cover recordings`)
}

function reportStepWarnings(): void {
  try {
    stepWarnings(MAC_STEPS, readBaseImageState(MAC_BASE).steps, new Date()).forEach(warning => console.error(warning))
  } catch (error) {
    warn(`could not check the image step markers of ${MAC_BASE}: ${errorText(error)}`)
  }
}

// The base image is not pinned: its build runs brew upgrade, and up installs missing tools.
// The versions that ran go to the log and the local summary, so two runs can be compared.
function reportImage(vm: string): void {
  mkdirSync(PULL_DIR, {recursive: true})
  const query = tartExec(
    vm,
    'print -r -- "macOS $(sw_vers -productVersion), Chrome $(defaults read "/Applications/Google Chrome.app/Contents/Info" CFBundleShortVersionString), node $(node --version), bun $(bun --version), cliclick $(cliclick -V 2>&1 | grep -oE "[0-9][0-9.]*" | head -1), image provisioned $(cat ~/.qa-image-provisioned 2>/dev/null || print unknown)"'
  )
  const line = query.code === 0 ? query.stdout.trim() : 'unknown: the version query failed'
  writeFileSync(join(PULL_DIR, `${vm}-image.txt`), `${line}\n`)
  console.log(`image: ${line}`)
}

export function prepareGuest(vm: string, setup: GuestSetup): void {
  if (setup.freshClone) {
    copyVideoTools(vm)
    installInputShims(vm, setup.inputShims)
  }
  tartExec(vm, `mkdir -p ${PULL_DIR}`)
  stopTips(vm)
  rewriteReplaydApproval(vm)
  ensureLoopbackMic(vm)
  ensureDisplayMode(vm)
  ensureCliclick(vm)
  quitStrayChrome(vm)
  if (startChrome(vm, setup.mediaOrigins)) {
    console.log(`${vm} ready, Chrome on port ${CHROME_PORT}`)
    reportGoogleSession(vm, {record: setup.freshClone})
  } else console.error(`${vm} ready. WARNING: Chrome did not open port ${CHROME_PORT}, so qa-browser will fail`)
  reportImage(vm)
  reportStepWarnings()
}
