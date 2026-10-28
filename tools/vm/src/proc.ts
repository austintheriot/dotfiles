import {closeSync, fstatSync, openSync} from 'node:fs'
import type {Writable} from 'node:stream'
import {EXIT} from './config'
import {VmError} from './errors'

type Io = 'inherit' | 'pipe' | 'ignore'
export type RunOptions = {stdin?: string | Uint8Array | 'inherit' | {fd: number}; stdout?: Io | {file: string} | {fd: number}; stderr?: Io; env?: Record<string, string>; timeoutMs?: number}
// signal names the signal that ended the command, when one did and the time bound did not.
// stdoutBytes carries the exact stdout bytes when stdout was piped, for output that is not UTF-8 text.
export type RunResult = {code: number; stdout: string; stderr: string; timedOut?: boolean; signal?: string; stdoutBytes?: Uint8Array}
export type Runner = (command: string[], options?: RunOptions) => RunResult

export type StdinKind = 'fifo' | 'file' | 'socket' | 'character-device' | 'other' | 'closed'
type StdinStats = {isFIFO: () => boolean; isFile: () => boolean; isSocket: () => boolean; isCharacterDevice: () => boolean}

export function stdinKind(stats: StdinStats | undefined): StdinKind {
  if (stats === undefined) return 'closed'
  if (stats.isFIFO()) return 'fifo'
  if (stats.isFile()) return 'file'
  if (stats.isSocket()) return 'socket'
  if (stats.isCharacterDevice()) return 'character-device'
  return 'other'
}

export type StdinRequest = 'auto' | 'read'

// A terminal and /dev/null are both character devices. Claude Code's foreground Bash tool gives a command /dev/null, but its
// background commands get a socket that never sends data or end of file (measured 2026-10-28), so a socket is read only on request.
export const stdinCarriesData = (kind: StdinKind, request: StdinRequest = 'auto') =>
  request === 'read' ? kind !== 'closed' : kind === 'fifo' || kind === 'file'

function statStdin(): StdinStats | undefined {
  try {
    return fstatSync(0)
  } catch {
    return undefined
  }
}

export const hostStdinCarriesData = (request: StdinRequest = 'auto') => stdinCarriesData(stdinKind(statStdin()), request)

export type ExecResult = {code: number; stdoutClosed: boolean}

export const shouldDiagnoseNetwork = (result: ExecResult) => result.code !== 0 && !result.stdoutClosed

export type Sinks = {stdout: Writable; stderr: Writable}

const STDERR_TAIL_BYTES = 64 * 1024

class SinkClosed extends Error {}

function writeChunk(sink: Writable, chunk: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = () => reject(new SinkClosed())
    sink.once('error', onError)
    const flushed = sink.write(chunk, error => {
      if (error) onError()
    })
    if (flushed) {
      sink.off('error', onError)
      resolve()
      return
    }
    sink.once('drain', () => {
      sink.off('error', onError)
      resolve()
    })
  })
}

function flush(sink: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    sink.once('error', () => reject(new SinkClosed()))
    sink.write('', error => (error ? reject(new SinkClosed()) : resolve()))
  })
}

async function forward(stream: ReadableStream<Uint8Array>, sink: Writable, onChunk: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    await writeChunk(sink, chunk)
    onChunk(decoder.decode(chunk, {stream: true}))
  }
  await flush(sink)
}

export const processSinks = (): Sinks => ({stdout: process.stdout, stderr: process.stderr})

export async function runStreaming(
  command: string[],
  stdinPiped: boolean,
  sinks: Sinks = processSinks()
): Promise<{code: number; stderr: string; wroteStdout: boolean; stdoutClosed: boolean}> {
  const child = Bun.spawn(command, {stdin: stdinPiped ? 'inherit' : 'ignore', stdout: 'pipe', stderr: 'pipe'})
  let stderr = ''
  let wroteStdout = false
  let stdoutClosed = false
  const swallow = () => {}
  for (const sink of [sinks.stdout, sinks.stderr]) sink.on('error', swallow)
  const forwarding = Promise.all([
    forward(child.stdout, sinks.stdout, () => (wroteStdout = true)).catch(error => {
      if (!(error instanceof SinkClosed)) throw error
      stdoutClosed = true
      child.kill()
    }),
    forward(child.stderr, sinks.stderr, text => (stderr = (stderr + text).slice(-STDERR_TAIL_BYTES))).catch(error => {
      if (!(error instanceof SinkClosed)) throw error
    })
  ])
  await forwarding
  for (const sink of [sinks.stdout, sinks.stderr]) sink.off('error', swallow)
  return {code: await child.exited, stderr, wroteStdout, stdoutClosed}
}

function stdinOf(stdin: RunOptions['stdin']) {
  if (stdin === undefined) return 'ignore'
  if (stdin === 'inherit') return 'inherit'
  if (stdin instanceof Uint8Array) return stdin
  if (typeof stdin === 'object') return stdin.fd
  return Buffer.from(stdin)
}

// A {file} stdout is opened and closed here. A {fd} stdout belongs to the caller, which opened it and closes it.
export function run(command: string[], options: RunOptions = {}): RunResult {
  const fd = typeof options.stdout === 'object' && 'file' in options.stdout ? openSync(options.stdout.file, 'w') : undefined
  const callerFd = typeof options.stdout === 'object' && 'fd' in options.stdout ? options.stdout.fd : undefined
  try {
    const result = Bun.spawnSync(command, {
      stdin: stdinOf(options.stdin),
      stdout: fd ?? callerFd ?? (typeof options.stdout === 'string' ? options.stdout : 'pipe'),
      stderr: options.stderr ?? 'pipe',
      env: {...process.env, ...options.env},
      ...(options.timeoutMs === undefined ? {} : {timeout: options.timeoutMs, killSignal: 'SIGKILL'})
    })
    const timedOut = result.exitedDueToTimeout === true
    const signal = timedOut ? undefined : result.signalCode
    return {
      code: result.exitCode ?? 1,
      stdout: result.stdout?.toString() ?? '',
      stderr: result.stderr?.toString() ?? '',
      timedOut,
      ...(signal === undefined || signal === null ? {} : {signal}),
      ...(result.stdout === undefined ? {} : {stdoutBytes: new Uint8Array(result.stdout)})
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function succeeds(command: string[], options: RunOptions = {}): boolean {
  return run(command, {stdout: 'ignore', stderr: 'ignore', ...options}).code === 0
}

export function output(command: string[], options: RunOptions = {}): string {
  const result = run(command, options)
  if (result.code !== 0) throw new VmError(`${command.slice(0, 3).join(' ')} failed: ${result.stderr.trim()}`, EXIT.unavailable)
  return result.stdout
}

// Runs a zsh script whose positional parameters carry the values, so no value is ever quoted into the script.
export function zsh(script: string, args: string[], options: RunOptions = {}): RunResult {
  return run(['/bin/zsh', '-c', script, 'zsh', ...args], options)
}

export const warn = (message: string) => console.error(`WARNING: ${message}`)

export const sleep = (ms: number) => Bun.sleepSync(ms)
