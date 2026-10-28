// Runs the guest recorder on the Mac for the host recorder tests: bun fake-recorder-tool.ts own|request <setup JSON>.
// The setup names the fake ffmpeg options, the recorder folder, the socket that stands in for the Windows pipe, and the
// share, so the tool can turn the guest UNC paths in a request into the host folder they name.
import {join} from 'node:path'
import {z} from 'zod'
import type {GuestTimeouts} from '../../src/platform/win/capture-core'
import {handleClient, runOwner, type RecorderPlan} from './recorder-service'

const Setup = z.object({
  fake: z.record(z.unknown()),
  stateDir: z.string(),
  pipe: z.string(),
  share: z.object({hostDir: z.string(), guestUnc: z.string()})
})
type Setup = z.infer<typeof Setup>

const TIMEOUTS: GuestTimeouts = {probeMs: 5000, firstFrameMs: 5000, stopMs: 5000, killGraceMs: 1000, ownerConnectMs: 5000, restartFirstMs: 100, restartMaxMs: 400}

const hostPath = (setup: Setup, value: unknown): unknown => {
  if (typeof value !== 'string' || !value.startsWith(setup.share.guestUnc)) return value
  return join(setup.share.hostDir, ...value.slice(setup.share.guestUnc.length).split('\\').filter(part => part !== ''))
}

function hostRequest(setup: Setup, text: string): string {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return text
    const fields = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, key === 'clockStamp' || key === 'outDir' ? hostPath(setup, value) : value]))
    return JSON.stringify(fields)
  } catch {
    return text
  }
}

const [verb = '', setupText = '{}'] = process.argv.slice(2)
const setup = Setup.parse(JSON.parse(setupText))
const plan: RecorderPlan = {
  ffmpeg: [process.execPath, join(import.meta.dir, 'fake-ffmpeg.ts'), JSON.stringify(setup.fake)],
  stateDir: setup.stateDir,
  pipe: setup.pipe,
  killCapture: pid => process.kill(pid, 'SIGKILL'),
  now: Date.now,
  timeouts: TIMEOUTS,
  limits: {maxSegments: 50, quickDeathMs: 200},
  launchMs: 1000
}
if (verb === 'own') process.exit(await runOwner(plan))
if (verb !== 'request') process.exit(64)
const reply = await handleClient(hostRequest(setup, await Bun.stdin.text()), plan)
process.stdout.write(`${JSON.stringify(reply)}\n`)
process.exit(0)
