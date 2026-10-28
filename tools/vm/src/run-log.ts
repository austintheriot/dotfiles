import {join} from 'node:path'
import type {Command} from './args'
import {vmName} from './naming'
import {EXIT} from './config'
import {errorText, VmError} from './errors'

export type RunDetail = {commandSha256: string; commandChars: number; script?: string; token?: 'standard' | 'elevated'}
export type RunLogEntry = {at: string; vm: string; verb: Command['kind']; pid: number; ppid: number; exit: number; durationMs: number; detail?: RunDetail; diagnosis?: string}

export interface IRunLogStore {
  append(path: string, line: string): void
  read(path: string): string | undefined
}

const DIAGNOSIS_MAX_CHARS = 300

export const runLogPath = (root: string, vm: string): string => join(root, `${vm}.jsonl`)

export const runLogLine = (entry: RunLogEntry): string => `${JSON.stringify(entry)}\n`

const sha256 = (text: string): string => new Bun.CryptoHasher('sha256').update(text).digest('hex')

// A command line can carry a token an agent pasted, so the log keeps only what identifies it.
export function detailFor(command: Command): RunDetail | undefined {
  if (command.kind !== 'exec') return undefined
  const base = {commandSha256: sha256(command.commandLine), commandChars: command.commandLine.length}
  if (command.target.platform === 'mac') return base
  return {...base, token: command.target.token, ...(command.target.script === undefined ? {} : {script: command.target.script.name})}
}

export function diagnosisOf(message: string): string | undefined {
  const firstLine = message.split('\n')[0] ?? ''
  return firstLine === '' ? undefined : firstLine.slice(0, DIAGNOSIS_MAX_CHARS)
}

export type PrintResult = {ok: true} | {ok: false; reason: string}

export function printRunLog(store: IRunLogStore, path: string, write: (text: string) => void): PrintResult {
  const text = store.read(path)
  if (text === undefined) return {ok: false, reason: `vm: no run log at ${path}`}
  write(text)
  return {ok: true}
}

export const commandVm = (command: Command): string | undefined => ('id' in command ? vmName(command.id) : undefined)

export type RunLogDeps = {store: IRunLogStore; root: string; now: () => number; iso: () => string; pid: number; ppid: number; warn: (line: string) => void}

function record(deps: RunLogDeps, vm: string, entry: Omit<RunLogEntry, 'vm' | 'at' | 'pid' | 'ppid'>): void {
  const path = runLogPath(deps.root, vm)
  try {
    deps.store.append(path, runLogLine({at: deps.iso(), vm, pid: deps.pid, ppid: deps.ppid, ...entry}))
  } catch (error) {
    deps.warn(`vm could not write the run log ${path}: ${errorText(error)}`)
  }
}

export async function withRunLog(command: Command, deps: RunLogDeps, body: () => Promise<number>): Promise<number> {
  const vm = commandVm(command)
  if (vm === undefined) return body()
  const started = deps.now()
  const detail = detailFor(command)
  const base = {verb: command.kind, ...(detail === undefined ? {} : {detail})}
  try {
    const exit = await body()
    record(deps, vm, {...base, exit, durationMs: Math.round(deps.now() - started)})
    return exit
  } catch (error) {
    const exit = error instanceof VmError ? error.exitCode : EXIT.software
    const diagnosis = diagnosisOf(errorText(error))
    record(deps, vm, {...base, exit, durationMs: Math.round(deps.now() - started), ...(diagnosis === undefined ? {} : {diagnosis})})
    throw error
  }
}
