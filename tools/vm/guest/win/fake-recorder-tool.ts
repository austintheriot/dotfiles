// Runs the guest recorder on the Mac for the host recorder tests: bun fake-recorder-tool.ts <request folder> <setup JSON>.
// The setup names the fake ffmpeg options, the recorder folder, and the socket that stands in for the Windows pipe.
import {join} from 'node:path'
import {z} from 'zod'
import {handleRequest} from './recorder-service'

const Setup = z.object({fake: z.record(z.unknown()), stateDir: z.string(), pipe: z.string()})

const [requestDir = '', setupText = '{}'] = process.argv.slice(2)
const setup = Setup.parse(JSON.parse(setupText))
const code = await handleRequest(requestDir, {
  ffmpeg: [process.execPath, join(import.meta.dir, 'fake-ffmpeg.ts'), JSON.stringify(setup.fake)],
  stateDir: setup.stateDir,
  pipe: setup.pipe,
  killCapture: pid => process.kill(pid, 'SIGKILL'),
  now: Date.now,
  timeouts: {probeMs: 5000, firstFrameMs: 5000, stopMs: 5000, ownerReplyMs: 10_000}
})
process.exit(code)
