import {expect, test} from 'bun:test'
import {closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {EXIT} from '../../config'
import {requireStepName} from '../../naming'
import {vmErrorFrom} from '../../test-support/vm-error'
import type {IRecorder, SaveSource} from '../types'
import {RecorderRequest, START_POLICY, type RecorderReply} from './capture-core'
import {fakePrlctl, fakeTime, fakeVm, memoryGuest, type FakeTime, type GuestProgram} from './fake-prlctl'
import type {IPrlctl} from './prlctl'
import {RECORDER_TIMING, RECORDER_TOOL_PATH, winRecorder, type RecorderTiming} from './recorder'
import {fileShareFiles} from './share'

const VM = 'pr-qa-990001-win'
const STEP = requireStepName('save-note')
const TOOL = join(import.meta.dir, '..', '..', '..', 'guest', 'win', 'fake-recorder-tool.ts')
const DISMISS_REMINDER = 'vm: dismiss any toast, notification, or prompt on screen before the first action'

type Lines = {out: string[]; err: string[]; warnings: string[]}
type World = Lines & {recorder: IRecorder; root: string; sources: string; recorderShare: string; wakes(): number; save: SaveSource}

function recorderWorld(program: (share: {hostDir: string; guestUnc: string}) => GuestProgram, clock: Pick<FakeTime, 'clock' | 'sleepSync'>, timing: RecorderTiming): World {
  const root = mkdtempSync(join(tmpdir(), 'vm-win-recorder-'))
  const share = {hostDir: join(root, 'xfer', VM), guestUnc: `\\\\Mac\\vm-xfer\\${VM}`}
  const vm = fakeVm({name: VM, state: 'running'})
  const base = fakePrlctl([vm], {guest: memoryGuest({programs: {[RECORDER_TOOL_PATH]: program(share)}})})
  const wakes = {count: 0}
  const prlctl: IPrlctl = {
    ...base,
    wakeDisplay: uuid => {
      wakes.count += 1
      base.wakeDisplay(uuid)
    }
  }
  const lines: Lines = {out: [], err: [], warnings: []}
  const sources = join(root, 'sources')
  mkdirSync(sources)
  const recorder = winRecorder({
    prlctl,
    files: fileShareFiles(join(root, 'xfer')),
    clock: clock.clock,
    sleepSync: clock.sleepSync,
    randomBytes: count => crypto.getRandomValues(new Uint8Array(count)),
    uuidOf: () => vm.uuid,
    shareFor: () => share,
    stdout: line => void lines.out.push(line),
    stderr: line => void lines.err.push(line),
    warn: line => void lines.warnings.push(line),
    timing
  })
  const save: SaveSource = (name, fill) => {
    const fd = openSync(join(sources, name), 'a')
    try {
      fill(fd)
    } finally {
      closeSync(fd)
    }
  }
  return {...lines, recorder, root, sources, recorderShare: join(share.hostDir, 'recorder'), wakes: () => wakes.count, save}
}

const hostDirOf = (share: {hostDir: string; guestUnc: string}, unc: string | undefined): string => {
  if (unc === undefined || !unc.startsWith(share.guestUnc)) throw new Error(`the recorder got ${unc ?? 'no folder'}, not a folder in ${share.guestUnc}`)
  return join(share.hostDir, ...unc.slice(share.guestUnc.length).split('\\').filter(part => part !== ''))
}

// The model answers each request at once, as a guest recorder that never waits, and stamps the fake clock on the reply,
// as the real share stamps the host clock on a guest write.
function modelGuest(time: FakeTime, answer: (request: RecorderRequest) => RecorderReply | undefined, seen: RecorderRequest[]) {
  return (share: {hostDir: string; guestUnc: string}): GuestProgram =>
    ({argv}) => {
      const dir = hostDirOf(share, argv[1])
      const request = RecorderRequest.parse(JSON.parse(readFileSync(join(dir, 'request.json'), 'utf8')))
      seen.push(request)
      const reply = answer(request)
      if (reply === undefined) return {code: 0}
      writeFileSync(join(dir, 'reply.json'), JSON.stringify(reply))
      const stamp = time.clock() / 1000
      utimesSync(join(dir, 'reply.json'), stamp, stamp)
      return {code: 0}
    }
}

const lit = {width: 2548, height: 2726, litFraction: 0.6}
const black = {...lit, litFraction: 0}

function modelWorld(answer: (request: RecorderRequest, time: FakeTime) => RecorderReply | undefined) {
  const time = fakeTime(1_000_000)
  const seen: RecorderRequest[] = []
  const world = recorderWorld(
    modelGuest(time, request => answer(request, time), seen),
    time,
    RECORDER_TIMING
  )
  return {...world, time, seen}
}

test('segmentIndex reads segment-3.mkv as 3, throws EXIT.ioErr for segment-x.mkv, and returns undefined for notes.txt', () => {
  const world = modelWorld(() => undefined)
  const {segmentIndex} = world.recorder

  expect(segmentIndex('segment-3.mkv')).toBe(3)
  const error = vmErrorFrom(() => segmentIndex('segment-x.mkv'))
  expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.ioErr, message: 'segment-x.mkv looks like a kept segment but has no segment number'})
  expect(segmentIndex('notes.txt')).toBeUndefined()
  expect(segmentIndex('segment-1.mov')).toBeUndefined()
})

test('start and stop against fakePrlctl leave the segments and recording.json in the pull folder', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'vm-win-recorder-guest-'))
  const children: ReturnType<typeof Bun.spawn>[] = []
  const realGuest = (share: {hostDir: string; guestUnc: string}): GuestProgram =>
    ({argv}) => {
      const setup = {fake: {frame: {width: 64, height: 48, lit: true}}, stateDir: join(stateDir, 'state'), pipe: join(stateDir, 'owner.sock')}
      children.push(Bun.spawn([process.execPath, TOOL, hostDirOf(share, argv[1]), JSON.stringify(setup)], {stdout: 'ignore', stderr: 'inherit'}))
      return {code: 0}
    }
  const timing: RecorderTiming = {...RECORDER_TIMING, policy: {...START_POLICY, settleMs: 0}, probeGapMs: 50, pollMs: 20}
  const world = recorderWorld(realGuest, {clock: Date.now, sleepSync: Bun.sleepSync}, timing)

  const started = world.recorder.start(VM, STEP, 'Save a note')
  Bun.sleepSync(300)
  const stopped = world.recorder.stop(VM, world.save)

  expect(started).toBe(0)
  expect(world.out).toEqual(['recording step save-note'])
  expect(world.err).toEqual([DISMISS_REMINDER])
  expect(readdirSync(world.sources).sort()).toEqual(['recording.json', 'segment-1.mkv', 'timeline.jsonl'])
  expect(JSON.parse(readFileSync(join(world.sources, 'recording.json'), 'utf8'))).toMatchObject({step: 'save-note', caption: 'Save a note', screen: {width: 64, height: 48}})
  expect(readFileSync(join(world.sources, 'segment-1.mkv'), 'utf8').endsWith('MKV-TRAILER')).toBe(true)
  expect(stopped).toEqual({guestFiles: [join(stateDir, 'state', 'segment-1.mkv')], logCount: 0})
  expect(readdirSync(world.recorderShare)).toEqual([])

  world.recorder.discard(VM, stopped.guestFiles)

  expect(existsSync(join(stateDir, 'state', 'segment-1.mkv'))).toBe(false)
  expect(world.warnings).toEqual([])
  for (const child of children) child.kill()
  rmSync(world.root, {recursive: true, force: true})
  rmSync(stateDir, {recursive: true, force: true})
}, 30_000)

test('a display that stays black is woken at most three times, then the start refuses with the reason and records nothing', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? {kind: 'probed', guestMs: time.clock(), stats: black, source: 'ddagrab'} : undefined))

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(RECORDER_REFUSED_EXIT)
  expect(world.wakes()).toBe(START_POLICY.maxWakes)
  expect(world.err).toEqual(['vm: cannot record step save-note in pr-qa-990001-win: the display did not settle within 60 s: the capture is black (0 % of pixels lit)'])
  expect(world.seen.map(request => request.command)).not.toContain('start')
  rmSync(world.root, {recursive: true, force: true})
})

test('a display that lights up after a wake starts once its size holds', () => {
  const world = modelWorld((request, time) => {
    if (request.command === 'start') return {kind: 'done', message: 'recording step save-note'}
    return {kind: 'probed', guestMs: time.clock(), stats: world.wakes() === 0 ? black : lit, source: 'ddagrab'}
  })

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(0)
  expect(world.wakes()).toBe(1)
  expect(world.seen.at(-1)).toEqual({command: 'start', step: 'save-note', caption: 'Save a note', expected: {width: 2548, height: 2726}})
  rmSync(world.root, {recursive: true, force: true})
})

test('a guest clock 1500 ms ahead refuses before any recording starts', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? {kind: 'probed', guestMs: time.clock() + 1500, stats: lit, source: 'ddagrab'} : undefined))

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(RECORDER_REFUSED_EXIT)
  expect(world.err).toEqual(['vm: cannot record step save-note in pr-qa-990001-win: the guest clock is 1500 ms off the host, and a recording needs it within 1000 ms, so the input marks would miss the video'])
  expect(world.seen.map(request => request.command)).not.toContain('start')
  rmSync(world.root, {recursive: true, force: true})
})

test('a start whose last check sees a new size goes back to waiting for the size to hold', () => {
  const sizes = {startCalls: 0}
  const world = modelWorld((request, time) => {
    if (request.command === 'start') {
      sizes.startCalls += 1
      return sizes.startCalls === 1 ? {kind: 'unsettled', guestMs: time.clock(), stats: {...lit, width: 1280, height: 960}} : {kind: 'done', message: 'recording step save-note'}
    }
    return {kind: 'probed', guestMs: time.clock(), stats: sizes.startCalls === 0 ? lit : {...lit, width: 1280, height: 960}, source: 'ddagrab'}
  })

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(0)
  expect(world.seen.filter(request => request.command === 'start').map(request => (request.command === 'start' ? request.expected : undefined))).toEqual([
    {width: 2548, height: 2726},
    {width: 1280, height: 960}
  ])
  rmSync(world.root, {recursive: true, force: true})
})

test('a guest that never replies fails with exit 69 and names the recorder', () => {
  const world = modelWorld(() => undefined)

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toBe(`vm-recorder in ${VM} gave no reply to probe within ${RECORDER_TIMING.replyMs.probe / 1000} s`)
  rmSync(world.root, {recursive: true, force: true})
})

test('a refused stop exits 65 with the guest reason, and a refused mark returns 65 after printing it', () => {
  const world = modelWorld(request =>
    request.command === 'stop' ? {kind: 'refused', message: 'no recording is running'} : {kind: 'refused', message: 'no recording is running, so the mark was not logged'}
  )

  const stopError = vmErrorFrom(() => world.recorder.stop(VM, world.save))
  const marked = world.recorder.mark(VM, 'note', 'Saved')

  expect({code: stopError.exitCode, message: stopError.message}).toEqual({code: RECORDER_REFUSED_EXIT, message: 'no recording is running'})
  expect(marked).toBe(RECORDER_REFUSED_EXIT)
  expect(world.err).toEqual(['no recording is running, so the mark was not logged'])
  expect(world.seen.at(-1)).toEqual({command: 'mark', kind: 'note', text: 'Saved'})
  rmSync(world.root, {recursive: true, force: true})
})

test('pause and resume print the guest message and return 0', () => {
  const world = modelWorld(request => ({kind: 'done', message: `${request.command} done`}))

  expect([world.recorder.pause(VM, 'human sign-in'), world.recorder.resume(VM)]).toEqual([0, 0])

  expect(world.out).toEqual(['pause done', 'resume done'])
  expect(world.seen).toEqual([{command: 'pause', reason: 'human sign-in'}, {command: 'resume'}])
  rmSync(world.root, {recursive: true, force: true})
})
