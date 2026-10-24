import {afterEach, beforeEach, describe, expect, test} from 'bun:test'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {EXIT, GUEST_CODE_OUT_OF_RANGE} from '../../config'
import {VmError} from '../../errors'
import {vmErrorFrom} from '../../test-support/vm-error'
import {HEARTBEAT_MS, newRunId, runFiles, type CommandBody} from './exec-core'
import {EXEC_STDOUT_CLOSED, LAUNCHER_PATH, ReaderClosedError, runToExit, winExec} from './exec'
import {FAKE_EFFECTS_FILE, fakePrlctl, fakeTime, fakeVm, launcherModel, memoryGuest, type ExecFlake, type FakeCommand, type FakeCommandCall} from './fake-prlctl'
import {fileShareFiles} from './share'

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const text = (body: string): CommandBody => ({kind: 'text', text: body})

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'vm-exec-'))
})

afterEach(() => {
  rmSync(root, {recursive: true, force: true})
})

const countingBytes = () => {
  let call = 0
  return (count: number): Uint8Array => {
    call += 1
    return Uint8Array.from({length: count}, (_, index) => (call * 31 + index) & 0xff)
  }
}

type WorldOptions = {
  commands?: (call: FakeCommandCall) => FakeCommand
  execFlake?: (call: number) => ExecFlake | undefined
  startDelayMs?: number
  worktree?: boolean
  randomBytes?: (count: number) => Uint8Array
  // The guest receives this prlctl exec call deliverAfterMs late, and the host sees it return returnAfterMs after that.
  lateCall?: {call: number; deliverAfterMs: number; returnAfterMs: number}
}

function world(options: WorldOptions = {}) {
  const xferRoot = mkdtempSync(join(root, 'xfer-'))
  const share = {hostDir: join(xferRoot, 'pr-qa-1-win'), guestUnc: '\\\\Mac\\vm-xfer\\pr-qa-1-win'}
  mkdirSync(share.hostDir, {recursive: true})
  // Host writes stamp the real clock, so the fake clock starts at the real time.
  const start = Date.now()
  const time = fakeTime(start)
  const commands = options.commands ?? (() => ({code: 0}))
  const model = launcherModel({time, shares: [share], commands, ...(options.startDelayMs === undefined ? {} : {startDelayMs: options.startDelayMs}), ...(options.worktree === undefined ? {} : {worktree: options.worktree})})
  const vm = fakeVm({name: 'pr-qa-1-win', state: 'running'})
  const prlctl = fakePrlctl([vm], {guest: memoryGuest({programs: {[LAUNCHER_PATH]: model.program}}), ...(options.execFlake === undefined ? {} : {execFlake: options.execFlake})})
  const execCalls = {count: 0}
  const late = options.lateCall
  const lateExec: typeof prlctl.exec = (uuid, user, argv, stdin) => {
    execCalls.count += 1
    if (late === undefined || execCalls.count !== late.call) return prlctl.exec(uuid, user, argv, stdin)
    return new Promise(resolve =>
      time.at(time.clock() + late.deliverAfterMs, () => {
        const result = prlctl.exec(uuid, user, argv, stdin)
        time.at(time.clock() + late.returnAfterMs, () => resolve(result))
      })
    )
  }
  const deps = {prlctl: {...prlctl, exec: lateExec}, files: fileShareFiles(xferRoot), clock: time.clock, randomBytes: options.randomBytes ?? countingBytes(), sleep: time.sleep, sleepSync: time.sleepSync}

  const exec = async (body: string, extra: {stdin?: Uint8Array; token?: 'standard' | 'elevated'; cwd?: 'checkout' | 'home'; signal?: AbortSignal; onStdout?: (bytes: Uint8Array) => void} = {}) => {
    const stdout: number[] = []
    const stderr: number[] = []
    const code = await winExec(deps, vm.uuid, {
      share,
      body: text(body),
      cwd: extra.cwd ?? 'checkout',
      token: extra.token ?? 'standard',
      stdin: extra.stdin,
      stdout: bytes => {
        stdout.push(...bytes)
        extra.onStdout?.(bytes)
      },
      stderr: bytes => void stderr.push(...bytes),
      signal: extra.signal ?? new AbortController().signal
    })
    return {code, stdout: decode(Uint8Array.from(stdout)), stderr: decode(Uint8Array.from(stderr))}
  }

  const runSync = (body: string, timeoutMs = 600_000, cwd: 'checkout' | 'home' = 'checkout') => runToExit(deps, vm.uuid, {share, body: text(body), cwd, token: 'standard', stdin: undefined, timeoutMs})

  const effects = (): string[] => {
    const path = join(share.hostDir, FAKE_EFFECTS_FILE)
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line !== '') : []
  }

  const runDirs = (): string[] => {
    const runs = join(share.hostDir, 'runs')
    return existsSync(runs) ? deps.files.list(runs) : []
  }

  return {share, start, time, model, deps, vm, prlctl, exec, runSync, effects, runDirs}
}

const seedRun = (hostDir: string, name: string, files: Record<string, string>, modifiedAt: number) => {
  const dir = join(hostDir, 'runs', name)
  mkdirSync(dir, {recursive: true})
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content)
    utimesSync(join(dir, file), modifiedAt / 1000, modifiedAt / 1000)
  }
}

describe('winExec and the guest worktree', () => {
  test('winExec with cwd home runs on a guest with no worktree', async () => {
    const env = world({worktree: false, commands: () => ({code: 0, stdout: 'ran'})})
    const result = await env.exec('Get-Date', {cwd: 'home'})
    expect(result).toEqual({code: 0, stdout: 'ran', stderr: ''})
    expect(env.effects()).toEqual(['Get-Date'])
  })

  test('winExec with cwd checkout on a guest with no worktree exits 66 and runs nothing', async () => {
    const env = world({worktree: false, commands: () => ({code: 0, stdout: 'ran'})})
    const result = await env.exec('Get-Date')
    expect(result.code).toBe(EXIT.noInput)
    expect(env.effects()).toEqual([])
  })
})

describe('winExec', () => {
  test('exit codes 0, 3, and 124 pass through, and 255 exits 125 with the note on stderr', async () => {
    const env = world({commands: ({body}) => ({code: Number(body.replace('exit ', '')), stdout: `ran ${body}\n`})})
    for (const code of [0, 3, 124]) {
      const result = await env.exec(`exit ${code}`)
      expect(result).toEqual({code, stdout: `ran exit ${code}\n`, stderr: ''})
    }
    const outOfRange = await env.exec('exit 255')
    expect(outOfRange.code).toBe(GUEST_CODE_OUT_OF_RANGE)
    expect(outOfRange.stderr).toBe('vm: guest exit code 255 (0xFF)\n')
    expect(env.runDirs()).toEqual([])
  })

  test('the full exit code reaches the host for exit 256 through the postlude and an explicit exit 1603 in user text', async () => {
    const env = world({
      commands: ({body}) => (body === 'exit 1603' ? {code: 1603, ending: 'explicit-exit'} : {code: 256, ending: 'postlude'})
    })
    expect(await env.exec('exit 256')).toEqual({code: GUEST_CODE_OUT_OF_RANGE, stdout: '', stderr: 'vm: guest exit code 256 (0x100)\n'})
    expect(await env.exec('exit 1603')).toEqual({code: GUEST_CODE_OUT_OF_RANGE, stdout: '', stderr: 'vm: guest exit code 1603 (0x643)\n'})
  })

  test('a host flake after the guest wrote started still returns the guest code and runs the command once', async () => {
    const env = world({commands: () => ({code: 3, stdout: 'once\n', durationMs: 4000}), execFlake: call => (call === 1 ? 'after-guest' : undefined)})
    const result = await env.exec('Set-Content side-effect.txt x')
    expect(result).toEqual({code: 3, stdout: 'once\n', stderr: ''})
    expect(env.effects()).toEqual(['Set-Content side-effect.txt x'])
  })

  test('a host flake whose started becomes visible late does not retry and runs the command once', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'late\n'}), execFlake: call => (call === 1 ? 'after-guest' : undefined), startDelayMs: 3000})
    const result = await env.exec('Write-Output late')
    expect(result.code).toBe(0)
    expect(result.stdout).toBe('late\n')
    expect(env.effects()).toEqual(['Write-Output late'])
    expect(env.model.launcherStarts()).toBe(1)
  })

  test('a host flake before started retries once after the start deadline, and a second one exits 69', async () => {
    const retried = world({commands: () => ({code: 0, stdout: 'retried\n'}), execFlake: call => (call === 1 ? 'before-guest' : undefined)})
    expect(await retried.exec('Write-Output retried')).toEqual({code: 0, stdout: 'retried\n', stderr: ''})
    expect(retried.effects()).toEqual(['Write-Output retried'])

    const lost = world({execFlake: call => (call <= 2 ? 'before-guest' : undefined)})
    const error = await lost.exec('Write-Output never').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(VmError)
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.unavailable)
    expect(lost.effects()).toEqual([])
    expect(lost.runDirs()).toEqual([])
  })

  test('a second launcher for a run id with status runs nothing', async () => {
    const fixed = () => (count: number) => new Uint8Array(count).fill(7)
    const env = world({randomBytes: fixed()})
    const runId = newRunId(fixed())
    seedRun(env.share.hostDir, runId, {status: 'started 0\n'}, env.start)
    const error = await env.exec('Write-Output twice').catch((caught: unknown) => caught)
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.unavailable)
    expect(env.effects()).toEqual([])
    expect(env.model.liveRuns()).toEqual([])
  })

  test('output written after the exit file still reaches stdout', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'early\n', lateStdout: 'after the exit file\n'})})
    expect(await env.exec('Write-Output both')).toEqual({code: 0, stdout: 'early\nafter the exit file\n', stderr: ''})
  })

  test('stdin bytes reach the guest file byte-exact, and no stdin gives NUL', async () => {
    const seen: (Uint8Array | undefined)[] = []
    const env = world({commands: ({stdin}) => (seen.push(stdin), {code: 0})})
    const bytes = Uint8Array.from([0, 255, 13, 10, 0xe2, 0x82, 0xac, 0x1b, 0x7f])
    await env.exec('$input', {stdin: bytes})
    await env.exec('$input')
    expect(seen).toEqual([bytes, undefined])
  })

  test('CRLF in stdin reaches the run stdin file unchanged, and CRLF in stdout and stderr reaches the host unchanged', async () => {
    const seen: (Uint8Array | undefined)[] = []
    const env = world({commands: ({stdin}) => (seen.push(stdin), {code: 0, stdout: 'out\r\nline\r\n', stderr: 'err\r\n'})})
    const input = encode('one\r\ntwo\r\n')
    const result = await env.exec('$input', {stdin: input})
    expect(Array.from(seen[0] ?? [])).toEqual(Array.from(input))
    expect(result).toEqual({code: 0, stdout: 'out\r\nline\r\n', stderr: 'err\r\n'})
  })

  test('abort during a long command stops the job and leaves no live run in the fake', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'working\n', durationMs: 600_000})})
    const controller = new AbortController()
    const reason = new Error('SIGINT')
    const error = await env.exec('Start-Sleep 600', {signal: controller.signal, onStdout: () => controller.abort(reason)}).catch((caught: unknown) => caught)
    expect(error).toBe(reason)
    expect(env.model.liveRuns()).toEqual([])
    expect(env.runDirs()).toEqual([])

    const closed = new AbortController()
    const result = await env.exec('Start-Sleep 600', {signal: closed.signal, onStdout: () => closed.abort(new ReaderClosedError())})
    expect(result.code).toBe(EXEC_STDOUT_CLOSED)
    expect(env.model.liveRuns()).toEqual([])
  })

  test('a launcher delivered after abort runs nothing', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'ran\n'}), lateCall: {call: 1, deliverAfterMs: 20_000, returnAfterMs: 1000}})
    const controller = new AbortController()
    const reason = new Error('SIGINT')
    env.time.at(env.start + 1000, () => controller.abort(reason))
    const done = {settled: false}
    const pending = env.exec('New-Item marker', {signal: controller.signal}).then(
      () => undefined,
      (caught: unknown) => caught
    ).finally(() => {
      done.settled = true
    })
    while (!done.settled) await env.time.sleep(500)
    expect(await pending).toBe(reason)
    await env.time.sleep(5 * HEARTBEAT_MS)
    expect(env.effects()).toEqual([])
    expect(env.model.liveRuns()).toEqual([])
    expect(env.runDirs()).toEqual([])
  })

  test('an elevated exec runs through the scheduled task, and stop deletes the task', async () => {
    const seen: boolean[] = []
    const env = world({commands: ({elevated}) => (seen.push(elevated), {code: 0, durationMs: 600_000, stdout: 'admin\n'})})
    const controller = new AbortController()
    const reason = new Error('SIGTERM')
    const error = await env.exec('whoami /groups', {token: 'elevated', signal: controller.signal, onStdout: () => controller.abort(reason)}).catch((caught: unknown) => caught)
    expect(error).toBe(reason)
    expect(seen).toEqual([true])
    expect(env.model.tasks()).toEqual([])
    expect(env.model.liveRuns()).toEqual([])
  })

  test('two concurrent execs get their own output', async () => {
    const env = world({commands: ({body}) => ({code: body === 'first' ? 1 : 2, stdout: `${body} out\n`.repeat(50), stderr: `${body} err\n`, durationMs: body === 'first' ? 6000 : 3000})})
    const [first, second] = await Promise.all([env.exec('first'), env.exec('second')])
    expect(first).toEqual({code: 1, stdout: 'first out\n'.repeat(50), stderr: 'first err\n'})
    expect(second).toEqual({code: 2, stdout: 'second out\n'.repeat(50), stderr: 'second err\n'})
  })

  test('the sweep from a second exec leaves a live run with a fresh heartbeat', async () => {
    const env = world({commands: ({body}) => (body === 'long' ? {code: 4, stdout: 'long done\n', durationMs: 120_000} : {code: 0, durationMs: 6000})})
    const hourAgo = env.start - 3_600_000
    const stale = [newRunId(() => new Uint8Array(16).fill(1)), newRunId(() => new Uint8Array(16).fill(2)), newRunId(() => new Uint8Array(16).fill(3))]
    const [exited, silent, unstarted] = stale
    if (exited === undefined || silent === undefined || unstarted === undefined) throw new Error('three stale run ids')
    seedRun(env.share.hostDir, exited, {'cmd.ps1': '', status: 'started 9\n', exit: '{"code":0,"stdoutBytes":0,"stderrBytes":0}\n'}, hourAgo)
    seedRun(env.share.hostDir, silent, {'cmd.ps1': '', status: 'started 9\n'}, hourAgo)
    seedRun(env.share.hostDir, unstarted, {'cmd.ps1': ''}, hourAgo)

    const long = env.exec('long')
    await env.time.sleep(60_000)
    const second = await env.exec('short')
    const first = await long

    expect(second.code).toBe(0)
    expect(first).toEqual({code: 4, stdout: 'long done\n', stderr: ''})
    expect(env.effects()).toEqual(['long', 'short'])
    for (const id of stale) expect(existsSync(runFiles(env.share.hostDir, id).dir)).toBe(false)
  })
})

describe('winExec when the VM or the host stops', () => {
  test('a sweep right after a host wake keeps a live run whose heartbeat resumes', async () => {
    const env = world({commands: ({body}) => (body === 'long' ? {code: 4, stdout: 'long done\n', durationMs: 60_000} : {code: 0, durationMs: 6000})})
    const long = env.exec('long')
    await env.time.sleep(5000)
    env.time.jump(3 * 3_600_000)
    const second = await env.exec('short')
    const first = await long
    expect(second.code).toBe(0)
    expect(first).toEqual({code: 4, stdout: 'long done\n', stderr: ''})
    expect(env.effects()).toEqual(['long', 'short'])
  })

  test('a sweep deletes a running-state run whose status time stays the same across two looks', async () => {
    const env = world({commands: ({body}) => ({code: 0, durationMs: body === 'quick' ? 500 : 12_000})})
    const silent = newRunId(() => new Uint8Array(16).fill(5))
    seedRun(env.share.hostDir, silent, {'cmd.ps1': '', status: 'started 9\n'}, env.start - 3_600_000)
    await env.exec('quick')
    expect(existsSync(runFiles(env.share.hostDir, silent).dir)).toBe(true)
    await env.exec('slow')
    expect(existsSync(runFiles(env.share.hostDir, silent).dir)).toBe(false)
  })

  const errorOf = async (pending: Promise<unknown>) => pending.then(() => undefined, (caught: unknown) => caught)

  test('a suspend during a long command keeps the run folder and exits unavailable', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'started\n', durationMs: 600_000})})
    const pending = errorOf(env.exec('Start-Sleep 600'))
    await env.time.sleep(5000)
    env.prlctl.suspend(env.vm.uuid)
    env.time.suspendGuest()
    const error = await pending
    expect(error).toBeInstanceOf(VmError)
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.unavailable)
    expect(error instanceof VmError ? error.message : '').toContain('pr-qa-1-win is suspended')
    expect(env.runDirs().length).toBe(1)
    expect(env.model.liveRuns().length).toBe(1)
  })

  test('a host sleep longer than the heartbeat bound does not stop a live run', async () => {
    const env = world({commands: () => ({code: 5, stdout: 'survived\n', durationMs: 30_000})})
    const pending = env.exec('Start-Sleep 30')
    await env.time.sleep(5000)
    env.time.jump(3 * 3_600_000)
    expect(await pending).toEqual({code: 5, stdout: 'survived\n', stderr: ''})
    expect(env.effects()).toEqual(['Start-Sleep 30'])
  })

  test('a sweep while the VM is suspended deletes nothing', async () => {
    const env = world()
    const stale = newRunId(() => new Uint8Array(16).fill(4))
    seedRun(env.share.hostDir, stale, {'cmd.ps1': '', status: 'started 9\n'}, env.start - 3_600_000)
    env.prlctl.suspend(env.vm.uuid)
    const error = await errorOf(env.exec('Write-Output never'))
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.unavailable)
    expect(error instanceof VmError ? error.message : '').toContain('is suspended')
    expect(existsSync(runFiles(env.share.hostDir, stale).dir)).toBe(true)
    expect(env.runDirs().length).toBe(2)
  })

  test('a running VM whose launcher died still exits 69', async () => {
    const env = world({commands: () => ({code: 0, stdout: 'x\n', durationMs: 600_000})})
    const pending = errorOf(env.exec('Start-Sleep 600'))
    await env.time.sleep(5000)
    env.model.killLaunchers()
    const error = await pending
    expect(error instanceof VmError ? error.exitCode : undefined).toBe(EXIT.unavailable)
    expect(error instanceof VmError ? error.message : '').toContain('was lost')
    expect(env.runDirs()).toEqual([])
  })
})

describe('the launcher model', () => {
  test('a launcher whose run folder is removed exits at its next heartbeat', () => {
    const env = world({commands: () => ({code: 0, durationMs: 600_000})})
    const runId = newRunId(() => new Uint8Array(16).fill(6))
    const run = runFiles(env.share.hostDir, runId)
    seedRun(env.share.hostDir, runId, {'cmd.ps1': ''}, env.start)
    env.prlctl.execSync(env.vm.uuid, 'desktop', [LAUNCHER_PATH, env.share.guestUnc, runId, 'standard'])
    env.time.sleepSync(HEARTBEAT_MS)
    expect(env.model.liveRuns()).toEqual([runId])
    rmSync(run.dir, {recursive: true})
    env.time.sleepSync(HEARTBEAT_MS)
    expect(env.model.liveRuns()).toEqual([])
    expect(existsSync(run.dir)).toBe(false)
  })
})

describe('runToExit', () => {
  test('runToExit keeps the run of a suspended VM and exits unavailable', () => {
    const env = world({commands: () => ({code: 0, durationMs: 600_000})})
    env.time.at(env.start + 5000, () => {
      env.prlctl.suspend(env.vm.uuid)
      env.time.suspendGuest()
    })
    const error = vmErrorFrom(() => env.runSync('Start-Sleep 600'))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(error.message).toContain('is suspended')
    expect(env.runDirs().length).toBe(1)
  })

  test('runToExit returns the guest code and output with no await', () => {
    const env = world({commands: () => ({code: 1603, stdout: 'installed\r\n', stderr: 'warning\n', ending: 'explicit-exit', durationMs: 2500})})
    const result = env.runSync('msiexec /i x.msi')
    expect(result instanceof Promise).toBe(false)
    expect({code: result.code, stdout: decode(result.stdout), stderr: decode(result.stderr)}).toEqual({code: 1603, stdout: 'installed\r\n', stderr: 'warning\n'})
    expect(env.runDirs()).toEqual([])
  })

  test('runToExit after a host flake that follows started runs the command once', () => {
    const env = world({commands: () => ({code: 0, stdout: 'ok'}), execFlake: call => (call === 1 ? 'after-guest' : undefined)})
    const result = env.runSync('New-Item marker')
    expect(result.code).toBe(0)
    expect(decode(result.stdout)).toBe('ok')
    expect(env.effects()).toEqual(['New-Item marker'])
  })

  test('runToExit past its timeout stops the run and exits unavailable', () => {
    const env = world({commands: () => ({code: 0, durationMs: 600_000})})
    const error = vmErrorFrom(() => env.runSync('Start-Sleep 600', 10_000))
    expect(error.exitCode).toBe(EXIT.unavailable)
    expect(env.model.liveRuns()).toEqual([])
    expect(env.runDirs()).toEqual([])
  })

  test('runToExit with cwd home runs on a guest with no worktree, and cwd checkout there fails with exit 66', () => {
    const env = world({worktree: false, commands: () => ({code: 0, stdout: 'ran'})})

    const home = env.runSync('Write-Output ran', 600_000, 'home')
    const checkout = env.runSync('Write-Output ran', 600_000, 'checkout')

    expect({code: home.code, stdout: decode(home.stdout)}).toEqual({code: 0, stdout: 'ran'})
    expect(checkout.code).toBe(EXIT.noInput)
    expect(decode(checkout.stderr)).toContain('vm: the guest worktree is missing')
  })

  test('runToExit reads output that becomes visible after the exit file', () => {
    const env = world({commands: () => ({code: 0, stdout: encode('a'), lateStdout: 'b'})})
    expect(decode(env.runSync('Write-Output ab').stdout)).toBe('ab')
  })
})
