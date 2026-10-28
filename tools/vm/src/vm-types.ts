import type {Point} from '../video/core'
import type {PlatformFacts} from './doctor-core'
import type {InboxName} from './host-paths'
import type {Audio} from './lease'

export type VmState = 'stopped' | 'running' | 'suspended' | 'paused' | 'transitioning' | 'missing'
export type HypervisorVm = {name: string; state: VmState}
export type StopOutcome = {ok: true} | {ok: false; detail: string}
export type GuestRun = {code: number; stdoutClosed: boolean}
export type GuestCommand = {commandLine: string; cwd: 'checkout' | 'home'; stdinPiped: boolean}
export type GuestSetup = {freshClone: boolean; mediaOrigins: readonly string[]; inputShims: readonly string[]; audio: Audio}
export type Capacity = {kind: 'guests'; max: number} | {kind: 'slots'}
export type {PlatformFacts}
export type OsAction =
  | {kind: 'click'; point: Point; button: 'left' | 'right'; double: boolean; modifiers: string[]}
  | {kind: 'move'; point: Point}
  | {kind: 'key'; key: string}
  | {kind: 'type'; text: string; submit: boolean; field?: Point}
  | {kind: 'drag'; from: Point; to: Point; steps: number}
export type InboxFile = {fd: number; name: InboxName}
// A copy returns this value only after its last byte is written, so an async copy, which returns a Promise, fails tsc.
export type CopyComplete = {readonly copied: true}
export const COPY_COMPLETE: CopyComplete = {copied: true}
