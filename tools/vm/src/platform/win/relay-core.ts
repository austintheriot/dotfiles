import {parseRunId, type RunId} from './exec-core'

export type RelayService = {kind: 'browser'} | {kind: 'input'} | {kind: 'cdp'; port: number}
export type SessionArgv = {ok: true; pipe: RunId; service: RelayService} | {ok: false; reason: string}
export type RelayArgv = {ok: true; pipe: RunId} | {ok: false; reason: string}

// The spike measured the relay connect at under 1 s. The relay retries for 15 s because the session can start late after a resume.
export const RELAY_CONNECT_DEADLINE_MS = 15_000
// A session whose relay never connects exits on its own, so a flaked relay start leaves no server behind.
export const SESSION_ACCEPT_DEADLINE_MS = 30_000

const MAX_PORT = 65535
const PORT_TEXT = /^[1-9][0-9]{0,4}$/

export const isPort = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= MAX_PORT

const parsePort = (text: string): number | undefined => {
  const port = PORT_TEXT.test(text) ? Number(text) : undefined
  return port !== undefined && isPort(port) ? port : undefined
}

export const pipePath = (pipe: RunId): string => `\\\\.\\pipe\\${pipe}`

export const sessionToolArgs = (pipe: RunId, service: RelayService): string[] =>
  service.kind === 'cdp' ? [pipe, service.kind, `${service.port}`] : [pipe, service.kind]

function parseService(args: readonly string[]): RelayService | string {
  const [kind, port, ...extra] = args
  if (extra.length > 0) return `takes no argument after ${port ?? ''}`
  if (kind === 'browser' || kind === 'input') return port === undefined ? {kind} : `the ${kind} service takes no port, got ${JSON.stringify(port)}`
  if (kind !== 'cdp') return `names no service: ${JSON.stringify(kind ?? '')} is not browser, input, or cdp`
  const parsed = port === undefined ? undefined : parsePort(port)
  return parsed === undefined ? `the cdp service needs a port from 1 to ${MAX_PORT}, got ${JSON.stringify(port ?? '')}` : {kind, port: parsed}
}

export function parseSessionArgv(argv: readonly string[]): SessionArgv {
  const [pipeText = '', ...rest] = argv
  const pipe = parseRunId(pipeText)
  if (pipe === undefined) return {ok: false, reason: `vm-session: ${JSON.stringify(pipeText)} is not a run id`}
  const service = parseService(rest)
  return typeof service === 'string' ? {ok: false, reason: `vm-session: ${service}`} : {ok: true, pipe, service}
}

export function parseRelayArgv(argv: readonly string[]): RelayArgv {
  const [pipeText = '', ...extra] = argv
  const pipe = parseRunId(pipeText)
  if (pipe === undefined) return {ok: false, reason: `vm-relay: ${JSON.stringify(pipeText)} is not a run id`}
  return extra.length === 0 ? {ok: true, pipe} : {ok: false, reason: `vm-relay: takes only the run id, got ${extra.length} more arguments`}
}
