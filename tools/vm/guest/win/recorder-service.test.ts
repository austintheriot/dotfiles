import {expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {recorderBounds, type GuestTimeouts, type RecorderReply, type RecorderRequest} from '../../src/platform/win/capture-core'
import type {FakeFfmpegOptions} from './fake-ffmpeg'
import {createMcpTap} from './mcp-tap'
import {handleClient, recorderLog, runOwner, type RecorderPlan} from './recorder-service'

const FAKE_FFMPEG = join(import.meta.dir, 'fake-ffmpeg.ts')
const TIMEOUTS: GuestTimeouts = {probeMs: 2000, firstFrameMs: 2000, stopMs: 2000, killGraceMs: 1000, ownerConnectMs: 2000, restartFirstMs: 100, restartMaxMs: 400}

type Stopped = Extract<RecorderReply, {kind: 'stopped'}>
type Collected = {stopped: Stopped; outDir: string; out(name: string): string}

function makeWorld(fake: FakeFfmpegOptions = {}, overrides: Partial<RecorderPlan> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vm-rec-'))
  const stateDir = join(dir, 'state')
  const counterFile = join(dir, 'ffmpeg-runs')
  const plan: RecorderPlan = {
    ffmpeg: [process.execPath, FAKE_FFMPEG, JSON.stringify({counterFile, ...fake})],
    stateDir,
    pipe: join(dir, 'owner.sock'),
    killCapture: pid => process.kill(pid, 'SIGKILL'),
    now: () => Date.now(),
    timeouts: TIMEOUTS,
    limits: {maxSegments: 50, quickDeathMs: 200},
    launchMs: 200,
    ...overrides
  }
  const request = (body: RecorderRequest): Promise<RecorderReply> => handleClient(JSON.stringify(body), plan)
  const start = async (body: RecorderRequest = START) => {
    const owner = runOwner(plan)
    return {owner, reply: await request(body)}
  }
  const counter = {next: 0}
  const collect = async (): Promise<Collected> => {
    const stopped = await request({command: 'stop'})
    if (stopped.kind !== 'stopped') throw new Error(`stop replied ${JSON.stringify(stopped)}`)
    counter.next += 1
    const outDir = join(dir, 'share', `out-${counter.next}`)
    const collected = await request({command: 'collect', outDir})
    if (collected.kind !== 'collected') throw new Error(`collect replied ${JSON.stringify(collected)}`)
    expect(collected.files).toEqual(stopped.files)
    return {stopped, outDir, out: name => readFileSync(join(outDir, name), 'utf8')}
  }
  const ffmpegRuns = () => (existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0)
  const clean = () => rmSync(dir, {recursive: true, force: true})
  return {dir, stateDir, plan, request, start, collect, ffmpegRuns, clean}
}

const START = {command: 'start', step: 'save-note', caption: 'Save a note', expected: {width: 64, height: 48}} as const
const names = (reply: Stopped) => reply.files.map(file => file.name)

test('probe reports the ddagrab frame size and writes the clock stamp after it reads the guest clock', async () => {
  const world = makeWorld({frame: {width: 64, height: 48, lit: true}})
  const clockStamp = join(world.dir, 'clock.stamp')

  const reply = await world.request({command: 'probe', clockStamp})

  expect(reply).toMatchObject({kind: 'probed', source: 'ddagrab', stats: {width: 64, height: 48, litFraction: 1}})
  if (reply.kind !== 'probed') throw new Error('unreachable')
  expect(statSync(clockStamp).mtimeMs).toBeGreaterThanOrEqual(Math.floor(reply.guestMs) - 1)
  world.clean()
})

test('probe falls back to gdigrab, and refuses with both reasons when neither gives a frame', async () => {
  const fallback = makeWorld({failSources: ['ddagrab']})
  const neither = makeWorld({failSources: ['ddagrab', 'gdigrab']})

  const fellBack = await fallback.request({command: 'probe', clockStamp: join(fallback.dir, 'stamp')})
  const refused = await neither.request({command: 'probe', clockStamp: join(neither.dir, 'stamp')})

  expect(fellBack).toMatchObject({kind: 'probed', source: 'gdigrab'})
  expect(refused).toEqual({
    kind: 'refused',
    message:
      'no capture source gave a first frame (ddagrab: ffmpeg exited 1: fake ffmpeg: ddagrab is not available; gdigrab: ffmpeg exited 1: fake ffmpeg: gdigrab is not available)'
  })
  for (const world of [fallback, neither]) world.clean()
})

test('start, stop, and collect leave the finished segment, recording.json, and timeline.jsonl in the out folder, and the owner exits', async () => {
  const world = makeWorld()

  const started = await world.start()
  await Bun.sleep(300)
  const {stopped, out} = await world.collect()

  expect(started.reply).toEqual({kind: 'done', message: 'recording step save-note'})
  expect(await started.owner).toBe(0)
  expect(stopped.message).toBe('')
  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  expect(out('segment-1.mkv').endsWith('MKV-TRAILER')).toBe(true)
  const recording = JSON.parse(out('recording.json')) as Record<string, unknown>
  expect(recording).toMatchObject({step: 'save-note', caption: 'Save a note', screen: {width: 64, height: 48}, segments: [{startedAt: expect.any(Number)}]})
  expect(recording['stoppedAt']).toBeGreaterThan(Number(recording['startedAt']))
  expect(stopped.guestFiles).toEqual([join(world.stateDir, 'segment-1.mkv'), join(world.stateDir, 'segment-1.log')])
  world.clean()
})

test('a second start while a step records reaches the running owner and refuses, and the second owner leaves at once', async () => {
  const world = makeWorld()
  const first = await world.start()

  const second = await world.start({...START, step: 'other'})
  const stopped = await world.request({command: 'stop'})

  expect(second.reply).toEqual({kind: 'refused', message: 'step save-note is still recording. Run stop first.'})
  expect(await second.owner).toBe(0)
  expect(stopped.kind).toBe('stopped')
  expect(await first.owner).toBe(0)
  world.clean()
})

test('a start whose last check sees another capture size records nothing, reports the size, and the owner leaves', async () => {
  const world = makeWorld({frame: {width: 2548, height: 2726, lit: true}})

  const {reply, owner} = await world.start({...START, expected: {width: 1280, height: 960}})

  expect(reply).toEqual({kind: 'unsettled', stats: {width: 2548, height: 2726, litFraction: 1}})
  expect(await owner).toBe(0)
  expect(existsSync(join(world.stateDir, 'recording.json'))).toBe(false)
  world.clean()
})

test('a start whose last check sees a black frame records nothing', async () => {
  const world = makeWorld({frame: {width: 64, height: 48, lit: false}})

  const {reply} = await world.start()

  expect(reply).toMatchObject({kind: 'unsettled', stats: {litFraction: 0}})
  world.clean()
})

test('a start that gets no first frame from ddagrab records with gdigrab', async () => {
  const world = makeWorld({silentSources: ['ddagrab']}, {timeouts: {...TIMEOUTS, probeMs: 500, firstFrameMs: 500}})

  const started = await world.start()
  const {stopped} = await world.collect()

  expect(started.reply.kind).toBe('done')
  expect(names(stopped)).toContain('segment-1.mkv')
  world.clean()
})

test('pause, mark, and resume log the pause and the key, and the resumed segment is marked', async () => {
  const world = makeWorld()
  await world.start()

  const marked = await world.request({command: 'mark', mark: {kind: 'key', key: 'Control+s'}})
  const paused = await world.request({command: 'pause', reason: 'human sign-in'})
  const markWhilePaused = await world.request({command: 'mark', mark: {kind: 'note', text: 'Saved'}})
  const stopWhilePaused = await world.request({command: 'stop'})
  const resumed = await world.request({command: 'resume'})
  const {stopped, out} = await world.collect()

  expect([marked, paused, resumed].map(reply => reply.kind)).toEqual(['done', 'done', 'done'])
  expect(markWhilePaused).toEqual({kind: 'refused', message: 'the recording is paused, so the mark was not logged'})
  expect(stopWhilePaused).toEqual({kind: 'refused', message: 'the step is paused. Run resume first, so the video ends on the outcome.', reason: 'paused'})
  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv', 'segment-2.mkv'])
  const events = out('timeline.jsonl').trim().split('\n').map(line => JSON.parse(line) as {kind: string; text: string})
  expect(events.map(event => [event.kind, event.text])).toEqual([
    ['key', expect.any(String)],
    ['pause', 'human sign-in']
  ])
  const recording = JSON.parse(out('recording.json')) as {segments: {resumed?: boolean}[]}
  expect(recording.segments.map(segment => segment.resumed === true)).toEqual([false, true])
  world.clean()
})

test('a mark appends a timeline event as the logging proxy sends it', async () => {
  const world = makeWorld()
  await world.start()
  const click = {kind: 'click', label: 'Clicked', text: 'Save', at: 10, endAt: 10.3, point: {x: 40, y: 80}} as const

  const marked = await world.request({command: 'mark', mark: {kind: 'event', event: click}})
  const {out} = await world.collect()

  expect(marked).toEqual({kind: 'done', message: 'marked Clicked: Save'})
  expect(JSON.parse(out('timeline.jsonl').trim())).toEqual(click)
  world.clean()
})

test('a capture that ends on its own is restarted, the stop names the restart and the gap, and its ffmpeg log comes back as stop-1.log', async () => {
  const world = makeWorld({exitAfterMs: 300, exitRuns: 1})
  await world.start()
  await Bun.sleep(1200)

  const {stopped, out} = await world.collect()

  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv', 'segment-2.mkv', 'stop-1.log'])
  expect(stopped.message).toMatch(/^ffmpeg stopped the capture 1 time\(s\) without a request; the recorder restarted it 1 time\(s\)\. Capture gaps: \d+\.\d s$/)
  expect(out('stop-1.log')).toContain('fake ffmpeg: run 1 lost the desktop duplication')
  expect(stopped.guestFiles).toEqual(['segment-1.mkv', 'segment-2.mkv', 'segment-1.log', 'segment-2.log'].map(name => join(world.stateDir, name)))
  world.clean()
}, 15_000)

test('a capture that keeps dying stops at the segment limit, and the stop names the gap until stop', async () => {
  const world = makeWorld({exitAfterMs: 150}, {limits: {maxSegments: 3, quickDeathMs: 100}})
  await world.start()
  await Bun.sleep(2000)

  const {stopped} = await world.collect()

  expect(world.ffmpegRuns()).toBe(3)
  expect(names(stopped).filter(name => name.startsWith('segment-'))).toEqual(['segment-1.mkv', 'segment-2.mkv', 'segment-3.mkv'])
  expect(stopped.message).toMatch(/^ffmpeg stopped the capture 3 time\(s\) without a request; the recorder restarted it 2 time\(s\)\. Capture gaps: .*until stop$/)
  world.clean()
}, 15_000)

test('a restart that fails is tried again with a growing delay until stop', async () => {
  const world = makeWorld({exitAfterMs: 200, failFromRun: 2})
  await world.start()
  await Bun.sleep(2000)

  const {stopped} = await world.collect()

  expect(world.ffmpegRuns()).toBeGreaterThanOrEqual(4)
  expect(world.ffmpegRuns()).toBeLessThan(20)
  expect(stopped.message).toMatch(/^ffmpeg stopped the capture 1 time\(s\) without a request; the recorder restarted it 0 time\(s\)\. Capture gaps: \d+\.\d s until stop$/)
  world.clean()
}, 15_000)

test('an ffmpeg that ignores q is ended after the stop bound, and the stop still keeps the segment', async () => {
  const world = makeWorld({ignoreQuit: true}, {timeouts: {...TIMEOUTS, stopMs: 300}})
  await world.start()
  await Bun.sleep(300)

  const {stopped, out} = await world.collect()

  expect(names(stopped)).toContain('segment-1.mkv')
  expect(out('segment-1.mkv').endsWith('MKV-TRAILER')).toBe(false)
  world.clean()
}, 15_000)

function orphanWorld(paused: boolean) {
  const world = makeWorld()
  mkdirSync(world.stateDir, {recursive: true})
  const movie = join(world.stateDir, 'segment-1.mkv')
  const orphan = Bun.spawn([...world.plan.ffmpeg, 'gdigrab', movie], {stdin: 'pipe', stdout: 'ignore', stderr: 'ignore'})
  writeFileSync(join(world.stateDir, 'capture.json'), JSON.stringify({pid: orphan.pid}))
  writeFileSync(join(world.stateDir, 'timeline.jsonl'), '')
  const startedAt = Date.now() / 1000
  writeFileSync(join(world.stateDir, 'recording.json'), JSON.stringify({step: 'save-note', caption: 'c', startedAt, movie, segments: [{movie, startedAt}], screen: {width: 64, height: 48}}))
  if (paused) writeFileSync(join(world.stateDir, 'paused'), JSON.stringify({at: startedAt + 0.1, reason: 'human sign-in'}))
  return {...world, orphan}
}

test('stop after the owner died keeps the segments on disk and ends the capture it left', async () => {
  const world = orphanWorld(false)
  await Bun.sleep(300)

  const {stopped} = await world.collect()

  expect(await world.orphan.exited).not.toBe(0)
  expect(stopped.message).toBe('the recorder process in the guest was gone, so the last segment can end early')
  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  world.clean()
})

test('a stop for another step leaves the running step alone and refuses with the step that records', async () => {
  const world = makeWorld()
  await world.start()

  const refused = await world.request({command: 'stop', step: 'other-step'})
  const {stopped} = await world.collect()

  expect(refused).toEqual({kind: 'refused', message: 'step save-note is recording, not step other-step', reason: 'other-step'})
  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  world.clean()
})

test('with the owner gone, a stop for another step leaves the step and its capture alone', async () => {
  const world = orphanWorld(false)
  await Bun.sleep(300)

  const refused = await world.request({command: 'stop', step: 'other-step'})
  const {stopped} = await world.collect()

  expect(refused).toEqual({kind: 'refused', message: 'step save-note is recording, not step other-step', reason: 'other-step'})
  expect(names(stopped)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  world.clean()
})

test('with the owner gone, stop refuses while paused, and resume ends the pause with its span so stop can keep the step', async () => {
  const world = orphanWorld(true)
  await Bun.sleep(300)

  const stopWhilePaused = await world.request({command: 'stop'})
  const resumed = await world.request({command: 'resume'})
  const {out} = await world.collect()

  expect(stopWhilePaused).toEqual({kind: 'refused', message: 'the step is paused. Run resume first, so the video ends on the outcome.', reason: 'paused'})
  expect(resumed).toEqual({kind: 'refused', message: 'the recorder process in the guest is gone, so vm-recorder ended the pause without a new segment. Run stop to keep what it recorded.'})
  expect(JSON.parse(out('timeline.jsonl').trim())).toMatchObject({kind: 'pause', text: 'human sign-in'})
  world.orphan.kill()
  world.clean()
})

test('a stop that runs again before collect returns the same sources, and after discard there is no recording', async () => {
  const world = makeWorld()
  await world.start()
  await Bun.sleep(200)
  const first = await world.request({command: 'stop'})

  const again = await world.request({command: 'stop'})
  if (first.kind !== 'stopped' || again.kind !== 'stopped') throw new Error(`stop replied ${JSON.stringify([first, again])}`)
  const discarded = await world.request({command: 'discard', files: again.guestFiles})
  const afterDiscard = await world.request({command: 'stop'})

  expect(again.files).toEqual(first.files)
  expect(again.message).toBe('step save-note was already stopped, so vm-recorder returns its sources again')
  expect(discarded).toEqual({kind: 'done', message: 'deleted 2 segment files'})
  expect(afterDiscard).toEqual({kind: 'refused', message: 'no recording is running', reason: 'no-recording'})
  world.clean()
})

test('a malformed recording.json is an error that start and stop keep, never a reset', async () => {
  const world = makeWorld()
  mkdirSync(world.stateDir, {recursive: true})
  const recordingPath = join(world.stateDir, 'recording.json')
  writeFileSync(recordingPath, '{"step": 3')
  writeFileSync(join(world.stateDir, 'segment-1.mkv'), 'kept')

  const started = await world.start()
  const stopped = await world.request({command: 'stop'})

  const reason = `${recordingPath} is not a recording, so vm-recorder keeps it and its segments. Delete it to record again.`
  expect(started.reply).toEqual({kind: 'failed', message: reason})
  expect(stopped).toEqual({kind: 'failed', message: reason})
  expect(readFileSync(join(world.stateDir, 'segment-1.mkv'), 'utf8')).toBe('kept')
  world.clean()
})

test('mark with no recording refuses, and stop with no recording refuses', async () => {
  const world = makeWorld()

  const marked = await world.request({command: 'mark', mark: {kind: 'note', text: 'Saved'}})
  const stopped = await world.request({command: 'stop'})

  expect(marked).toEqual({kind: 'refused', message: 'no recording is running, so the mark was not logged'})
  expect(stopped).toEqual({kind: 'refused', message: 'no recording is running', reason: 'no-recording'})
  world.clean()
})

test('a mark with an empty key refuses with the mac usage text and logs nothing', async () => {
  const world = makeWorld()
  await world.start()

  const marked = await world.request({command: 'mark', mark: {kind: 'key', key: ''}})
  const {out} = await world.collect()

  expect(marked).toEqual({kind: 'refused', message: 'usage: mark key <key> | mark note (text on stdin) | mark event (JSON on stdin)'})
  expect(out('timeline.jsonl')).toBe('')
  world.clean()
})

test('after a refused stop, a capture that ends on its own is still restarted', async () => {
  const world = makeWorld({movieless: true, exitAfterMs: 400, exitRuns: 2})
  const {owner} = await world.start()

  const refused = await world.request({command: 'stop'})
  await world.request({command: 'pause', reason: 'human sign-in'})
  await world.request({command: 'resume'})
  await Bun.sleep(1500)
  const runs = world.ffmpegRuns()
  for (const index of [1, 2, 3]) writeFileSync(join(world.stateDir, `segment-${index}.mkv`), 'MKV')
  const stopped = await world.request({command: 'stop'})
  await owner

  expect(refused).toEqual({kind: 'refused', message: `no movie at ${join(world.stateDir, 'segment-1.mkv')}`, reason: 'no-movie'})
  expect(runs).toBe(3)
  expect(stopped.kind).toBe('stopped')
  world.clean()
}, 15_000)

test('an owner that gets no start leaves after its idle bound', async () => {
  const world = makeWorld({}, {launchMs: 50, timeouts: {...TIMEOUTS, ownerConnectMs: 100}})
  const idleMs = recorderBounds(world.plan.timeouts, world.plan.launchMs).ownerIdleMs

  const startedAt = Date.now()
  const code = await runOwner(world.plan)

  expect(code).toBe(0)
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(idleMs - 50)
  expect(Date.now() - startedAt).toBeLessThan(idleMs + 2000)
  world.clean()
}, 15_000)

test('discard deletes only segment movies and logs inside the recorder folder', async () => {
  const world = makeWorld()
  mkdirSync(world.stateDir, {recursive: true})
  const segment = join(world.stateDir, 'segment-1.mkv')
  const log = join(world.stateDir, 'segment-1.log')
  const outside = join(world.dir, 'segment-2.mkv')
  const notSegment = join(world.stateDir, 'recording.json')
  for (const path of [segment, log, outside, notSegment]) writeFileSync(path, 'x')

  const reply = await world.request({command: 'discard', files: [segment, log, outside, notSegment]})

  expect([existsSync(segment), existsSync(log), existsSync(outside), existsSync(notSegment)]).toEqual([false, false, true, true])
  expect(reply).toEqual({kind: 'refused', message: `vm-recorder deletes only its own segment files, so it kept ${outside}, ${notSegment}`})
  expect(readdirSync(world.stateDir)).toEqual(['recording.json'])
  world.clean()
})

test('a request that is not JSON fails with the reason, and the reply echoes at most 200 characters of it', async () => {
  const world = makeWorld()

  const reply = await handleClient(`not json ${'x'.repeat(500)}`, world.plan)

  expect(reply.kind).toBe('failed')
  if (reply.kind !== 'failed') throw new Error('unreachable')
  expect(reply.message.startsWith('vm-recorder got a request that is not JSON: not json x')).toBe(true)
  expect(reply.message.length).toBeLessThan(300)
  world.clean()
})

// The tap reads its clock from the recorder plan, so a browser click lands on the timeline in the seconds the owner stamps its
// segments with. The plan clock here starts far from the wall clock, so a tap that read Date.now would mark a time hours off.
test('a browser click through the tap is marked on the clock the recorder stamps its segments with', async () => {
  const clock = {ms: 1_761_200_000_000}
  const world = makeWorld({}, {now: () => clock.ms})
  const replies: Array<(line: string) => void> = []
  const tap = createMcpTap({
    log: recorderLog(world.plan),
    toServer: line => void replies.push(answer => void tap.fromServer(answer.replace('ID', String(JSON.parse(line).id)))),
    sleep: () => new Promise<void>(() => {}),
    warn: line => {
      throw new Error(line)
    },
    probeNonce: 'test'
  })
  const started = await world.start()
  clock.ms += 2500

  const call = tap.fromClient(JSON.stringify({jsonrpc: '2.0', id: 9, method: 'tools/call', params: {name: 'browser_click', arguments: {target: 'button'}}}))
  await Bun.sleep(0)
  replies.shift()?.(JSON.stringify({jsonrpc: '2.0', id: 'ID', result: {content: [{type: 'text', text: '### Result\n{"x":1,"y":2,"width":3,"height":4,"screenX":0,"screenY":0,"outerWidth":800,"outerHeight":600,"innerWidth":800,"innerHeight":560,"fieldType":"button","autocomplete":"","name":"Save","inFrame":false,"visible":true}\n'}]}}))
  await call
  clock.ms += 500
  tap.fromServer(JSON.stringify({jsonrpc: '2.0', id: 9, result: {content: [{type: 'text', text: 'clicked'}]}}))
  await tap.drained()
  clock.ms += 1000
  const {out} = await world.collect()

  const recording = JSON.parse(out('recording.json')) as {segments: Array<{startedAt: number}>}
  const [click] = out('timeline.jsonl').trim().split('\n').map(line => JSON.parse(line) as {kind: string; at: number; endAt: number})
  expect(recording.segments[0]?.startedAt).toBe(1_761_200_000)
  expect(click).toMatchObject({kind: 'click', at: 1_761_200_002.5, endAt: 1_761_200_003})
  expect(await started.owner).toBe(0)
  world.clean()
})
