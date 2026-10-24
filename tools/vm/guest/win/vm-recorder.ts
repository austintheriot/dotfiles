import {join} from 'node:path'
import {EXIT} from '../../src/config'
import {GUEST_FFMPEG_PATH} from '../../src/platform/win/capture-core'
import {handleRequest, type RecorderPlan} from './recorder-service'

const RECORDER_PIPE = '\\\\.\\pipe\\vm-recorder'

// The image filter makes taskkill leave alone a process that got the PID after ffmpeg exited.
const killCapture = (pid: number): void =>
  void Bun.spawnSync(['taskkill', '/F', '/FI', 'IMAGENAME eq ffmpeg.exe', '/FI', `PID eq ${pid}`], {stdout: 'ignore', stderr: 'ignore', windowsHide: true})

// firstFrameMs matches the mac recorder's FIRST_FRAME_TIMEOUT_MS. stopMs gives ffmpeg time to finish the Matroska file after q.
export const windowsPlan = (localAppData: string): RecorderPlan => ({
  ffmpeg: [GUEST_FFMPEG_PATH],
  stateDir: join(localAppData, 'vm', 'recorder'),
  pipe: RECORDER_PIPE,
  killCapture,
  now: Date.now,
  timeouts: {probeMs: 10_000, firstFrameMs: 20_000, stopMs: 30_000, ownerReplyMs: 60_000}
})

async function main(argv: readonly string[]): Promise<number> {
  const [requestDir] = argv
  const localAppData = process.env['LOCALAPPDATA']
  if (requestDir === undefined || argv.length !== 1) return EXIT.usage
  if (localAppData === undefined) return EXIT.config
  return handleRequest(requestDir, windowsPlan(localAppData))
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
