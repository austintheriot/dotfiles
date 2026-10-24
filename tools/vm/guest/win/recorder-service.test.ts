import {expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RecorderReply, type RecorderRequest} from '../../src/platform/win/capture-core'
import type {FakeFfmpegOptions} from './fake-ffmpeg'
import {handleRequest, type RecorderPlan} from './recorder-service'

const FAKE_FFMPEG = join(import.meta.dir, 'fake-ffmpeg.ts')
const REPLY_WAIT_MS = 15_000

type World = {
  dir: string
  stateDir: string
  plan: RecorderPlan
  send(request: RecorderRequest): Promise<{reply: RecorderReply; requestDir: string; handled: Promise<number>}>
}

function makeWorld(fake: FakeFfmpegOptions = {}, overrides: Partial<RecorderPlan> = {}): World {
  const dir = mkdtempSync(join(tmpdir(), 'vm-rec-'))
  const stateDir = join(dir, 'state')
  const plan: RecorderPlan = {
    ffmpeg: [process.execPath, FAKE_FFMPEG, JSON.stringify(fake)],
    stateDir,
    pipe: join(dir, 'owner.sock'),
    killCapture: pid => process.kill(pid, 'SIGKILL'),
    now: () => Date.now(),
    timeouts: {probeMs: 5000, firstFrameMs: 2000, stopMs: 5000, ownerReplyMs: 10_000},
    ...overrides
  }
  const counter = {next: 0}
  const send = async (request: RecorderRequest) => {
    counter.next += 1
    const requestDir = join(dir, 'share', `request-${counter.next}`)
    mkdirSync(requestDir, {recursive: true})
    writeFileSync(join(requestDir, 'request.json'), JSON.stringify(request))
    const handled = handleRequest(requestDir, plan)
    const replyPath = join(requestDir, 'reply.json')
    const deadline = Date.now() + REPLY_WAIT_MS
    while (!existsSync(replyPath)) {
      if (Date.now() > deadline) throw new Error(`no reply to ${request.command} within ${REPLY_WAIT_MS} ms`)
      await Bun.sleep(20)
    }
    return {reply: RecorderReply.parse(JSON.parse(readFileSync(replyPath, 'utf8'))), requestDir, handled}
  }
  return {dir, stateDir, plan, send}
}

const START = {command: 'start', step: 'save-note', caption: 'Save a note', expected: {width: 64, height: 48}} as const

test('probe reports the ddagrab frame size and the share of lit pixels', async () => {
  const world = makeWorld({frame: {width: 64, height: 48, lit: true}})

  const {reply} = await world.send({command: 'probe'})

  expect(reply).toMatchObject({kind: 'probed', source: 'ddagrab', stats: {width: 64, height: 48, litFraction: 1}})
  rmSync(world.dir, {recursive: true, force: true})
})

test('probe falls back to gdigrab, and refuses with both reasons when neither gives a frame', async () => {
  const fallback = makeWorld({failSources: ['ddagrab']})
  const neither = makeWorld({failSources: ['ddagrab', 'gdigrab']})

  const fellBack = await fallback.send({command: 'probe'})
  const refused = await neither.send({command: 'probe'})

  expect(fellBack.reply).toMatchObject({kind: 'probed', source: 'gdigrab'})
  expect(refused.reply).toEqual({
    kind: 'refused',
    message:
      'no capture source gave a first frame (ddagrab: ffmpeg exited 1: fake ffmpeg: ddagrab is not available; gdigrab: ffmpeg exited 1: fake ffmpeg: gdigrab is not available)'
  })
  for (const world of [fallback, neither]) rmSync(world.dir, {recursive: true, force: true})
})

test('start then stop leaves the finished segment, recording.json, and timeline.jsonl in the share', async () => {
  const world = makeWorld()

  const started = await world.send(START)
  await Bun.sleep(300)
  const stopped = await world.send({command: 'stop'})

  expect(started.reply).toEqual({kind: 'done', message: 'recording step save-note'})
  expect(await started.handled).toBe(0)
  if (stopped.reply.kind !== 'stopped') throw new Error(`stop replied ${JSON.stringify(stopped.reply)}`)
  expect(stopped.reply.files.map(file => file.name)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  const out = (name: string) => readFileSync(join(stopped.requestDir, 'out', name))
  for (const file of stopped.reply.files) expect(out(file.name).length).toBe(file.bytes)
  expect(out('segment-1.mkv').toString().endsWith('MKV-TRAILER')).toBe(true)
  const recording = JSON.parse(out('recording.json').toString()) as Record<string, unknown>
  expect(recording).toMatchObject({step: 'save-note', caption: 'Save a note', screen: {width: 64, height: 48}, segments: [{startedAt: expect.any(Number)}]})
  expect(recording['stoppedAt']).toBeGreaterThan(Number(recording['startedAt']))
  expect(stopped.reply.guestFiles).toEqual([join(world.stateDir, 'segment-1.mkv')])
  rmSync(world.dir, {recursive: true, force: true})
})

test('start refuses while a step is recording, and stop then works', async () => {
  const world = makeWorld()
  const first = await world.send(START)

  const second = await world.send({...START, step: 'other'})
  const stopped = await world.send({command: 'stop'})

  expect(second.reply).toEqual({kind: 'refused', message: 'step save-note is still recording. Run stop first.'})
  expect(stopped.reply.kind).toBe('stopped')
  expect(await first.handled).toBe(0)
  rmSync(world.dir, {recursive: true, force: true})
})

test('a start whose last check sees another capture size records nothing and reports the size', async () => {
  const world = makeWorld({frame: {width: 2548, height: 2726, lit: true}})

  const {reply} = await world.send({...START, expected: {width: 1280, height: 960}})

  expect(reply).toMatchObject({kind: 'unsettled', stats: {width: 2548, height: 2726}})
  expect(existsSync(join(world.stateDir, 'recording.json'))).toBe(false)
  rmSync(world.dir, {recursive: true, force: true})
})

test('a start whose last check sees a black frame records nothing', async () => {
  const world = makeWorld({frame: {width: 64, height: 48, lit: false}})

  const {reply} = await world.send(START)

  expect(reply).toMatchObject({kind: 'unsettled', stats: {litFraction: 0}})
  rmSync(world.dir, {recursive: true, force: true})
})

test('a start that gets no first frame from ddagrab records with gdigrab', async () => {
  const world = makeWorld({silentSources: ['ddagrab']}, {timeouts: {probeMs: 500, firstFrameMs: 500, stopMs: 5000, ownerReplyMs: 10_000}})

  const probed = await world.send({command: 'probe'})
  const started = await world.send(START)
  const stopped = await world.send({command: 'stop'})

  expect(probed.reply).toMatchObject({kind: 'probed', source: 'gdigrab'})
  expect(started.reply.kind).toBe('done')
  expect(stopped.reply.kind).toBe('stopped')
  rmSync(world.dir, {recursive: true, force: true})
})

test('pause, mark, and resume log the pause and the key, and the resumed segment is marked', async () => {
  const world = makeWorld()
  await world.send(START)

  const marked = await world.send({command: 'mark', kind: 'key', text: 'Control+s'})
  const paused = await world.send({command: 'pause', reason: 'human sign-in'})
  const markWhilePaused = await world.send({command: 'mark', kind: 'note', text: 'Saved'})
  const stopWhilePaused = await world.send({command: 'stop'})
  const resumed = await world.send({command: 'resume'})
  const stopped = await world.send({command: 'stop'})

  expect([marked.reply, paused.reply, resumed.reply].map(reply => reply.kind)).toEqual(['done', 'done', 'done'])
  expect(markWhilePaused.reply).toEqual({kind: 'refused', message: 'the recording is paused, so the mark was not logged'})
  expect(stopWhilePaused.reply).toEqual({kind: 'refused', message: 'the step is paused. Run resume first, so the video ends on the outcome.'})
  if (stopped.reply.kind !== 'stopped') throw new Error(`stop replied ${JSON.stringify(stopped.reply)}`)
  expect(stopped.reply.files.map(file => file.name)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv', 'segment-2.mkv'])
  const out = (name: string) => readFileSync(join(stopped.requestDir, 'out', name), 'utf8')
  const events = out('timeline.jsonl').trim().split('\n').map(line => JSON.parse(line) as {kind: string; text: string})
  expect(events.map(event => [event.kind, event.text])).toEqual([
    ['key', expect.any(String)],
    ['pause', 'human sign-in']
  ])
  const recording = JSON.parse(out('recording.json')) as {segments: {resumed?: boolean}[]}
  expect(recording.segments.map(segment => segment.resumed === true)).toEqual([false, true])
  rmSync(world.dir, {recursive: true, force: true})
})

test('stop after the recorder process died keeps the segments on disk and ends the capture it left', async () => {
  const world = makeWorld()
  mkdirSync(world.stateDir, {recursive: true})
  const movie = join(world.stateDir, 'segment-1.mkv')
  const orphan = Bun.spawn([...world.plan.ffmpeg, 'gdigrab', movie], {stdin: 'pipe', stdout: 'ignore', stderr: 'ignore'})
  await Bun.sleep(300)
  writeFileSync(join(world.stateDir, 'capture.json'), JSON.stringify({pid: orphan.pid}))
  writeFileSync(join(world.stateDir, 'timeline.jsonl'), '')
  const startedAt = Date.now() / 1000
  writeFileSync(join(world.stateDir, 'recording.json'), JSON.stringify({step: 'save-note', caption: 'c', startedAt, movie, segments: [{movie, startedAt}], screen: {width: 64, height: 48}}))

  const stopped = await world.send({command: 'stop'})

  expect(await orphan.exited).not.toBe(0)
  expect(stopped.reply).toMatchObject({kind: 'stopped', message: 'the recorder process in the guest was gone, so the last segment can end early'})
  if (stopped.reply.kind !== 'stopped') throw new Error('unreachable')
  expect(stopped.reply.files.map(file => file.name)).toEqual(['recording.json', 'timeline.jsonl', 'segment-1.mkv'])
  rmSync(world.dir, {recursive: true, force: true})
})

test('mark with no recording refuses, and stop with no recording refuses', async () => {
  const world = makeWorld()

  const marked = await world.send({command: 'mark', kind: 'note', text: 'Saved'})
  const stopped = await world.send({command: 'stop'})

  expect(marked.reply).toEqual({kind: 'refused', message: 'no recording is running, so the mark was not logged'})
  expect(stopped.reply).toEqual({kind: 'refused', message: 'no recording is running'})
  rmSync(world.dir, {recursive: true, force: true})
})

test('discard deletes only segment files inside the recorder folder', async () => {
  const world = makeWorld()
  mkdirSync(world.stateDir, {recursive: true})
  const segment = join(world.stateDir, 'segment-1.mkv')
  const outside = join(world.dir, 'segment-2.mkv')
  const notSegment = join(world.stateDir, 'recording.json')
  for (const path of [segment, outside, notSegment]) writeFileSync(path, 'x')

  const {reply} = await world.send({command: 'discard', files: [segment, outside, notSegment]})

  expect([existsSync(segment), existsSync(outside), existsSync(notSegment)]).toEqual([false, true, true])
  expect(reply).toEqual({kind: 'refused', message: `vm-recorder deletes only its own segment files, so it kept ${outside}, ${notSegment}`})
  rmSync(world.dir, {recursive: true, force: true})
})

test('a second process for the same request runs nothing', async () => {
  const world = makeWorld()
  const {requestDir} = await world.send({command: 'probe'})
  const firstReply = readFileSync(join(requestDir, 'reply.json'), 'utf8')

  expect(await handleRequest(requestDir, world.plan)).toBe(0)

  expect(readFileSync(join(requestDir, 'reply.json'), 'utf8')).toBe(firstReply)
  rmSync(world.dir, {recursive: true, force: true})
})
