import {EXIT} from './config'
import {VmError} from './errors'
import type {PlatformName} from './naming'
import {GUEST_FFMPEG_PATH} from './platform/win/capture-core'

export type ScreenshotPlan = {commandLine: string; guestPath: string; fileName: string}

const SHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
const WIN_SHOT_DIR = 'C:\\ProgramData\\vm\\browser-output'

// The name is checked before it reaches either shell, so the single quotes around each path need no escaping.
export function screenshotPlan(platform: PlatformName, name: string): ScreenshotPlan {
  if (!SHOT_NAME.test(name)) throw new VmError(`vm screenshot: name ${JSON.stringify(name)} must be letters, digits, '_' and '-', with no extension`, EXIT.usage)
  const fileName = `${name}.png`
  if (platform === 'mac') {
    const guestPath = `/tmp/vm-screenshot-${fileName}`
    return {commandLine: `screencapture -x -t png '${guestPath}'`, guestPath, fileName}
  }
  const guestPath = `${WIN_SHOT_DIR}\\${fileName}`
  // The first frames of a fresh capture can predate the first desktop image, as the recorder probe found, so it keeps the third.
  const grab = `& '${GUEST_FFMPEG_PATH}' -hide_banner -loglevel error -y -f gdigrab -framerate 5 -i desktop -vf trim=start_frame=2 -frames:v 1 '${guestPath}'`
  return {commandLine: `New-Item -ItemType Directory -Force -Path '${WIN_SHOT_DIR}' | Out-Null; ${grab}`, guestPath, fileName}
}
