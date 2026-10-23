import {afterAll, expect, test} from 'bun:test'
import {existsSync, mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {joinSegments, renderVideo} from './render'

const STARTED_AT = 1_700_000_000
// A hang guard above the 150 s Chrome deadline these renders get, because a loaded host can keep Chrome past 30 s.
const RENDER_BUDGET_MS = 180_000

const scratchDirs: string[] = []

function scratchDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratchDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, {recursive: true, force: true})
})

async function probeVideo(path: string) {
  const ffprobe = Bun.spawn(
    ['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height:format=duration', '-of', 'json', path],
    {stdout: 'pipe'}
  )
  const parsed = JSON.parse(await new Response(ffprobe.stdout).text())
  return {...parsed.streams[0], duration: Number(parsed.format.duration)}
}

async function makeRecording(dir: string, seconds: number) {
  const movie = join(dir, 'step.mov')
  const ffmpeg = Bun.spawn(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc2=s=2048x1536:d=${seconds}:r=30`, '-c:v', 'libx264', '-preset', 'ultrafast', movie])
  expect(await ffmpeg.exited).toBe(0)
  return movie
}

test('cuts idle time, adds the caption band, and writes a web-ready H.264 file', async () => {
  const dir = scratchDir('qa-video-render-')
  const movie = await makeRecording(dir, 20)
  const out = join(dir, 'step.mp4')

  const result = await renderVideo({
    movie,
    recording: {step: 1, caption: 'Open the note & check the title', startedAt: STARTED_AT},
    events: [
      {kind: 'click', label: 'Click', text: 'New note', point: {x: 300, y: 200}, at: STARTED_AT + 1, endAt: STARTED_AT + 1.2},
      {kind: 'key', label: 'Pressed', text: '⌘ K', keys: ['⌘', 'K'], at: STARTED_AT + 15, endAt: STARTED_AT + 15.1}
    ],
    fonts: {ui: '/missing/ui.woff2', uiBold: '/missing/bold.woff2', mono: '/missing/mono.woff2'},
    renderDeadlineMs: 150_000,
    out
  })

  expect(existsSync(out)).toBe(true)
  const video = await probeVideo(out)
  expect(video).toMatchObject({codec_name: 'h264', width: 1024, height: 864})
  expect(video.duration).toBeLessThan(12)
  expect(Math.abs(video.duration - result.duration)).toBeLessThan(0.2)
}, RENDER_BUDGET_MS)

test('joins capture segments into one movie that spans the wall-clock time, holding frames across gaps', async () => {
  const dir = scratchDir('qa-video-join-')
  const first = await makeRecording(dir, 4)
  const secondDir = scratchDir('qa-video-join-')
  const second = await makeRecording(secondDir, 3)
  const out = join(dir, 'joined.mov')

  await joinSegments([{movie: first, startedAt: STARTED_AT}, {movie: second, startedAt: STARTED_AT + 6}], out)

  const video = await probeVideo(out)
  expect(Math.abs(video.duration - 9)).toBeLessThan(0.2)
}, 120_000)

test('keeps still stretches of a capture that only writes frames when the screen changes', async () => {
  const dir = scratchDir('qa-video-vfr-')
  const movie = join(dir, 'still.mov')
  const ffmpeg = Bun.spawn([
    'ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1024x768:d=20:r=30',
    '-vf', "select='lt(t,2)+gte(t,18)'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-preset', 'ultrafast', movie
  ])
  expect(await ffmpeg.exited).toBe(0)
  const out = join(dir, 'still.mp4')

  const result = await renderVideo({
    movie,
    recording: {step: 1, caption: 'Still screen', startedAt: STARTED_AT},
    events: [{kind: 'click', label: 'Click', text: 'Save', point: {x: 300, y: 200}, at: STARTED_AT + 10, endAt: STARTED_AT + 10.2}],
    fonts: {ui: '/missing/ui.woff2', uiBold: '/missing/bold.woff2', mono: '/missing/mono.woff2'},
    renderDeadlineMs: 150_000,
    out
  })

  const video = await probeVideo(out)
  expect(Math.abs(video.duration - result.duration)).toBeLessThan(0.2)
}, RENDER_BUDGET_MS)

test('holds the last frame until the logged stop when the screen stayed still at the end', async () => {
  const dir = scratchDir('qa-video-tail-')
  const movie = await makeRecording(dir, 1.1)
  const out = join(dir, 'tail.mp4')

  const result = await renderVideo({
    movie,
    recording: {step: 1, caption: 'Still end', startedAt: STARTED_AT, stoppedAt: STARTED_AT + 4.5},
    events: [{kind: 'note', label: 'Action', text: 'Saved', at: STARTED_AT + 4, endAt: STARTED_AT + 4.3}],
    fonts: {ui: '/missing/ui.woff2', uiBold: '/missing/bold.woff2', mono: '/missing/mono.woff2'},
    renderDeadlineMs: 150_000,
    out
  })

  const video = await probeVideo(out)
  expect(Math.abs(video.duration - 4.5)).toBeLessThan(0.2)
  expect(Math.abs(result.duration - 4.5)).toBeLessThan(0.2)
}, RENDER_BUDGET_MS)

test('cuts the last frame hold at the logged stop when the movie runs past it', async () => {
  const dir = scratchDir('qa-video-overrun-')
  const movie = await makeRecording(dir, 4)
  const out = join(dir, 'overrun.mp4')

  const result = await renderVideo({
    movie,
    recording: {step: 1, caption: 'Overrun', startedAt: STARTED_AT, stoppedAt: STARTED_AT + 3},
    events: [{kind: 'note', label: 'Action', text: 'Saved', at: STARTED_AT + 2.5, endAt: STARTED_AT + 2.8}],
    fonts: {ui: '/missing/ui.woff2', uiBold: '/missing/bold.woff2', mono: '/missing/mono.woff2'},
    renderDeadlineMs: 150_000,
    out
  })

  const video = await probeVideo(out)
  expect(Math.abs(video.duration - 3)).toBeLessThan(0.2)
  expect(Math.abs(result.duration - 3)).toBeLessThan(0.2)
}, RENDER_BUDGET_MS)
