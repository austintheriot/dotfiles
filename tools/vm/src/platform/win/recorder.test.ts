import {expect, test} from 'bun:test'
import {closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RECORDER_REFUSED_EXIT} from '../../../video/recording-state'
import {EXIT} from '../../config'
import {requireStepName} from '../../naming'
import {vmErrorFrom} from '../../test-support/vm-error'
import type {IRecorder, SaveSource} from '../types'
import {GUEST_TIMEOUTS, RecorderRequest, recorderBounds, START_POLICY, type RecorderReply} from './capture-core'
import {LAUNCHER_PATH} from './exec'
import {fakePrlctl, fakeTime, fakeVm, launcherModel, memoryGuest, type FakeCommand, type FakeShare, type FakeTime, type GuestProgram} from './fake-prlctl'
import type {IPrlctl} from './prlctl'
import {RECORDER_SCRIPT, RECORDER_TIMING, RECORDER_TOOL_PATH, winRecorder, type RecorderTiming} from './recorder'
import {fileShareFiles} from './share'

const VM = 'pr-qa-990001-win'
const STEP = requireStepName('save-note')
const TOOL = join(import.meta.dir, '..', '..', '..', 'guest', 'win', 'fake-recorder-tool.ts')
const DISMISS_REMINDER = 'vm: dismiss any toast, notification, or prompt on screen before the first action'
const BOUNDS = recorderBounds(RECORDER_TIMING.guest, RECORDER_TIMING.launchMs)

type Lines = {out: string[]; err: string[]; warnings: string[]}
type Answer = RecorderReply | FakeCommand
type WorldSetup = {
  time: FakeTime
  commands: (share: FakeShare) => (request: string, stdin: Uint8Array | undefined) => FakeCommand
  owner: GuestProgram
  timing?: RecorderTiming
  worktree?: boolean
}

function recorderWorld(setup: WorldSetup) {
  const root = mkdtempSync(join(tmpdir(), 'vm-win-recorder-'))
  const share: FakeShare = {hostDir: join(root, 'xfer', VM), guestUnc: `\\\\Mac\\vm-xfer\\${VM}`}
  mkdirSync(share.hostDir, {recursive: true})
  const answer = setup.commands(share)
  const model = launcherModel({time: setup.time, shares: [share], commands: ({body, stdin}) => answer(body, stdin), worktree: setup.worktree ?? true})
  const vm = fakeVm({name: VM, state: 'running'})
  const base = fakePrlctl([vm], {guest: memoryGuest({programs: {[LAUNCHER_PATH]: model.program, [RECORDER_TOOL_PATH]: setup.owner}})})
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
  const recorder: IRecorder = winRecorder({
    prlctl,
    files: fileShareFiles(join(root, 'xfer')),
    clock: setup.time.clock,
    sleepSync: setup.time.sleepSync,
    randomBytes: count => crypto.getRandomValues(new Uint8Array(count)),
    uuidOf: () => vm.uuid,
    shareFor: () => share,
    stdout: line => void lines.out.push(line),
    stderr: line => void lines.err.push(line),
    warn: line => void lines.warnings.push(line),
    timing: setup.timing ?? RECORDER_TIMING
  })
  const save: SaveSource = (name, fill) => {
    const fd = openSync(join(sources, name), 'a')
    try {
      fill(fd)
    } finally {
      closeSync(fd)
    }
  }
  const clean = () => rmSync(root, {recursive: true, force: true})
  return {...lines, recorder, root, share, sources, recorderShare: join(share.hostDir, 'recorder'), wakes: () => wakes.count, save, clean}
}

const hostDirOf = (share: FakeShare, unc: string): string => {
  if (!unc.startsWith(share.guestUnc)) throw new Error(`the recorder got ${unc}, not a path in ${share.guestUnc}`)
  return join(share.hostDir, ...unc.slice(share.guestUnc.length).split('\\').filter(part => part !== ''))
}

const writeStamped = (path: string, bytes: string, atMs: number) => {
  mkdirSync(join(path, '..'), {recursive: true})
  writeFileSync(path, bytes)
  utimesSync(path, atMs / 1000, atMs / 1000)
}

// The model is a guest recorder that answers each request at once. It writes the clock stamp and the collected files
// itself, as the real client does, and stamps them with the fake clock, as the share stamps the host clock on a guest write.
function modelWorld(answer: (request: RecorderRequest, time: FakeTime) => Answer, options: {ownerCodes?: number[]; worktree?: boolean} = {}) {
  const time = fakeTime(1_000_000)
  const seen: RecorderRequest[] = []
  const bodies: string[] = []
  const ownerLaunches: string[][] = []
  const ownerCodes = [...(options.ownerCodes ?? [])]
  const world = recorderWorld({
    time,
    worktree: options.worktree ?? true,
    owner: ({argv}) => {
      ownerLaunches.push([...argv])
      return {code: ownerCodes.shift() ?? 0, stderr: 'vm-recorder: no desktop session'}
    },
    commands: share => (body, stdin) => {
      bodies.push(body)
      const request = RecorderRequest.parse(JSON.parse(new TextDecoder().decode(stdin)))
      seen.push(request)
      if (request.command === 'probe') writeStamped(hostDirOf(share, request.clockStamp), 'stamp', time.clock())
      const reply = answer(request, time)
      if (!('kind' in reply)) return reply
      if (request.command === 'collect' && reply.kind === 'collected') {
        for (const file of reply.files) writeStamped(join(hostDirOf(share, request.outDir), file.name), 'x'.repeat(file.bytes), time.clock())
      }
      return {code: 0, stdout: `${JSON.stringify(reply)}\n`}
    }
  })
  return {...world, time, seen, bodies, ownerLaunches}
}

const lit = {width: 2548, height: 2726, litFraction: 0.6}
const black = {...lit, litFraction: 0}
const probed = (time: FakeTime, stats = lit): RecorderReply => ({kind: 'probed', guestMs: time.clock(), stats, source: 'ddagrab'})
const noRecording: RecorderReply = {kind: 'refused', message: 'no recording is running', reason: 'no-recording'}

test('segmentIndex reads segment-3.mkv as 3, throws EXIT.ioErr for segment-x.mkv, and returns undefined for notes.txt', () => {
  const world = modelWorld(() => noRecording)
  const {segmentIndex} = world.recorder

  expect(segmentIndex('segment-3.mkv')).toBe(3)
  const error = vmErrorFrom(() => segmentIndex('segment-x.mkv'))
  expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.ioErr, message: 'segment-x.mkv looks like a kept segment but has no segment number'})
  expect(segmentIndex('notes.txt')).toBeUndefined()
  expect(segmentIndex('segment-1.mov')).toBeUndefined()
  world.clean()
})

test('every request runs the fixed recorder script through vm-launcher with the request on stdin', () => {
  const world = modelWorld(request => ({kind: 'done', message: `${request.command} done`}))

  world.recorder.mark(VM, 'note', 'Saved; Remove-Item C:\\ -Recurse')

  expect(world.bodies).toEqual([RECORDER_SCRIPT])
  expect(world.seen).toEqual([{command: 'mark', mark: {kind: 'note', text: 'Saved; Remove-Item C:\\ -Recurse'}}])
  expect(world.ownerLaunches).toEqual([])
  world.clean()
})

test('start, mark, and stop work on a guest with no worktree', () => {
  const files = [{name: 'recording.json', bytes: 40}, {name: 'timeline.jsonl', bytes: 10}, {name: 'segment-1.mkv', bytes: 300}]
  const world = modelWorld(
    (request, time) => {
      switch (request.command) {
        case 'probe':
          return probed(time)
        case 'stop':
          return {kind: 'stopped', message: '', files, guestFiles: ['C:\\state\\segment-1.mkv']}
        case 'collect':
          return {kind: 'collected', files}
        default:
          return {kind: 'done', message: `${request.command} done`}
      }
    },
    {worktree: false}
  )

  const started = world.recorder.start(VM, STEP, 'Save a note')
  const marked = world.recorder.mark(VM, 'note', 'Saved')
  const stopped = world.recorder.stop(VM, world.save)

  expect([started, marked]).toEqual([0, 0])
  expect(stopped.guestFiles).toEqual(['C:\\state\\segment-1.mkv'])
  expect(readdirSync(world.sources).sort()).toEqual(['recording.json', 'segment-1.mkv', 'timeline.jsonl'])
  world.clean()
})

test('a start request that fails after the owner launched stops and discards that capture, then fails', () => {
  const world = modelWorld((request, time) => {
    switch (request.command) {
      case 'probe':
        return probed(time)
      case 'start':
        return {code: 0, stdout: 'garbled\n'}
      case 'stop':
        return {kind: 'stopped', message: '', files: [{name: 'segment-1.mkv', bytes: 3}], guestFiles: ['C:\\state\\segment-1.mkv']}
      default:
        return {kind: 'done', message: 'deleted'}
    }
  })

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.exitCode).toBe(EXIT.software)
  expect(error.message).toBe(`vm-recorder in ${VM} gave no reply to start (exit 0): garbled. vm stopped the capture the recorder had started and deleted its segments`)
  expect(world.seen.slice(-3)).toEqual([
    {command: 'start', step: 'save-note', caption: 'Save a note', expected: {width: 2548, height: 2726}},
    {command: 'stop', step: 'save-note'},
    {command: 'discard', files: ['C:\\state\\segment-1.mkv']}
  ])
  world.clean()
})

test('a start request that fails, with a stop that also fails, says to run vm record stop', () => {
  const world = modelWorld((request, time) => {
    if (request.command === 'probe') return probed(time)
    if (request.command === 'start') return {code: 0, stdout: 'garbled\n'}
    return {kind: 'failed', message: 'the pipe is gone'}
  })

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.message).toBe(
    `vm-recorder in ${VM} gave no reply to start (exit 0): garbled. vm could not stop the recorder (the recorder in ${VM} did not stop cleanly: the pipe is gone); run vm record stop before the next start`
  )
  expect(world.seen.at(-1)).toEqual({command: 'stop', step: 'save-note'})
  world.clean()
})

test('a lost start reply while another step records leaves that step alone and says the start outcome is unknown', () => {
  const world = modelWorld((request, time) => {
    if (request.command === 'probe') return probed(time)
    if (request.command === 'start') return {code: 0, stdout: 'garbled\n'}
    return {kind: 'refused', message: 'step open-note is recording, not step save-note', reason: 'other-step'}
  })

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.message).toBe(
    `vm-recorder in ${VM} gave no reply to start (exit 0): garbled. step open-note is recording, not step save-note, so vm left it alone, and the outcome of this start is unknown`
  )
  expect(world.seen.at(-1)).toEqual({command: 'stop', step: 'save-note'})
  world.clean()
})

test('a lost start reply whose cleanup stop finds no movie says so and says to run vm record stop', () => {
  const world = modelWorld((request, time) => {
    if (request.command === 'probe') return probed(time)
    if (request.command === 'start') return {code: 0, stdout: 'garbled\n'}
    return {kind: 'refused', message: 'no movie at C:\\state\\segment-1.mkv', reason: 'no-movie'}
  })

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.message).toBe(
    `vm-recorder in ${VM} gave no reply to start (exit 0): garbled. The capture the recorder had started has no movie (no movie at C:\\state\\segment-1.mkv); run vm record stop before the next start`
  )
  world.clean()
})

test('a display that stays black is woken at most three times, then the start refuses with the reason and records nothing', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? probed(time, black) : noRecording))

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(RECORDER_REFUSED_EXIT)
  expect(world.wakes()).toBe(START_POLICY.maxWakes)
  expect(world.err).toEqual(['vm: cannot record step save-note in pr-qa-990001-win: the display did not settle within 60 s: the capture is black (0 % of pixels lit)'])
  expect(world.seen.map(request => request.command)).not.toContain('start')
  expect(readdirSync(join(world.recorderShare, 'clock')).filter(name => name.endsWith('.stamp'))).toEqual([])
  world.clean()
})

test('a display that lights up after a wake launches the owner and starts once its size holds', () => {
  const world = modelWorld((request, time) => {
    if (request.command === 'start') return {kind: 'done', message: 'recording step save-note'}
    return probed(time, world.wakes() === 0 ? black : lit)
  })

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(0)
  expect(world.wakes()).toBe(1)
  expect(world.ownerLaunches).toEqual([[RECORDER_TOOL_PATH, 'own']])
  expect(world.seen.at(-1)).toEqual({command: 'start', step: 'save-note', caption: 'Save a note', expected: {width: 2548, height: 2726}})
  expect(world.out).toEqual(['recording step save-note'])
  expect(world.err).toEqual([DISMISS_REMINDER])
  world.clean()
})

test('a guest clock 1500 ms ahead of the stamp the share wrote refuses before any recording starts', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? {...probed(time), guestMs: time.clock() + 1500} : noRecording))

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(RECORDER_REFUSED_EXIT)
  expect(world.err).toEqual(['vm: cannot record step save-note in pr-qa-990001-win: the guest clock is 1500 ms off the host, and a recording needs it within 1000 ms, so the input marks would miss the video'])
  expect(world.seen.map(request => request.command)).not.toContain('start')
  world.clean()
})

test('a start whose last check sees a new size goes back to waiting for the size to hold', () => {
  const sizes = {startCalls: 0}
  const world = modelWorld((request, time) => {
    if (request.command === 'start') {
      sizes.startCalls += 1
      return sizes.startCalls === 1 ? {kind: 'unsettled', stats: {...lit, width: 1280, height: 960}} : {kind: 'done', message: 'recording step save-note'}
    }
    return probed(time, sizes.startCalls === 0 ? lit : {...lit, width: 1280, height: 960})
  })

  const code = world.recorder.start(VM, STEP, 'Save a note')

  expect(code).toBe(0)
  expect(world.seen.flatMap(request => (request.command === 'start' ? [request.expected] : []))).toEqual([
    {width: 2548, height: 2726},
    {width: 1280, height: 960}
  ])
  world.clean()
})

test('an owner that fails to launch twice fails the start at once with exit 69 and sends no start request', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? probed(time) : {kind: 'done', message: 'recording step save-note'}), {ownerCodes: [1, 1]})

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect({code: error.exitCode, message: error.message}).toEqual({
    code: EXIT.unavailable,
    message: `vm-recorder did not start in ${VM} after 2 prlctl exec calls: exit 1: vm-recorder: no desktop session`
  })
  expect(world.ownerLaunches).toHaveLength(2)
  expect(world.seen.map(request => request.command)).not.toContain('start')
  world.clean()
})

test('an owner launch that fails once and then succeeds goes on to start', () => {
  const world = modelWorld((request, time) => (request.command === 'probe' ? probed(time) : {kind: 'done', message: 'recording step save-note'}), {ownerCodes: [1]})

  expect(world.recorder.start(VM, STEP, 'Save a note')).toBe(0)
  expect(world.ownerLaunches).toHaveLength(2)
  world.clean()
})

test('a guest that never replies fails with exit 69 and names the recorder and the request', () => {
  const world = modelWorld(() => ({code: 0, durationMs: 2 * BOUNDS.host.probe}))

  const error = vmErrorFrom(() => world.recorder.start(VM, STEP, 'Save a note'))

  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message.startsWith(`vm-recorder in ${VM} gave no reply to probe: `)).toBe(true)
  world.clean()
})

test('a reply that is not JSON fails with exit 70 and echoes at most 200 characters of it', () => {
  const world = modelWorld(() => ({code: 0, stdout: `${'x'.repeat(500)}\n`}))

  const error = vmErrorFrom(() => world.recorder.pause(VM, 'human sign-in'))

  expect({code: error.exitCode, message: error.message}).toEqual({code: EXIT.software, message: `vm-recorder in ${VM} gave no reply to pause (exit 0): ${'x'.repeat(200)}...`})
  world.clean()
})

test('a refused stop exits 65 with the guest reason, and a refused mark returns 65 after printing it', () => {
  const world = modelWorld(request => (request.command === 'stop' ? noRecording : {kind: 'refused', message: 'no recording is running, so the mark was not logged'}))

  const stopError = vmErrorFrom(() => world.recorder.stop(VM, world.save))
  const marked = world.recorder.mark(VM, 'key', 'Meta+n')

  expect({code: stopError.exitCode, message: stopError.message}).toEqual({code: RECORDER_REFUSED_EXIT, message: 'no recording is running'})
  expect(marked).toBe(RECORDER_REFUSED_EXIT)
  expect(world.err).toEqual(['no recording is running, so the mark was not logged'])
  expect(world.seen.at(-1)).toEqual({command: 'mark', mark: {kind: 'key', key: 'Meta+n'}})
  world.clean()
})

test('pause and resume print the guest message and return 0', () => {
  const world = modelWorld(request => ({kind: 'done', message: `${request.command} done`}))

  expect([world.recorder.pause(VM, 'human sign-in'), world.recorder.resume(VM)]).toEqual([0, 0])

  expect(world.out).toEqual(['pause done', 'resume done'])
  expect(world.seen).toEqual([{command: 'pause', reason: 'human sign-in'}, {command: 'resume'}])
  world.clean()
})

const RESTARTED_FILES = [
  {name: 'recording.json', bytes: 40},
  {name: 'timeline.jsonl', bytes: 0},
  {name: 'segment-1.mkv', bytes: 300},
  {name: 'segment-2.mkv', bytes: 200},
  {name: 'stop-1.log', bytes: 50}
]
const RESTART_MESSAGE = 'ffmpeg stopped the capture 1 time without a request; the recorder restarted it 1 time. Capture gaps: 2.4 s'

test('a stop after an unplanned restart saves the stop log, counts it, and prints the restart summary', () => {
  const world = modelWorld(request => {
    if (request.command === 'stop') return {kind: 'stopped', message: RESTART_MESSAGE, files: RESTARTED_FILES, guestFiles: ['C:\\state\\segment-1.mkv', 'C:\\state\\segment-1.log']}
    return {kind: 'collected', files: RESTARTED_FILES}
  })

  const stopped = world.recorder.stop(VM, world.save)

  expect(stopped).toEqual({guestFiles: ['C:\\state\\segment-1.mkv', 'C:\\state\\segment-1.log'], logCount: 1})
  expect(readdirSync(world.sources).sort()).toEqual(['recording.json', 'segment-1.mkv', 'segment-2.mkv', 'stop-1.log', 'timeline.jsonl'])
  expect(world.err).toEqual([RESTART_MESSAGE])
  expect(readdirSync(join(world.recorderShare, 'out'))).toEqual([])
  world.clean()
})

test('a collect that runs past its bound keeps the share folder and says to run stop again', () => {
  const files = [{name: 'segment-1.mkv', bytes: 300}]
  const world = modelWorld((request, time) => {
    if (request.command === 'stop') return {kind: 'stopped', message: '', files, guestFiles: ['C:\\state\\segment-1.mkv']}
    if (request.command === 'collect') writeStamped(join(hostDirOf(world.share, request.outDir), 'segment-1.mkv'), 'x'.repeat(100), time.clock())
    return {code: 0, durationMs: 2 * BOUNDS.host.collect(300)}
  })

  const error = vmErrorFrom(() => world.recorder.stop(VM, world.save))

  const outDirs = readdirSync(join(world.recorderShare, 'out'))
  expect(outDirs).toHaveLength(1)
  const kept = join(world.recorderShare, 'out', outDirs[0] ?? '')
  expect(error.exitCode).toBe(EXIT.unavailable)
  expect(error.message).toContain(`The copies so far stay in ${kept}; run vm record stop again to collect the sources`)
  expect(existsSync(join(kept, 'segment-1.mkv'))).toBe(true)
  world.clean()
})

test('discard sends the guest files and warns instead of failing when the guest refuses', () => {
  const world = modelWorld(() => ({kind: 'failed', message: 'C:\\elsewhere\\x.mkv is not a segment file'}))

  world.recorder.discard(VM, ['C:\\elsewhere\\x.mkv'])

  expect(world.seen).toEqual([{command: 'discard', files: ['C:\\elsewhere\\x.mkv']}])
  expect(world.warnings).toEqual([`could not delete the segment files in ${VM}: C:\\elsewhere\\x.mkv is not a segment file`])
  world.clean()
})

test('start, stop, and discard run the real guest recorder through vm-launcher and leave the sources on the host', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'vm-win-rec-'))
  const children: ReturnType<typeof Bun.spawn>[] = []
  const setupFor = (share: FakeShare) =>
    JSON.stringify({fake: {frame: {width: 64, height: 48, lit: true}}, stateDir: join(stateDir, 'state'), pipe: join(stateDir, 'owner.sock'), share})
  const shareRef: {share: FakeShare | undefined} = {share: undefined}
  const world = recorderWorld({
    time: fakeTime(Date.now()),
    timing: {...RECORDER_TIMING, policy: {...START_POLICY, settleMs: 0}, probeGapMs: 50, pollMs: 20, guest: GUEST_TIMEOUTS},
    owner: () => {
      if (shareRef.share === undefined) return {code: EXIT.software, stderr: 'no share'}
      children.push(Bun.spawn([process.execPath, TOOL, 'own', setupFor(shareRef.share)], {stdout: 'ignore', stderr: 'inherit'}))
      return {code: 0}
    },
    commands: share => {
      shareRef.share = share
      return (_body, stdin) => {
        const result = Bun.spawnSync([process.execPath, TOOL, 'request', setupFor(share)], {stdin: stdin ?? new Uint8Array(), stderr: 'inherit'})
        return {code: result.exitCode, stdout: new Uint8Array(result.stdout), durationMs: 1}
      }
    }
  })

  const started = world.recorder.start(VM, STEP, 'Save a note')
  Bun.sleepSync(300)
  const stopped = world.recorder.stop(VM, world.save)

  expect(started).toBe(0)
  expect(world.out).toEqual(['recording step save-note'])
  expect(world.err).toEqual([DISMISS_REMINDER])
  expect(readdirSync(world.sources).sort()).toEqual(['recording.json', 'segment-1.mkv', 'timeline.jsonl'])
  expect(JSON.parse(readFileSync(join(world.sources, 'recording.json'), 'utf8'))).toMatchObject({step: 'save-note', caption: 'Save a note', screen: {width: 64, height: 48}})
  expect(readFileSync(join(world.sources, 'segment-1.mkv'), 'utf8').endsWith('MKV-TRAILER')).toBe(true)
  expect(stopped.logCount).toBe(0)
  expect(stopped.guestFiles).toContain(join(stateDir, 'state', 'segment-1.mkv'))
  expect(readdirSync(join(world.recorderShare, 'out'))).toEqual([])

  world.recorder.discard(VM, stopped.guestFiles)

  expect(existsSync(join(stateDir, 'state', 'segment-1.mkv'))).toBe(false)
  expect(world.warnings).toEqual([])
  for (const child of children) child.kill()
  world.clean()
  rmSync(stateDir, {recursive: true, force: true})
}, 60_000)

test('an input mark sends the timeline event, and a refusal means no recording, printed nowhere', () => {
  const event = {kind: 'click' as const, label: 'Drag', point: {x: 300, y: 20}, at: 1761200000, endAt: 1761200000.3}
  const marking = modelWorld(() => ({kind: 'done', message: 'marked Drag'}))
  const refusing = modelWorld(() => ({kind: 'refused', message: 'no recording is running, so the mark was not logged'}))

  expect([marking.recorder.markInput(VM, event), refusing.recorder.markInput(VM, event)]).toEqual(['marked', 'not-recording'])
  expect(marking.seen).toEqual([{command: 'mark', mark: {kind: 'event', event}}])
  expect(refusing.err).toEqual([])
  marking.clean()
  refusing.clean()
})
