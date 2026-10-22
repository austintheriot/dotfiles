import {existsSync, statSync} from 'node:fs'
import {arch} from 'node:os'
import {SESSION_FILE} from '../../host-home'
import {MAC_BASE} from '../../naming'
import {readBaseImageState} from '../../image/host-state'
import {run, succeeds} from '../../proc'
import type {PlatformFacts} from '../../vm-types'

const SOFTNET = '/usr/local/bin/softnet'
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

function softnetFacts(): {owner: string; setuid: boolean} | undefined {
  try {
    const stat = statSync(SOFTNET)
    return {owner: stat.uid === 0 ? 'root' : `uid ${stat.uid}`, setuid: (stat.mode & 0o4000) !== 0}
  } catch {
    return undefined
  }
}

const found = (command: string) => Bun.which(command) !== null

// The doctor core parses the text, so a missing tool or an odd build becomes a failed row and never a crash.
const versionOutput = (command: string): string | undefined => (found(command) ? run([command, '-version']).stdout || undefined : undefined)

export function macDoctorFacts(): PlatformFacts {
  const tart = found('tart') ? run(['tart', '--version']).stdout.trim() : undefined
  return {
    platform: 'mac',
    facts: {
      arch: arch(),
      bunVersion: Bun.version,
      tartVersion: tart || undefined,
      softnet: softnetFacts(),
      ffmpeg: found('ffmpeg'),
      ffprobe: found('ffprobe'),
      ffmpegVersionOutput: versionOutput('ffmpeg'),
      ffprobeVersionOutput: versionOutput('ffprobe'),
      chrome: Bun.file(CHROME).size > 0,
      baseImage: tart !== undefined && succeeds(['tart', 'get', MAC_BASE]),
      onPath: found('vm'),
      image: readBaseImageState(MAC_BASE),
      sessionStored: existsSync(SESSION_FILE)
    }
  }
}
