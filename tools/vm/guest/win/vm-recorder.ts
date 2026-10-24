import {join} from 'node:path'
import {EXIT} from '../../src/config'
import {GUEST_FFMPEG_PATH, GUEST_TIMEOUTS} from '../../src/platform/win/capture-core'
import {LAUNCH_MS} from '../../src/platform/win/exec-core'
import {MAX_SEGMENTS, QUICK_DEATH_SECONDS} from '../../video/recording-state'
import {handleClient, runOwner, type RecorderPlan} from './recorder-service'

const RECORDER_PIPE = '\\\\.\\pipe\\vm-recorder'

// The image filter makes taskkill leave alone a process that got the PID after ffmpeg exited.
const killCapture = (pid: number): void =>
  void Bun.spawnSync(['taskkill', '/F', '/FI', 'IMAGENAME eq ffmpeg.exe', '/FI', `PID eq ${pid}`], {stdout: 'ignore', stderr: 'ignore', windowsHide: true})

export const windowsPlan = (localAppData: string): RecorderPlan => ({
  ffmpeg: [GUEST_FFMPEG_PATH],
  stateDir: join(localAppData, 'vm', 'recorder'),
  pipe: RECORDER_PIPE,
  killCapture,
  now: Date.now,
  timeouts: GUEST_TIMEOUTS,
  limits: {maxSegments: MAX_SEGMENTS, quickDeathMs: QUICK_DEATH_SECONDS * 1000},
  launchMs: LAUNCH_MS
})

// vm-recorder own: the long-lived owner, started by the host with prlctl exec, outside any vm-launcher job.
// vm-recorder request: a short-lived client, run through vm-launcher, that reads one request on stdin and prints one reply line.
async function main(argv: readonly string[]): Promise<number> {
  const [verb] = argv
  const localAppData = process.env['LOCALAPPDATA']
  if (argv.length !== 1 || (verb !== 'own' && verb !== 'request')) return EXIT.usage
  if (localAppData === undefined) return EXIT.config
  const plan = windowsPlan(localAppData)
  if (verb === 'own') return runOwner(plan)
  const reply = await handleClient(await Bun.stdin.text(), plan)
  process.stdout.write(`${JSON.stringify(reply)}\n`)
  return 0
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
