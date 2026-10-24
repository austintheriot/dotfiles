// Stands in for ffmpeg in the recorder tests: bun fake-ffmpeg.ts <options JSON> <ffmpeg arguments>.
// A probe writes one gray PGM frame to stdout. A recording appends to the movie file and prints progress until stdin gets q.
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs'
import {z} from 'zod'

const Frame = z.object({width: z.number(), height: z.number(), lit: z.boolean()})
export const FakeFfmpegOptions = z.object({
  frame: Frame.default({width: 64, height: 48, lit: true}),
  failSources: z.array(z.enum(['ddagrab', 'gdigrab'])).default([]),
  silentSources: z.array(z.enum(['ddagrab', 'gdigrab'])).default([]),
  // Recording runs are counted in counterFile, from 1. A run up to exitRuns exits on its own after exitAfterMs.
  counterFile: z.string().optional(),
  exitAfterMs: z.number().optional(),
  exitRuns: z.number().default(Number.MAX_SAFE_INTEGER),
  // A recording run from this number on fails before its first frame, as a lost capture source does.
  failFromRun: z.number().optional(),
  ignoreQuit: z.boolean().default(false),
  // A capture that prints progress but never writes its movie file, as ffmpeg does when the output path cannot be written.
  movieless: z.boolean().default(false)
})
export type FakeFfmpegOptions = z.input<typeof FakeFfmpegOptions>

const FRAME_MS = 50
const CHUNK = new Uint8Array(512).fill(7)

const [optionsText = '{}', ...args] = process.argv.slice(2)
const options = FakeFfmpegOptions.parse(JSON.parse(optionsText))
const source = args.includes('gdigrab') ? 'gdigrab' : 'ddagrab'

function probe(): void {
  const {width, height, lit} = options.frame
  const pixels = new Uint8Array(width * height).fill(lit ? 200 : 0)
  process.stdout.write(new Uint8Array([...new TextEncoder().encode(`P5\n${width} ${height}\n255\n`), ...pixels]))
}

function nextRun(): number {
  if (options.counterFile === undefined) return 1
  const run = (existsSync(options.counterFile) ? Number(readFileSync(options.counterFile, 'utf8')) : 0) + 1
  writeFileSync(options.counterFile, `${run}`)
  return run
}

function record(movie: string): void {
  const run = nextRun()
  if (options.failFromRun !== undefined && run >= options.failFromRun) {
    process.stderr.write(`fake ffmpeg: run ${run} lost the ${source} source\n`)
    process.exit(1)
  }
  const write = (bytes: string | Uint8Array) => options.movieless || appendFileSync(movie, bytes)
  if (!options.movieless) writeFileSync(movie, 'MKV-HEADER')
  const state = {frames: 0}
  const timer = setInterval(() => {
    state.frames += 1
    write(CHUNK)
    process.stdout.write(`frame=${state.frames}\nprogress=continue\n`)
  }, FRAME_MS)
  if (options.exitAfterMs !== undefined && run <= options.exitRuns) {
    setTimeout(() => {
      clearInterval(timer)
      process.stderr.write(`fake ffmpeg: run ${run} lost the desktop duplication\n`)
      process.exit(1)
    }, options.exitAfterMs)
  }
  process.stdin.on('data', (chunk: Buffer) => {
    if (options.ignoreQuit || !chunk.toString().includes('q')) return
    clearInterval(timer)
    write('MKV-TRAILER')
    process.stdout.write('progress=end\n')
    process.exit(0)
  })
}

if (options.failSources.includes(source)) {
  process.stderr.write(`fake ffmpeg: ${source} is not available\n`)
  process.exit(1)
}
if (options.silentSources.includes(source)) setInterval(() => undefined, 1000)
else if (args.includes('image2pipe')) probe()
else record(args.at(-1) ?? '')
