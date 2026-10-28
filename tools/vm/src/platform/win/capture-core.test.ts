import {describe, expect, test} from 'bun:test'
import {
  BOUND_MARGIN_MS,
  captureStart,
  GUEST_TIMEOUTS,
  recorderBounds,
  restartDelayMs,
  restartSummary,
  RECORD_FPS,
  stopLogName,
  displayState,
  nextCaptureSource,
  pgmStats,
  progressFrames,
  RecorderReply,
  RecorderRequest,
  recordArgv,
  probeArgv,
  segmentName,
  startStep,
  START_POLICY,
  type FrameSample,
  type StartFacts
} from './capture-core'

describe('nextCaptureSource', () => {
  test('ddagrab first, gdigrab after a ddagrab failure, give up after both', () => {
    expect(nextCaptureSource([])).toBe('ddagrab')
    expect(nextCaptureSource([{source: 'ddagrab', firstFrame: false, error: 'no frame within 20 s'}])).toBe('gdigrab')
    expect(
      nextCaptureSource([
        {source: 'ddagrab', firstFrame: false, error: 'no frame within 20 s'},
        {source: 'gdigrab', firstFrame: false, error: 'ffmpeg exited 1: Could not find window'}
      ])
    ).toEqual({kind: 'give-up', reason: 'no capture source gave a first frame (ddagrab: no frame within 20 s; gdigrab: ffmpeg exited 1: Could not find window)'})
  })

  test('keeps the source whose last attempt gave a first frame', () => {
    expect(nextCaptureSource([{source: 'ddagrab', firstFrame: false}, {source: 'gdigrab', firstFrame: true}])).toBe('gdigrab')
  })

  test('a source that worked once and then failed is not tried again, so the loop ends', () => {
    const attempts = [
      {source: 'gdigrab', firstFrame: true},
      {source: 'gdigrab', firstFrame: false, error: 'exit 1'}
    ] as const
    expect(nextCaptureSource(attempts)).toBe('ddagrab')
    expect(nextCaptureSource([...attempts, {source: 'ddagrab', firstFrame: false, error: 'exit 2'}])).toMatchObject({kind: 'give-up'})
  })
})

describe('captureStart', () => {
  test('a black first frame asks to wake the display before start', () => {
    expect(captureStart({displayAwake: false, clockOffsetMs: 0})).toEqual({kind: 'wake-first'})
    expect(captureStart({displayAwake: true, clockOffsetMs: 0})).toEqual({kind: 'start'})
  })

  test('a clock offset of 1500 ms refuses with a reason', () => {
    const reason = (offset: number) => `the guest clock is ${offset} ms off the host, and a recording needs it within 1000 ms, so the input marks would miss the video`
    expect(captureStart({displayAwake: true, clockOffsetMs: 1500})).toEqual({kind: 'refuse', reason: reason(1500)})
    expect(captureStart({displayAwake: false, clockOffsetMs: -1500})).toEqual({kind: 'refuse', reason: reason(-1500)})
  })

  test('an offset of exactly 1000 ms still starts, and a non-finite offset refuses', () => {
    expect(captureStart({displayAwake: true, clockOffsetMs: 1000})).toEqual({kind: 'start'})
    expect(captureStart({displayAwake: true, clockOffsetMs: Number.NaN}).kind).toBe('refuse')
  })
})

const LIT = 0.6
const sample = (atMs: number, width: number, height: number, litFraction = LIT): FrameSample => ({atMs, width, height, litFraction})

describe('displayState', () => {
  test('one lit frame is not enough: the size must hold for the settle time', () => {
    expect(displayState([sample(0, 2548, 2726)], 3000)).toEqual({kind: 'settling', reason: 'the capture has been 2548x2726 for 0 ms'})
    expect(displayState([sample(0, 2548, 2726), sample(3000, 2548, 2726)], 3000)).toEqual({kind: 'settled', width: 2548, height: 2726})
  })

  test('a size change after resume restarts the settle time', () => {
    const samples = [sample(0, 1280, 960), sample(4000, 1280, 960), sample(5000, 2548, 2726)]
    expect(displayState(samples, 3000)).toEqual({kind: 'settling', reason: 'the capture size changed from 1280x960 to 2548x2726'})
    expect(displayState([...samples, sample(8000, 2548, 2726)], 3000)).toEqual({kind: 'settled', width: 2548, height: 2726})
  })

  test('a late black frame after a settled display is dark again', () => {
    const samples = [sample(0, 2548, 2726), sample(5000, 2548, 2726), sample(21_000, 2548, 2726, 0.004)]
    expect(displayState(samples, 3000)).toEqual({kind: 'dark', reason: 'the capture is black (0.4 % of pixels lit)'})
  })

  test('after a black frame the display must stay lit for the settle time', () => {
    const samples = [sample(0, 2548, 2726, 0), sample(1000, 2548, 2726), sample(2000, 2548, 2726)]
    expect(displayState(samples, 3000)).toEqual({kind: 'settling', reason: 'the display lit up 1000 ms ago'})
  })

  test('no sample yet is settling', () => {
    expect(displayState([], 3000)).toEqual({kind: 'settling', reason: 'no capture yet'})
  })
})

describe('startStep', () => {
  const facts = (overrides: Partial<StartFacts>): StartFacts => ({samples: [], clockOffsetMs: 0, startedAtMs: 0, nowMs: 0, wakesAtMs: [], ...overrides})

  test('a black frame wakes the display, and waits between wakes', () => {
    const black = [sample(0, 2548, 2726, 0)]
    expect(startStep(facts({samples: black}))).toEqual({kind: 'wake'})
    expect(startStep(facts({samples: black, nowMs: 1000, wakesAtMs: [0]}))).toEqual({kind: 'wait', reason: 'the capture is black (0 % of pixels lit)'})
    expect(startStep(facts({samples: black, nowMs: START_POLICY.wakeGapMs, wakesAtMs: [0]}))).toEqual({kind: 'wake'})
  })

  test('stops waking after the wake limit, so Windows never sees enough Shift presses to offer Sticky Keys', () => {
    const wakesAtMs = Array.from({length: START_POLICY.maxWakes}, (_, index) => index * START_POLICY.wakeGapMs)
    expect(startStep(facts({samples: [sample(0, 10, 10, 0)], nowMs: 30_000, wakesAtMs})).kind).toBe('wait')
  })

  test('a display that does not settle by the deadline refuses with the last reason', () => {
    const samples = [sample(59_000, 1280, 960), sample(60_000, 2548, 2726)]
    expect(startStep(facts({samples, nowMs: 60_000}))).toEqual({kind: 'refuse', reason: 'the display did not settle within 60 s: the capture size changed from 1280x960 to 2548x2726'})
  })

  test('a settled display starts with its size, and the clock check comes first', () => {
    const samples = [sample(0, 2548, 2726), sample(3000, 2548, 2726)]
    expect(startStep(facts({samples, nowMs: 3000}))).toEqual({kind: 'start', width: 2548, height: 2726})
    expect(startStep(facts({samples, nowMs: 3000, clockOffsetMs: 1500})).kind).toBe('refuse')
  })
})

const pgm = (width: number, height: number, pixels: readonly number[]) => new Uint8Array([...new TextEncoder().encode(`P5\n${width} ${height}\n255\n`), ...pixels])

describe('pgmStats', () => {
  test('reads the size and the share of pixels brighter than video black', () => {
    expect(pgmStats(pgm(2, 2, [0, 16, 17, 255]))).toEqual({ok: true, stats: {width: 2, height: 2, litFraction: 0.5}})
  })

  test('refuses a frame that is not a full 8-bit PGM', () => {
    expect(pgmStats(new TextEncoder().encode('P6\n1 1\n255\n\0\0\0'))).toEqual({ok: false, reason: 'the frame is not a PGM image'})
    expect(pgmStats(pgm(2, 2, [0, 0, 0]))).toEqual({ok: false, reason: 'the 2x2 frame has 3 of 4 pixel bytes'})
    expect(pgmStats(new TextEncoder().encode('P5\n2 2\n65535\n'))).toEqual({ok: false, reason: 'the frame has 16-bit pixels'})
  })
})

describe('progressFrames', () => {
  test('reads the highest frame count in ffmpeg progress output', () => {
    expect(progressFrames('frame=0\nfps=0.0\nprogress=continue\nframe=12\nprogress=continue\n')).toBe(12)
    expect(progressFrames('fps=0.0\n')).toBe(0)
  })
})

describe('ffmpeg argv', () => {
  test('the recording asks for 15 frames per second, the rate the spike measured', () => {
    expect(RECORD_FPS).toBe(15)
    expect(recordArgv('gdigrab', 'm.mkv').join(' ')).toContain('-framerate 15 -i desktop')
  })

  test('every run is quiet, and the recording writes Matroska to the named file', () => {
    for (const argv of [probeArgv('ddagrab'), recordArgv('gdigrab', 'C:\\v\\segment-1.mkv')]) expect(argv.slice(0, 5)).toEqual(['-nostats', '-hide_banner', '-loglevel', 'warning', '-y'])
    expect(recordArgv('gdigrab', 'C:\\v\\segment-1.mkv').slice(-3)).toEqual(['-f', 'matroska', 'C:\\v\\segment-1.mkv'])
  })
})

describe('segmentName', () => {
  test('numbers segments from 1', () => {
    expect(segmentName(1)).toBe('segment-1.mkv')
  })
})

describe('the request and reply protocol', () => {
  test('a stopped reply names only kept source files, and a stop log is one', () => {
    const reply = {kind: 'stopped', message: '', guestFiles: [], files: [{name: '../x', bytes: 1}]}
    expect(RecorderReply.safeParse(reply).success).toBe(false)
    expect(RecorderReply.safeParse({...reply, files: [{name: 'segment-2.mkv', bytes: 1}, {name: stopLogName(1), bytes: 3}]}).success).toBe(true)
    expect(RecorderReply.safeParse({kind: 'collected', files: [{name: 'stop-0.log', bytes: 3}]}).success).toBe(false)
  })

  test('a request names one known command', () => {
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'note', text: 'Saved'}}).success).toBe(true)
    expect(RecorderRequest.safeParse({command: 'probe', clockStamp: '\\\\Mac\\vm-xfer\\vm\\recorder\\clock\\a.stamp'}).success).toBe(true)
    expect(RecorderRequest.safeParse({command: 'format-disk'}).success).toBe(false)
  })

  test('a mark can carry a timeline event, as the mac logging proxy writes it, and a malformed event is refused', () => {
    const click = {kind: 'click', label: 'Clicked', text: 'Save', at: 10, endAt: 10.3, point: {x: 40, y: 80}}
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'event', event: click}}).success).toBe(true)
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'event', event: {...click, kind: 'drag'}}}).success).toBe(false)
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'event', event: {...click, endAt: 9}}}).success).toBe(false)
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'event', event: {...click, at: Number.NaN}}}).success).toBe(false)
    expect(RecorderRequest.safeParse({command: 'mark', mark: {kind: 'event', event: {...click, text: 'x'.repeat(201)}}}).success).toBe(false)
  })
})

describe('recorderBounds', () => {
  const launchMs = 70_000
  const bounds = recorderBounds(GUEST_TIMEOUTS, launchMs)
  const sources = 2

  test('each guest bound is the sum of the work behind it plus a margin', () => {
    expect(bounds.probeWorkMs).toBe(sources * (GUEST_TIMEOUTS.probeMs + GUEST_TIMEOUTS.killGraceMs))
    expect(bounds.beginMs).toBe(sources * (GUEST_TIMEOUTS.firstFrameMs + GUEST_TIMEOUTS.killGraceMs))
    expect(bounds.endMs).toBe(GUEST_TIMEOUTS.stopMs + GUEST_TIMEOUTS.killGraceMs)
    expect(bounds.ownerReplyMs).toBe(2 * Math.max(bounds.beginMs, bounds.endMs) + BOUND_MARGIN_MS)
    expect(bounds.client.stop).toBe(GUEST_TIMEOUTS.ownerConnectMs + bounds.ownerReplyMs + bounds.endMs + BOUND_MARGIN_MS)
  })

  test('a stop queued behind a restart that tries both sources still gets its reply inside the owner bound', () => {
    expect(bounds.ownerReplyMs).toBeGreaterThan(bounds.beginMs + bounds.endMs)
  })

  test('every host bound covers the guest client bound plus the launch, and never equals it', () => {
    for (const name of ['probe', 'start', 'stop', 'owner', 'discard'] as const) expect(bounds.host[name]).toBe(bounds.client[name] + launchMs + BOUND_MARGIN_MS)
    expect(bounds.host.collect(50_000_000)).toBe(bounds.client.collect(50_000_000) + launchMs + BOUND_MARGIN_MS)
    expect(bounds.client.collect(50_000_000)).toBeGreaterThan(bounds.client.collect(0))
  })

  test('an owner that waits for its start outlasts the start launch and the client connect', () => {
    expect(bounds.ownerIdleMs).toBe(launchMs + GUEST_TIMEOUTS.ownerConnectMs + BOUND_MARGIN_MS)
  })
})

describe('restartDelayMs', () => {
  test('doubles from the first delay and stops at the cap', () => {
    const timeouts = {...GUEST_TIMEOUTS, restartFirstMs: 1000, restartMaxMs: 5000}
    expect([0, 1, 2, 3, 9].map(attempt => restartDelayMs(attempt, timeouts))).toEqual([1000, 2000, 4000, 5000, 5000])
  })
})

describe('restartSummary', () => {
  test('is empty when the capture never stopped without a request', () => {
    expect(restartSummary([], 100)).toBe('')
  })

  test('names the stops, the restarts, and each capture gap, including one that lasted until stop', () => {
    const ends = [
      {movie: 'segment-1.mkv', endedAt: 10, code: 1, restartedAt: 12.44},
      {movie: 'segment-2.mkv', endedAt: 30, code: 1}
    ]
    expect(restartSummary(ends, 91)).toBe('ffmpeg stopped the capture 2 time(s) without a request; the recorder restarted it 1 time(s). Capture gaps: 2.4 s, 61.0 s until stop')
  })
})
