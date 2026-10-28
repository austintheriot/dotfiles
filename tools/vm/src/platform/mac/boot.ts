import {spawn} from 'node:child_process'
import {existsSync, openSync, readFileSync} from 'node:fs'
import {EXIT} from '../../config'
import {VmError} from '../../errors'
import {isGuestLimitRefusal} from '../../host-guests-core'
import {run, sleep, succeeds} from '../../proc'
import {AGENT_PROBE_TIMEOUT_MS, AGENT_WAIT_MS, LAUNCH_POLL_MS, LAUNCH_TIMEOUT_MS} from '../time-bounds'
import {readTartList} from './tart'

export const AGENT_POLL_MS = 2000

export type TartRun = {isAlive(): boolean; kill(): void; logText(): string}
export type StartTartRun = (vm: string, flags: readonly string[]) => TartRun
// sleep blocks the event loop, for waits under the admission lock. wait gives the event loop a turn, for waits after it.
export type Clock = {now(): number; sleep(ms: number): void; wait(ms: number): Promise<void>}

export type LaunchCheck = {running: boolean; runnerAlive: boolean; elapsedMs: number}
export type LaunchVerdict = {kind: 'running'} | {kind: 'wait'} | {kind: 'exited'} | {kind: 'hung'}

export function judgeLaunch(check: LaunchCheck): LaunchVerdict {
  if (check.running) return {kind: 'running'}
  if (!check.runnerAlive) return {kind: 'exited'}
  return check.elapsedMs >= LAUNCH_TIMEOUT_MS ? {kind: 'hung'} : {kind: 'wait'}
}

// tart run exits at once when the host already runs two macOS guests. Admission counts the guests it can see, and a
// guest it cannot see, such as another app on the Virtualization framework, still makes the kernel refuse here.
export function runnerExitError(vm: string, log: string): VmError {
  const lines = log.trim().split('\n')
  const refusal = lines.find(isGuestLimitRefusal)
  if (refusal !== undefined) return new VmError(`${vm} did not start: the host refused a third macOS guest: ${refusal.trim()}`, EXIT.tempFail)
  return new VmError(`${vm} did not start: ${lines.at(-1) || 'tart run exited'}`, EXIT.unavailable)
}

export function watchLaunch(vm: string, run: TartRun, isRunning: () => boolean, clock: Clock): void {
  const started = clock.now()
  for (;;) {
    const verdict = judgeLaunch({running: isRunning(), runnerAlive: run.isAlive(), elapsedMs: clock.now() - started})
    if (verdict.kind === 'running') return
    if (verdict.kind === 'exited') throw runnerExitError(vm, run.logText())
    if (verdict.kind === 'hung') {
      run.kill()
      throw new VmError(`${vm} did not report running within ${LAUNCH_TIMEOUT_MS / 1000} s, so tart run was stopped`, EXIT.unavailable)
    }
    clock.sleep(LAUNCH_POLL_MS)
  }
}

export async function watchAgent(vm: string, answers: () => boolean, run: TartRun | undefined, clock: Clock): Promise<void> {
  const started = clock.now()
  while (clock.now() - started < AGENT_WAIT_MS) {
    if (answers()) return
    if (run !== undefined && !run.isAlive()) throw runnerExitError(vm, run.logText())
    await clock.wait(AGENT_POLL_MS)
  }
  throw new VmError(`guest agent in ${vm} never answered within ${AGENT_WAIT_MS / 1000} s`, EXIT.unavailable)
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const startTartRun: StartTartRun = (vm, flags) => {
  const log = `/tmp/${vm}-run.log`
  const fd = openSync(log, 'w')
  const runner = spawn('tart', ['run', ...flags, vm], {detached: true, stdio: ['ignore', fd, fd]})
  runner.unref()
  const pid = runner.pid
  if (pid === undefined) throw new VmError(`tart run did not start for ${vm}`, EXIT.unavailable)
  return {
    isAlive: () => isAlive(pid),
    kill: () => {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // The runner already exited, which is the state kill asks for.
      }
    },
    logText: () => (existsSync(log) ? readFileSync(log, 'utf8') : '')
  }
}

export const SYSTEM_CLOCK: Clock = {now: () => Date.now(), sleep, wait: ms => Bun.sleep(ms)}

const listedRunning = (vm: string): boolean => readTartList(run(['tart', 'list', '--format', 'json'])).some(entry => entry.name === vm && entry.state === 'running')

// Tart's virtual sound input passes through to the host microphone, and opening it hangs the guest's Core Audio,
// so getUserMedia never resolves. The only guest input is the BlackHole loopback that vm up --mic loopback connects.
export const tartRunFlags = (options: {window: boolean; softnet: boolean}): string[] => [
  ...(options.window ? [] : ['--no-graphics']),
  '--no-audio',
  ...(options.softnet ? ['--net-softnet'] : [])
]

export async function bootVm(vm: string, options: {window: boolean; softnet: boolean}): Promise<void> {
  const tartRun = startTartRun(vm, tartRunFlags(options))
  watchLaunch(vm, tartRun, () => listedRunning(vm), SYSTEM_CLOCK)
  await watchAgent(vm, () => succeeds(['tart', 'exec', vm, 'true'], {timeoutMs: AGENT_PROBE_TIMEOUT_MS}), tartRun, SYSTEM_CLOCK)
}
