import {afterAll, beforeAll, describe, expect, test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {z} from 'zod'
import {dropRootFor, EXIT, PULL_DIR, videoDir} from '../src/config'
import {HOME} from '../src/host-home'
import {inboxDir} from '../src/host-paths'
import {SIGNAL_EXIT} from '../src/signals'
import {micGrantTable, TCC_DB_PATHS, tccCheckSql, type TccDb} from '../src/image/grants'
import {bringDown, bringUp, CONTRACT_PR, interruptUpAfterClone, leaseFileExists, RESERVED_VM, runVm, runVmThroughHead, skipUnless, skipUnlessAudio, tartHasVm, vmArgs, withVm, type Target} from './harness'

const ListRow = z
  .object({
    name: z.string(),
    platform: z.enum(['mac', 'win']),
    pr: z.number().int().positive(),
    state: z.enum(['stopped', 'running', 'suspended', 'paused', 'transitioning', 'missing']),
    lease: z.enum(['none', 'owned', 'ownerless', 'unknown']),
    slot: z.number().int().positive().optional(),
    audio: z.object({mic: z.enum(['none', 'loopback', 'host']), access: z.enum(['prompt', 'granted'])}).strict().optional(),
    owner: z.object({pid: z.number().int().positive(), alive: z.boolean()}).strict().optional()
  })
  .strict()
const ListOutput = z.object({data: z.array(ListRow)}).strict()
const target: Target = {platform: 'mac'}
const skipReason = skipUnless(target)
const audioSkipReason = skipUnlessAudio(target, skipReason)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const guestHash = (output: Uint8Array) => decode(output).trim().split(/\s+/)[0] ?? ''
const exec = (command: string, stdin?: Uint8Array) => runVm(vmArgs('exec', target, [command]), stdin === undefined ? {} : {stdin})
const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const DROP_ROOT = dropRootFor(HOME)
const pulledPath = (name: string) => join(DROP_ROOT, RESERVED_VM.mac, name)
const CLOCK_SLACK_SECONDS = 0.25
const RENDER_FRAME_SLACK_SECONDS = 0.2

describe.skipIf(skipReason !== undefined)('mac contract: lifecycle', () => {
  test('up then down leaves no VM and no lease', async () => {
    await withVm(target, async () => {
      expect(tartHasVm(RESERVED_VM.mac)).toBe(true)
      expect(leaseFileExists(target)).toBe(true)
    })
    expect(tartHasVm(RESERVED_VM.mac)).toBe(false)
    expect(leaseFileExists(target)).toBe(false)
  })

  test('vm list --json prints the running VM as a mac row of one data object', async () => {
    await withVm(target, async () => {
      const listed = await runVm(['list', '--json'])
      expect(listed.code).toBe(0)
      const parsed = ListOutput.safeParse(JSON.parse(decode(listed.stdout)))
      expect(parsed.success).toBe(true)
      const row = parsed.success ? parsed.data.data.find(entry => entry.name === RESERVED_VM.mac) : undefined
      expect(row).toEqual({name: RESERVED_VM.mac, platform: 'mac', pr: CONTRACT_PR, state: 'running', lease: 'owned', audio: {mic: 'none', access: 'prompt'}, owner: expect.anything()})
    })
  })

  test('SIGINT to vm up after the clone exists exits 130 and leaves no VM and no lease', async () => {
    const outcome = await interruptUpAfterClone(target)
    const detail = `vm up stderr: ${outcome.stderr}`
    expect([outcome.cloneSeen, detail]).toEqual([true, detail])
    expect([outcome.exited, detail]).toEqual([true, detail])
    expect([outcome.exitCode, detail]).toEqual([SIGNAL_EXIT.SIGINT, detail])
    expect([{vmLeft: outcome.vmLeft, leaseLeft: outcome.leaseLeft}, detail]).toEqual([{vmLeft: false, leaseLeft: false}, detail])
  })
})

describe.skipIf(skipReason !== undefined)('mac contract: guest', () => {
  beforeAll(() => bringUp(target))
  afterAll(() => bringDown(target))

  test('exec returns the guest exit code', async () => {
    for (const code of [0, 3, 255]) expect((await exec(`exit ${code}`)).code).toBe(code)
  })

  test('exec stdout carries binary bytes unchanged', async () => {
    const received = await exec('head -c 65536 /dev/urandom | tee /tmp/contract-bin')
    expect(received.code).toBe(0)
    expect(received.stdout.length).toBe(65536)
    const hashed = await exec('shasum -a 256 < /tmp/contract-bin')
    expect(guestHash(hashed.stdout)).toBe(sha256(received.stdout))
  })

  test('exec stdin carries binary bytes unchanged', async () => {
    const sent = crypto.getRandomValues(new Uint8Array(1024 * 1024))
    const hashed = await exec('shasum -a 256', sent)
    expect(hashed.code).toBe(0)
    expect(guestHash(hashed.stdout)).toBe(sha256(sent))
  })

  test('exec with no stdin, or an empty one, reads end of file at once', async () => {
    for (const stdin of [undefined, new Uint8Array(0)]) {
      const result = await exec('cat', stdin)
      expect(result.code).toBe(0)
      expect(result.stdout.length).toBe(0)
    }
  })

  test('exec delivers quoted text byte for byte', async () => {
    const corpus = [
      `it's "quoted" and 'single'`,
      'literal $HOME and `backticks` and \\backslash',
      'literal %VAR% and !history and *glob*',
      'café é 日本語 مرحبا',
      'rocket \u{1F680} and family \u{1F468}‍\u{1F469}‍\u{1F467}',
      'line one\nline two\n\nline four',
      'The quick brown fox, "jumps" over the lazy dog\'s $PATH. '.repeat(55)
    ]
    expect(corpus.at(-1)?.length).toBeGreaterThan(3000)
    for (const text of corpus) {
      const result = await exec(`printf %s ${shellQuote(text)}`)
      expect(result.code).toBe(0)
      expect(decode(result.stdout)).toBe(text)
    }
  })

  test('a closed host pipe ends exec with 141 and stops the guest command', async () => {
    const result = await runVmThroughHead(vmArgs('exec', target, ['yes']))
    expect(result.code).toBe(141)
    let running = true
    for (let attempt = 0; attempt < 10 && running; attempt++) {
      const probe = await exec('pgrep -x yes')
      expect([0, 1]).toContain(probe.code)
      running = probe.code === 0
      if (running) await sleep(1000)
    }
    expect(running).toBe(false)
  })

  test('pull copies a guest file byte for byte', async () => {
    const written = await exec('head -c 4096 /dev/urandom > /tmp/contract-pull.bin && shasum -a 256 < /tmp/contract-pull.bin')
    expect(written.code).toBe(0)
    const pulledFile = pulledPath('contract-pull.bin')
    try {
      const pulled = await runVm(vmArgs('pull', target, ['/tmp/contract-pull.bin']))
      expect(pulled.code).toBe(0)
      expect(decode(pulled.stdout)).toBe(`${pulledFile}\n`)
      expect(sha256(readFileSync(pulledFile))).toBe(guestHash(written.stdout))
    } finally {
      rmSync(pulledFile, {force: true})
    }
  })

  test('push from the inbox then pull back returns the same bytes', async () => {
    const inbox = inboxDir(RESERVED_VM.mac)
    mkdirSync(inbox, {recursive: true})
    const sent = crypto.getRandomValues(new Uint8Array(256 * 1024))
    writeFileSync(join(inbox, 'contract-push.bin'), sent)
    const pulledFile = pulledPath('contract-push.bin')
    try {
      const pushed = await runVm(vmArgs('push', target, ['contract-push.bin']))
      expect(pushed.code).toBe(0)
      const lines = decode(pushed.stdout).split('\n')
      expect(lines.length).toBe(2)
      expect(lines[1]).toBe('')
      const guestPath = lines[0] ?? ''
      expect(guestPath).toEndWith('/xfer/contract-push.bin')
      const hashed = await exec(`shasum -a 256 < ${shellQuote(guestPath)}`)
      expect(guestHash(hashed.stdout)).toBe(sha256(sent))
      const pulled = await runVm(vmArgs('pull', target, [guestPath]))
      expect(pulled.code).toBe(0)
      expect(decode(pulled.stdout)).toBe(`${pulledFile}\n`)
      expect(sha256(readFileSync(pulledFile))).toBe(sha256(sent))
    } finally {
      rmSync(join(inbox, 'contract-push.bin'), {force: true})
      rmSync(pulledFile, {force: true})
    }
  })

  test('pull --to exits 64 and names the drop path', async () => {
    const pulled = await runVm(vmArgs('pull', target, ['/etc/hosts', '--to', PULL_DIR]))
    expect(pulled.code).toBe(EXIT.usage)
    expect(pulled.stderr).toContain(`It writes the file to ${join(DROP_ROOT, RESERVED_VM.mac, 'hosts')}`)
  })

  test('a 3 second recording step becomes an MP4 with one video stream', async () => {
    const step = 'contract-step'
    const output = join(PULL_DIR, `${RESERVED_VM.mac}-step-${step}.mp4`)
    try {
      const beforeStart = Date.now()
      const started = await runVm(vmArgs('record start', target, [step, 'contract caption']))
      expect(started.code).toBe(0)
      const afterStart = Date.now()
      await sleep(3000)
      const beforeStop = Date.now()
      const stopped = await runVm(vmArgs('record stop', target, []))
      const afterStop = Date.now()
      expect(stopped.code).toBe(0)
      const kept = join(videoDir(RESERVED_VM.mac, DROP_ROOT), `step-${step}`)
      expect(new TextDecoder().decode(stopped.stdout)).toBe(`${kept}\n`)
      const recorded = JSON.parse(readFileSync(join(kept, 'recording.json'), 'utf8')) as {startedAt: number; stoppedAt: number}
      const recordedSpan = recorded.stoppedAt - recorded.startedAt
      const rendered = await runVm(vmArgs('render', target, [step]))
      expect(rendered.code).toBe(0)
      expect(new TextDecoder().decode(rendered.stdout)).toBe(`${output}\n`)
      const probe = Bun.spawnSync(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', output])
      expect(probe.exitCode).toBe(0)
      const facts = JSON.parse(probe.stdout.toString()) as {streams: {codec_type: string}[]; format: {duration: string}}
      expect(facts.streams.filter(stream => stream.codec_type === 'video').length).toBe(1)
      const duration = Number(facts.format.duration)
      // The guest logs its first frame inside record start and its stop inside record stop, so the logged span falls
      // between these host spans. The slack covers the guest and host clocks only.
      expect(recordedSpan).toBeGreaterThanOrEqual((beforeStop - afterStart) / 1000 - CLOCK_SLACK_SECONDS)
      expect(recordedSpan).toBeLessThanOrEqual((afterStop - beforeStart) / 1000 + CLOCK_SLACK_SECONDS)
      // The screen stays still while the case sleeps, so only the held last frame makes the video span the step.
      expect(Math.abs(duration - recordedSpan)).toBeLessThan(RENDER_FRAME_SLACK_SECONDS)
    } finally {
      rmSync(output, {force: true})
      rmSync(videoDir(RESERVED_VM.mac, DROP_ROOT), {recursive: true, force: true})
    }
  })
})

const guestAgent = async (): Promise<string> => {
  const resolved = await exec('realpath "$(command -v tart-guest-agent)"')
  expect(resolved.code).toBe(0)
  return decode(resolved.stdout).trim()
}

const grantedMicRows = async (agent: string, db: TccDb): Promise<string> => {
  const counted = await exec(`sudo sqlite3 "${TCC_DB_PATHS[db]}"`, new TextEncoder().encode(tccCheckSql(micGrantTable(agent))[db]))
  expect(counted.code).toBe(0)
  return decode(counted.stdout).trim()
}

const listsBlackHole = async (): Promise<boolean> => {
  const listed = await exec('system_profiler SPAudioDataType')
  expect(listed.code).toBe(0)
  return decode(listed.stdout).includes('BlackHole 2ch')
}

describe.skipIf(audioSkipReason !== undefined)('mac contract: audio', () => {
  test('a VM has no microphone input and no microphone permission by default', async () => {
    await withVm(target, async () => {
      expect(await listsBlackHole()).toBe(false)
      const agent = await guestAgent()
      expect([await grantedMicRows(agent, 'system'), await grantedMicRows(agent, 'user')]).toEqual(['0', '0'])
    })
  })

  test('--mic loopback --mic-access granted connects BlackHole and grants every microphone row', async () => {
    await withVm(
      target,
      async () => {
        expect(await listsBlackHole()).toBe(true)
        const agent = await guestAgent()
        const expected = (db: TccDb) => String(micGrantTable(agent).filter(grant => grant.db === db).length)
        expect([await grantedMicRows(agent, 'system'), await grantedMicRows(agent, 'user')]).toEqual([expected('system'), expected('user')])
      },
      ['--mic', 'loopback', '--mic-access', 'granted']
    )
  })
})
